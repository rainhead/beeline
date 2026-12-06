import { describe, expect, it } from "vitest";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { createKysely } from "../src/db.js";
import { createKey, keyRateLimiter } from "../src/app/api-keys.js";
import {
  COUNT_GROUPS,
  DETERMINATION_STATES,
  EMPTY_QUERY,
  STAFF_READER,
  countSamples,
  countSpecimens,
  listSamples,
  listSpecimens,
  parseListingQuery,
  taxonIdsUnder,
  type CountGroup,
  type ListingQuery,
} from "../src/app/listings.js";
import { SETTLED_SEASON, createMemoryDb, insertCleanSample, rows, scratchPaths } from "./helpers.js";

/**
 * The Taxon box's pick (beeline-xngl.1): `taxon_id` filters by exactly one taxon and everything filed under it, and
 * by a twin spelling of any of them (src/taxon-spellings.ts). Each specimen is the only one of its sample, so a
 * sample number names it, and the same names read on both listings.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};

async function world() {
  const { instance, conn } = await createMemoryDb();
  const [[staff]] = (await rows(conn, `INSERT INTO person (display_name, given_name, family_name) VALUES ('Sam Staff', 'Sam', 'Staff') RETURNING entity_id`)) as [[number]];
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${staff})`);
  await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${staff}, 4444, 'samstaff')`);
  const node = async (rank: string, name: string, parent: string | null) => {
    await conn.run(
      `INSERT INTO animal (rank, scientific_name, parent_id) VALUES ('${rank}', '${name}', ${parent === null ? "NULL" : `(SELECT entity_id FROM animal WHERE scientific_name = '${parent}')`})`,
    );
  };
  await node("family", "Apidae", null);
  await node("subfamily", "Nomadinae", "Apidae");
  await node("genus", "Nomada", "Nomadinae");
  await node("subgenus", "Nomada (Xanthidium)", "Nomada");
  await node("species", "Nomada fervida", "Nomada");
  await node("species", "Nomada ruficornis", "Nomada (Xanthidium)");
  await node("subspecies", "Nomada fervida alpina", "Nomada fervida");
  // Names that only begin like Nomada, and a genus beside it.
  await node("genus", "Nomadopsis", "Apidae");
  await node("species", "Nomadopsis anthidius", "Nomadopsis");
  await node("genus", "Bombus", "Apidae");
  await node("species", "Bombus mixtus", "Bombus");
  // Two spellings of one species, as ingest/taxon-spellings.csv holds them: the picker offers aspilurus.
  await node("family", "Halictidae", null);
  await node("genus", "Lasioglossum", "Halictidae");
  await node("species", "Lasioglossum aspilurus", "Lasioglossum");
  await node("species", "Lasioglossum aspilurum", "Lasioglossum");
  await node("subspecies", "Lasioglossum aspilurum minor", "Lasioglossum aspilurum");
  await node("species", "Lasioglossum zonulum", "Lasioglossum");

  const id = async (name: string) => ((await rows(conn, `SELECT entity_id FROM animal WHERE scientific_name = '${name}'`)) as [[number]])[0]![0];
  const db = createKysely(instance);
  /** One sample with one specimen named as `animal` (by an expert), or undetermined with null. */
  const specimen = async (label: string, animal: string | null) => {
    const sampleId = await insertCleanSample(conn, {
      sample_number: `'${label}'`,
      specimen_count: "1",
      collector_id: String(staff),
      date_start: `DATE '${SETTLED_SEASON}-07-14'`,
      date_end: `DATE '${SETTLED_SEASON}-07-14'`,
    });
    const [[spId]] = (await rows(conn, `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sampleId}, 1, '9${String(sampleId).padStart(7, "0")}') RETURNING entity_id`)) as [[number]];
    if (animal !== null) {
      await conn.run(
        `INSERT INTO determination (specimen_id, animal_id, determiner_id, is_expert, channel, verbatim_identification)
         VALUES (${spId}, ${await id(animal)}, ${staff}, true, 'ecdysis_import', 'x')`,
      );
    }
  };
  for (const [label, animal] of [
    ["FAMILY", "Apidae"],
    ["SUBFAMILY", "Nomadinae"],
    ["GENUS", "Nomada"],
    ["SUBGENUS", "Nomada (Xanthidium)"],
    ["SPECIES", "Nomada fervida"],
    ["SPECIES2", "Nomada ruficornis"],
    ["SUBSPECIES", "Nomada fervida alpina"],
    ["PREFIXGENUS", "Nomadopsis"],
    ["PREFIXSPECIES", "Nomadopsis anthidius"],
    ["BOMBUS", "Bombus mixtus"],
    ["SHOWN", "Lasioglossum aspilurus"],
    ["HIDDEN", "Lasioglossum aspilurum"],
    ["UNDERHIDDEN", "Lasioglossum aspilurum minor"],
    ["OTHERSPECIES", "Lasioglossum zonulum"],
    ["NONE", null],
  ] as const) {
    await specimen(label, animal);
  }
  return { instance, conn, db, staff: staff as number, id };
}

const options = { atlasCodes: ["OBA", "WaBA"] };
const query = (search: string): ListingQuery => parseListingQuery(new URLSearchParams(`scope=all&${search}`), options);

async function found(w: Awaited<ReturnType<typeof world>>, q: ListingQuery) {
  const reader = STAFF_READER;
  const specimens = await listSpecimens(w.db, q, w.staff, reader, { limit: 100, offset: 0, hostNames: new Map() });
  const samples = await listSamples(w.db, q, w.staff, reader, { limit: 100, offset: 0, hostNames: new Map() });
  const bySample = samples.rows.map((r) => r.sample_number).sort();
  const bySpecimen = specimens.rows.map((r) => r.sample_number).sort();
  // Each sample has one specimen, so the two listings agree on what is found.
  expect(bySample).toEqual(bySpecimen);
  expect(samples.total).toBe(bySample.length);
  expect(specimens.total).toBe(bySpecimen.length);
  return bySample;
}

describe("the Taxon box's pick: taxon_id", () => {
  it("finds the taxon and everything filed under it, and not what is only named alike", async () => {
    const w = await world();
    const genus = await w.id("Nomada");
    expect(await found(w, query(`taxon_id=${genus}`))).toEqual(["GENUS", "SPECIES", "SPECIES2", "SUBGENUS", "SUBSPECIES"]);
    // Typed, the same word is a prefix: it takes the other genus and the species under it, though not the subfamily.
    expect(await found(w, query("taxon=Nomad"))).toEqual(["GENUS", "PREFIXGENUS", "PREFIXSPECIES", "SPECIES", "SPECIES2", "SUBGENUS", "SUBSPECIES"]);
  });

  it("finds a subfamily's whole subtree, a family's, and a species with its subspecies alone", async () => {
    const w = await world();
    expect(await found(w, query(`taxon_id=${await w.id("Nomadinae")}`))).toEqual(["GENUS", "SPECIES", "SPECIES2", "SUBFAMILY", "SUBGENUS", "SUBSPECIES"]);
    expect(await found(w, query(`taxon_id=${await w.id("Apidae")}`))).toEqual(
      ["BOMBUS", "FAMILY", "GENUS", "PREFIXGENUS", "PREFIXSPECIES", "SPECIES", "SPECIES2", "SUBFAMILY", "SUBGENUS", "SUBSPECIES"],
    );
    expect(await found(w, query(`taxon_id=${await w.id("Nomada fervida")}`))).toEqual(["SPECIES", "SUBSPECIES"]);
    expect(await found(w, query(`taxon_id=${await w.id("Nomada fervida alpina")}`))).toEqual(["SUBSPECIES"]);
  });

  it("finds both spellings of a species, whichever one is picked, and what is under either", async () => {
    const w = await world();
    const both = ["HIDDEN", "SHOWN", "UNDERHIDDEN"];
    // The picker offers aspilurus; a determination may name aspilurum.
    expect(await found(w, query(`taxon_id=${await w.id("Lasioglossum aspilurus")}`))).toEqual(both);
    expect(await found(w, query(`taxon_id=${await w.id("Lasioglossum aspilurum")}`))).toEqual(both);
    // The genus reaches both by descent.
    expect(await found(w, query(`taxon_id=${await w.id("Lasioglossum")}`))).toEqual([...both, "OTHERSPECIES"].sort());
    // Nothing is changed by looking: no determination was refiled or merged.
    expect(await rows(w.conn, `SELECT count(*) FROM determination d JOIN animal a ON a.entity_id = d.animal_id WHERE a.scientific_name = 'Lasioglossum aspilurum'`)).toEqual([[1n]]);
  });

  it("decides the filter over the text beside it, and the text alone keeps the prefix match", async () => {
    const w = await world();
    const bombus = await w.id("Bombus");
    expect(query(`taxon=Nomada&taxon_id=${bombus}`)).toMatchObject({ taxon: "", taxonId: bombus });
    expect(await found(w, query(`taxon=Nomada&taxon_id=${bombus}`))).toEqual(["BOMBUS"]);
    expect(await found(w, query("taxon=Bombus"))).toEqual(["BOMBUS"]);
  });

  it("resolves an id that names no taxon to nothing, so that the pages treat it as no filter", async () => {
    const w = await world();
    expect(await taxonIdsUnder(w.db, 987654)).toBeNull();
    const all = await found(w, query(""));
    expect(await found(w, query("taxon_id=987654"))).toEqual(all);
  });

  it("ends on a cycle in the filing", async () => {
    const w = await world();
    // Nomada filed under its own species: a loop through the picked genus.
    await w.conn.run(`INSERT INTO animal_filing (animal_id, parent_id) SELECT g.entity_id, s.entity_id FROM animal g, animal s WHERE g.scientific_name = 'Nomada' AND s.scientific_name = 'Nomada fervida'`);
    const under = await taxonIdsUnder(w.db, await w.id("Nomada"));
    expect(under).toContain(await w.id("Nomada fervida alpina"));
    expect(new Set(under).size).toBe(under!.length);
    expect(await found(w, query(`taxon_id=${await w.id("Nomada")}`))).toEqual(["GENUS", "SPECIES", "SPECIES2", "SUBGENUS", "SUBSPECIES"]);
  });

  it("combines with every determination state, the genus filter, the host rank and the sort by date determined, on both listings", async () => {
    const w = await world();
    const id = await w.id("Nomada");
    const extras = ["", "&genus_agreement=agreed", "&genus_agreement=disagreed", "&host_rank=none", "&host_rank=species", "&host_rank=genus", "&sort=determined", "&sort=determined&dir=desc"];
    const combos = [...DETERMINATION_STATES.map((det) => `&det=${det}`), ...extras.slice(1), "&det=species&genus_agreement=agreed&host_rank=genus&sort=determined"];
    for (const extra of combos) {
      const q = query(`taxon_id=${id}${extra}`);
      const specimens = await listSpecimens(w.db, q, w.staff, STAFF_READER, { limit: 100, offset: 0, hostNames: new Map() });
      const samples = await listSamples(w.db, q, w.staff, STAFF_READER, { limit: 100, offset: 0, hostNames: new Map() });
      expect(specimens.total, extra).toBe(specimens.rows.length);
      expect(samples.total, extra).toBe(samples.rows.length);
      const counted = await countSpecimens(w.db, q, w.staff, STAFF_READER);
      expect(counted.total, extra).toBe(specimens.total);
      expect((await countSamples(w.db, q, w.staff, STAFF_READER)).total, extra).toBe(samples.total);
    }
  });

  it("counts and groups, as the API does", async () => {
    const w = await world();
    const q = query(`taxon_id=${await w.id("Nomada")}`);
    for (const g of COUNT_GROUPS) {
      const counted = await countSpecimens(w.db, q, w.staff, STAFF_READER, g as CountGroup);
      expect(counted.total, g).toBe(5);
      expect((await countSamples(w.db, q, w.staff, STAFF_READER, g as CountGroup)).total, g).toBe(5);
    }
  });
});

describe("the Taxon box's pick on the pages and in the API", () => {
  async function app() {
    const w = await world();
    const paths = await scratchPaths();
    const server = createApp({
      ...paths,
      db: w.db,
      config: { environment: "sandbox" as const, origin: "http://localhost:3054" },
      inat: unusedInat,
      resolveSession: async () => ({ personId: w.staff, login: "samstaff", inatUserId: 4444n, iconUrl: null }),
      conn: w.conn,
      apiLimits: { readLimiter: keyRateLimiter({ limit: 1_000_000 }), limiter: keyRateLimiter({ limit: 1_000_000 }) },
    });
    const made = await createKey(w.db, { inatUserId: 4444, name: "test", scope: "read", lifetimeDays: 30, offered: ["read", "edit", "staff"] });
    if ("problem" in made) throw new Error(made.problem);
    const api = (path: string) => server.request(`/api/v1${path}`, { headers: { authorization: `Bearer ${made.key}` } });
    return { ...w, server, api };
  }

  it("shows the picked taxon's name in the pill and the box, and sends its id with the menu's own fields", async () => {
    const w = await app();
    const genus = await w.id("Nomada");
    for (const path of ["/specimens", "/samples"]) {
      const body = await (await w.server.request(`${path}?scope=all&taxon=Nomada&taxon_id=${genus}`)).text();
      expect(body, path).toContain(`<taxon-filter-box id-name="taxon_id" picked="${genus}"><input id="taxon" name="taxon" type="text" value="Nomada" autocomplete="off"/></taxon-filter-box>`);
      // The pill names the taxon, by its name and not its id; the text beside the id is not a second pill.
      expect(body, path).toContain(`<span class="chip">Taxon: Nomada <a href="${path}?scope=all" aria-label="Remove the Taxon filter"`);
      expect(body.match(/class="chip"/g)).toHaveLength(1);
      // The menu's own form carries the id itself, so the other columns' forms carry it as hidden fields and this one does not.
      const form = body.slice(body.lastIndexOf('<form method="get"', body.indexOf("<taxon-filter-box")), body.indexOf("<taxon-filter-box"));
      expect(form, path).not.toContain("taxon_id");
      expect(body, path).toContain(`<input type="hidden" name="taxon_id" value="${genus}"/>`);
    }
  });

  it("is a plain text box with no id when only text is asked for", async () => {
    const w = await app();
    const body = await (await w.server.request("/specimens?scope=all&taxon=Nom")).text();
    expect(body).toContain(`<taxon-filter-box id-name="taxon_id"><input id="taxon" name="taxon" type="text" value="Nom" autocomplete="off"/></taxon-filter-box>`);
  });

  it("treats an unknown id as no filter on the pages", async () => {
    const w = await app();
    const body = await (await w.server.request("/specimens?scope=all&taxon_id=987654")).text();
    expect(body).toContain("15 specimens");
    expect(body).not.toContain("987654");
  });

  it("serves the filter through the API, and refuses an id the taxonomy lacks", async () => {
    const w = await app();
    const genus = await w.id("Nomada");
    const list = (await (await w.api(`/specimens?scope=all&taxon_id=${genus}&page_size=100`)).json()) as { total: number; rows: { sampleNumber: string }[] };
    expect(list.total).toBe(5);
    expect(list.rows.map((r) => r.sampleNumber).sort()).toEqual(["GENUS", "SPECIES", "SPECIES2", "SUBGENUS", "SUBSPECIES"]);
    const samples = (await (await w.api(`/samples/count?scope=all&taxon_id=${genus}`)).json()) as { total: number };
    expect(samples.total).toBe(5);
    for (const path of ["/specimens", "/samples", "/specimens/count", "/samples/count"]) {
      const res = await w.api(`${path}?scope=all&taxon_id=987654`);
      expect(res.status, path).toBe(400);
      expect(((await res.json()) as { message: string }).message, path).toBe("987654 is not the id of a taxon in the taxonomy.");
    }
    const bad = await w.api("/specimens?taxon_id=Nomada");
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { message: string }).message).toContain("is not a taxon_id");
  });

  it("filters the downloads", async () => {
    const w = await app();
    const genus = await w.id("Nomada");
    const csv = await (await w.server.request(`/samples.csv?scope=all&taxon_id=${genus}`)).text();
    expect(csv.split("\n").filter((l) => /^"?(GENUS|SPECIES|SUBGENUS|SUBSPECIES|SPECIES2)\b/.test(l)).length).toBe(5);
    expect(csv).not.toContain("PREFIXGENUS");
    const xlsx = await w.server.request(`/specimens.xlsx?scope=all&taxon_id=${genus}`);
    expect(xlsx.status).toBe(200);
  });
});
