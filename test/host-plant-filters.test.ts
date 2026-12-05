import { describe, expect, it } from "vitest";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { en } from "../src/app/messages/en.js";
import { createKysely } from "../src/db.js";
import {
  ALL,
  EMPTY_QUERY,
  HOST_SPECIES_OR_FINER_RANKS,
  STAFF_READER,
  listSamples,
  listSpecimens,
  parseListingQuery,
  type ListingQuery,
  type Reader,
} from "../src/app/listings.js";
import { readXlsxHere } from "../src/app/xlsx-reader.js";
import { SETTLED_SEASON, createMemoryDb, insertCleanSample, rows, scratchPaths } from "./helpers.js";

/**
 * The Host plant column's two filters (beeline-wpqm.6): how far the plant is identified, and collected from a
 * protected plant. Samples are named by their sample numbers, each with one specimen.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};
const f = en.listings.filters;

type Host = { name: string | null; rank: string | null };
const NAMED = (name: string, rank: string | null): Host => ({ name, rank });
/** [sample number, host, extra columns]. */
const FIXTURE: Array<[string, Host, Record<string, string>]> = [
  ["SPECIES", NAMED("Salvia officinalis", "species"), {}],
  ["SUBSPECIES", NAMED("Salvia officinalis officinalis", "subspecies"), {}],
  ["VARIETY", NAMED("Salvia officinalis var. x", "variety"), {}],
  ["GENUS", NAMED("Salvia", "genus"), {}],
  ["FAMILY", NAMED("Lamiaceae", "family"), {}],
  ["COMPLEX", NAMED("Salvia officinalis complex", "complex"), {}],
  ["UNKNOWN", NAMED("Mystery plant", null), {}],
  ["NONET", { name: null, rank: null }, {}],
  ["NOTRAP", { name: null, rank: null }, { kind: "'trap'" }],
  ["OBSCURED", NAMED("Castilleja levisecta", "species"), { taxon_geoprivacy: "'obscured'" }],
  ["PRIVATE", NAMED("Castilleja", "genus"), { taxon_geoprivacy: "'private'" }],
  // The observer's own setting is not a protected plant.
  ["OBSERVER", NAMED("Salvia", "genus"), { geoprivacy: "'obscured'" }],
  // An old record from a settled season.
  ["OLD", NAMED("Salvia", "genus"), { date_start: `DATE '${SETTLED_SEASON}-07-14'`, date_end: `DATE '${SETTLED_SEASON}-07-14'` }],
];

async function setup() {
  const { instance, conn } = await createMemoryDb();
  const [[staff]] = (await rows(conn, `INSERT INTO person (display_name, given_name, family_name) VALUES ('Sam Staff', 'Sam', 'Staff') RETURNING entity_id`)) as [[number]];
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${staff})`);
  const [[vol]] = (await rows(conn, `INSERT INTO person (display_name, given_name, family_name) VALUES ('Vera Volunteer', 'Vera', 'Volunteer') RETURNING entity_id`)) as [[number]];
  const ids = new Map<string, number>();
  for (const [number, host, extra] of FIXTURE) {
    const quote = (v: string | null) => (v === null ? "NULL" : `'${v}'`);
    const id = await insertCleanSample(conn, {
      sample_number: `'${number}'`,
      specimen_count: "1",
      host_name_as_observed: quote(host.name),
      host_rank: quote(host.rank),
      ...extra,
    });
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${id}, 1, '9${String(id).padStart(7, "0")}')`);
    ids.set(number, id);
  }
  const db = createKysely(instance);
  const app = async (personId: number) =>
    createApp({
      ...(await scratchPaths()),
      db,
      config: { environment: "sandbox" as const, origin: "http://localhost:3054" },
      inat: unusedInat,
      resolveSession: async () => ({ personId, login: "who", iconUrl: null }),
    });
  const query = (over: Partial<ListingQuery>): ListingQuery => ({ ...EMPTY_QUERY, scope: ALL, ...over });
  const volunteer: Reader = { staff: false, personIds: [vol!] };
  const samples = async (over: Partial<ListingQuery>, reader: Reader = STAFF_READER) =>
    (await listSamples(db, query(over), reader.staff ? staff! : vol!, reader)).rows.map((r) => r.sample_number).sort();
  const specimens = async (over: Partial<ListingQuery>, reader: Reader = STAFF_READER) => {
    const page = await listSpecimens(db, query(over), reader.staff ? staff! : vol!, reader);
    return page.rows.map((r) => r.sample_number).sort();
  };
  return { db, query, vol, app, staffApp: await app(staff!), volApp: await app(vol!), samples, specimens, volunteer, ids };
}

const SPECIES = ["SPECIES", "SUBSPECIES", "VARIETY", "OBSCURED"];
const GENUS_OR_HIGHER = ["GENUS", "FAMILY", "COMPLEX", "PRIVATE", "OBSERVER", "OLD"];
const NO_PLANT = ["NONET", "NOTRAP"];
const PROTECTED = ["OBSCURED", "PRIVATE"];

describe("Identified to, on both listings", () => {
  it("selects the same samples and specimens by each choice", async () => {
    const { samples, specimens } = await setup();
    for (const [choice, want] of [
      ["species", SPECIES],
      ["genus", GENUS_OR_HIGHER],
      ["none", NO_PLANT],
    ] as const) {
      expect(await samples({ hostRank: choice }), `samples ${choice}`).toEqual([...want].sort());
      expect(await specimens({ hostRank: choice }), `specimens ${choice}`).toEqual([...want].sort());
    }
  });

  it("puts a complex with genus or higher, and a host with a name and no rank in none of the three", async () => {
    const { samples } = await setup();
    expect(await samples({ hostRank: "genus" })).toContain("COMPLEX");
    for (const choice of ["species", "genus", "none"] as const) expect(await samples({ hostRank: choice }), choice).not.toContain("UNKNOWN");
    expect(await samples({})).toContain("UNKNOWN");
  });

  it("counts a trapped sample with no plant as no plant", async () => {
    const { samples } = await setup();
    expect(await samples({ hostRank: "none", kind: "trap" })).toEqual(["NOTRAP"]);
    expect(await samples({ hostRank: "none", kind: "net" })).toEqual(["NONET"]);
  });

  it("combines with the other filters", async () => {
    const { samples, specimens } = await setup();
    expect(await samples({ hostRank: "genus", year: SETTLED_SEASON })).toEqual(["OLD"]);
    expect(await specimens({ hostRank: "genus", host: "castilleja" })).toEqual(["PRIVATE"]);
    expect(await samples({ hostRank: "species", protectedPlant: true })).toEqual(["OBSCURED"]);
  });

  it("holds the list of species-or-finer ranks to a table of iNaturalist's rank levels", () => {
    // iNaturalist's rank levels, as production's taxon cache holds them (inat_taxon.rank_level): species 10, what lies under it 5, complex 11.
    const levels: Record<string, number> = {
      species: 10, hybrid: 10, subspecies: 5, variety: 5, form: 5, infrahybrid: 5,
      complex: 11, subsection: 12, section: 13, subgenus: 15, genus: 20, genushybrid: 20, subtribe: 24, tribe: 25, subfamily: 27, family: 30, order: 40, phylum: 60, kingdom: 70,
    };
    for (const [rank, level] of Object.entries(levels)) {
      expect(HOST_SPECIES_OR_FINER_RANKS.includes(rank as never), rank).toBe(level <= 10);
    }
    expect([...HOST_SPECIES_OR_FINER_RANKS].sort()).toEqual(Object.keys(levels).filter((r) => levels[r]! <= 10).sort());
  });
});

describe("Collected from a protected plant, on both listings", () => {
  it("selects taxon geoprivacy obscured and private, and no other sample", async () => {
    const { samples, specimens } = await setup();
    expect(await samples({ protectedPlant: true })).toEqual([...PROTECTED].sort());
    expect(await specimens({ protectedPlant: true })).toEqual([...PROTECTED].sort());
  });

  it("is open to a reader who is not staff, who is told no more than they already see", async () => {
    const { db, query, vol, samples, specimens, volunteer } = await setup();
    expect(await samples({ protectedPlant: true }, volunteer)).toEqual([...PROTECTED].sort());
    expect(await specimens({ hostRank: "genus", protectedPlant: true }, volunteer)).toEqual(["PRIVATE"]);
    // The location of a protected sample stays withheld from this reader, as it is without the filter.
    const shown = (await listSamples(db, query({ protectedPlant: true }), vol!, volunteer)).rows;
    expect(shown).toHaveLength(2);
    for (const r of shown) expect(r, r.sample_number).toMatchObject({ location_withheld: true, locality: null });
    expect(await samples({ hostRank: "none" }, volunteer)).toEqual([...NO_PLANT].sort());
  });
});

describe("the address, the pills and the page", () => {
  it("reads and writes the parameters, and refuses junk as the API does", () => {
    const parsed = parseListingQuery(new URLSearchParams("host_rank=genus&protected_plant=1"), { atlasCodes: [] });
    expect(parsed.hostRank).toBe("genus");
    expect(parsed.protectedPlant).toBe(true);
    // A value the pages do not know is no filter.
    const quiet = parseListingQuery(new URLSearchParams("host_rank=nope&protected_plant=yes"), { atlasCodes: [] });
    expect([quiet.hostRank, quiet.protectedPlant]).toEqual(["any", false]);
    const said: string[] = [];
    parseListingQuery(new URLSearchParams("host_rank=nope&protected_plant=yes"), { atlasCodes: [] }, (p) => said.push(p));
    expect(said).toHaveLength(2);
  });

  for (const path of ["/samples", "/specimens"]) {
    it(`${path}: shows a pill for each, clears them, and keeps them across pages and into the download`, async () => {
      const { staffApp } = await setup();
      const html = await (await staffApp.request(`${path}?scope=all&host_rank=genus&protected_plant=1`)).text();
      expect(html).toContain(`${f.hostRank}: ${f.hostRankGenus}`);
      expect(html).toContain(`${f.protectedPlant}: ${f.protectedPlantOn}`);
      expect(html).toContain(f.clear);
      // Only the protected genus-level sample is listed.
      expect(html).toContain("PRIVATE");
      expect(html).not.toContain("OBSCURED");
      // The menu: a select with its choice and a checkbox that is checked.
      expect(html).toMatch(/<select[^>]*name="host_rank"/);
      expect(html).toMatch(/<input[^>]*name="protected_plant"[^>]*checked/);
      // Another column's menu carries both as hidden inputs, but the Host plant menu's own form leaves them out: a hidden
      // host_rank ahead of the select would win over the chosen value.
      const forms = html.match(/<form[^>]*>(?:(?!<\/form>)[\s\S])*<\/form>/g) ?? [];
      const hostForm = forms.find((form) => form.includes('id="host-rank"'));
      expect(hostForm, "the Host plant menu's form").toBeDefined();
      expect(hostForm).not.toMatch(/<input[^>]*type="hidden"[^>]*name="(host_rank|protected_plant)"/);
      expect(hostForm).not.toMatch(/<input[^>]*name="(host_rank|protected_plant)"[^>]*type="hidden"/);
      expect(forms.some((form) => form !== hostForm && /<input[^>]*type="hidden"[^>]*name="host_rank"|<input[^>]*name="host_rank"[^>]*type="hidden"/.test(form))).toBe(true);
      // A sort link keeps both.
      expect(html).toMatch(/href="[^"]*host_rank=genus[^"]*protected_plant=1/);
      // Clear all drops both.
      const clear = new RegExp(`<a[^>]*href="([^"]*)"[^>]*>${f.clear}`).exec(html)?.[1];
      expect(clear).toBeDefined();
      expect(clear).not.toContain("host_rank");
      expect(clear).not.toContain("protected_plant");
    });
  }

  it("carries both into the samples download and the specimens workbook, as other filters go", async () => {
    const { staffApp } = await setup();
    const csv = await (await staffApp.request("/samples.csv?scope=all&host_rank=none")).text();
    expect(csv).toContain("NONET");
    expect(csv).toContain("NOTRAP");
    expect(csv).not.toContain("SPECIES");
    const protectedCsv = await (await staffApp.request("/samples.csv?scope=all&protected_plant=1")).text();
    expect(protectedCsv).toContain("OBSCURED");
    expect(protectedCsv).not.toContain("NONET");
    const workbook = async (query: string) => {
      const res = await staffApp.request(`/specimens.xlsx?${query}`);
      expect(res.status).toBe(200);
      const read = readXlsxHere(new Uint8Array(await res.arrayBuffer()));
      if (!read.ok) throw new Error(read.refusal);
      return read.sheet.rows.length - 1; // the heading row
    };
    expect(await workbook("scope=all")).toBe(FIXTURE.length);
    expect(await workbook("scope=all&protected_plant=1")).toBe(PROTECTED.length);
    expect(await workbook("scope=all&host_rank=none")).toBe(NO_PLANT.length);
  });

  it("lets a reader who is not staff use both on the page", async () => {
    const { volApp } = await setup();
    const html = await (await volApp.request("/samples?scope=all&host_rank=none")).text();
    expect(html).toContain("NONET");
    expect(html).not.toContain("SPECIES");
  });
});
