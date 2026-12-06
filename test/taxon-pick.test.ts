import { describe, expect, it } from "vitest";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { createKysely } from "../src/db.js";
import { readXlsxHere } from "../src/app/xlsx-reader.js";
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
  nodeIdOf,
  taxonIdsUnder,
  type CountGroup,
  type ListingQuery,
} from "../src/app/listings.js";
import { SETTLED_SEASON, createMemoryDb, insertCleanSample, rows, scratchPaths } from "./helpers.js";

/**
 * The Taxon box's pick (beeline-xngl.1): `taxon_rank` beside a name filters by exactly one taxon and everything filed under it, and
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
  // A subgenus written like its genus, as the real tree holds Lasioglossum (Lasioglossum): only the rank tells them apart.
  await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'subgenus', 'Bombus', entity_id FROM animal WHERE rank = 'genus' AND scientific_name = 'Bombus'`);
  await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'species', 'Bombus terrestris', entity_id FROM animal WHERE rank = 'subgenus' AND scientific_name = 'Bombus'`);
  // Two spellings of one species, as ingest/taxon-spellings.csv holds them: the picker offers aspilurus.
  await node("family", "Halictidae", null);
  await node("genus", "Lasioglossum", "Halictidae");
  await node("species", "Lasioglossum aspilurus", "Lasioglossum");
  await node("species", "Lasioglossum aspilurum", "Lasioglossum");
  await node("subspecies", "Lasioglossum aspilurum minor", "Lasioglossum aspilurum");
  await node("species", "Lasioglossum zonulum", "Lasioglossum");

  /** The id of a node by name, for fixtures only: a page or a test addresses a node by rank and name. */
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
    ["TERRESTRIS", "Bombus terrestris"],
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

describe("the Taxon box's pick: taxon_rank", () => {
  it("finds the taxon and everything filed under it, and not what is only named alike", async () => {
    const w = await world();
    const genus = await w.id("Nomada");
    expect(await found(w, query(`taxon=Nomada&taxon_rank=genus`))).toEqual(["GENUS", "SPECIES", "SPECIES2", "SUBGENUS", "SUBSPECIES"]);
    // Typed, the same word is a prefix: it takes the other genus and the species under it, though not the subfamily.
    expect(await found(w, query("taxon=Nomad"))).toEqual(["GENUS", "PREFIXGENUS", "PREFIXSPECIES", "SPECIES", "SPECIES2", "SUBGENUS", "SUBSPECIES"]);
  });

  it("finds a subfamily's whole subtree, a family's, and a species with its subspecies alone", async () => {
    const w = await world();
    expect(await found(w, query(`taxon=Nomadinae&taxon_rank=subfamily`))).toEqual(["GENUS", "SPECIES", "SPECIES2", "SUBFAMILY", "SUBGENUS", "SUBSPECIES"]);
    expect(await found(w, query(`taxon=Apidae&taxon_rank=family`))).toEqual(
      ["BOMBUS", "FAMILY", "GENUS", "PREFIXGENUS", "PREFIXSPECIES", "SPECIES", "SPECIES2", "SUBFAMILY", "SUBGENUS", "SUBSPECIES", "TERRESTRIS"],
    );
    expect(await found(w, query(`taxon=Nomada%20fervida&taxon_rank=species`))).toEqual(["SPECIES", "SUBSPECIES"]);
    expect(await found(w, query(`taxon=Nomada%20fervida%20alpina&taxon_rank=subspecies`))).toEqual(["SUBSPECIES"]);
  });

  it("finds both spellings of a species, whichever one is picked, and what is under either", async () => {
    const w = await world();
    const both = ["HIDDEN", "SHOWN", "UNDERHIDDEN"];
    // The picker offers aspilurus; a determination may name aspilurum.
    expect(await found(w, query(`taxon=Lasioglossum%20aspilurus&taxon_rank=species`))).toEqual(both);
    expect(await found(w, query(`taxon=Lasioglossum%20aspilurum&taxon_rank=species`))).toEqual(both);
    // The genus reaches both by descent.
    expect(await found(w, query(`taxon=Lasioglossum&taxon_rank=genus`))).toEqual([...both, "OTHERSPECIES"].sort());
    // Nothing is changed by looking: no determination was refiled or merged.
    expect(await rows(w.conn, `SELECT count(*) FROM determination d JOIN animal a ON a.entity_id = d.animal_id WHERE a.scientific_name = 'Lasioglossum aspilurum'`)).toEqual([[1n]]);
  });

  it("reads a name at a rank exactly, and the same text without a rank as a prefix", async () => {
    const w = await world();
    expect(query("taxon=Nomada&taxon_rank=genus")).toMatchObject({ taxon: "Nomada", taxonRank: "genus" });
    expect(await found(w, query("taxon=Bombus&taxon_rank=genus"))).toEqual(["BOMBUS", "TERRESTRIS"]);
    expect(await found(w, query("taxon=Nomad"))).toContain("PREFIXGENUS");
    // The same prefix with a rank names no node, so it is still the prefix match.
    expect(await found(w, query("taxon=Nomad&taxon_rank=genus"))).toContain("PREFIXGENUS");
  });

  it("tells a genus from a subgenus written alike by the rank in an address (the box no longer offers subgenera)", async () => {
    const w = await world();
    expect(await found(w, query("taxon=Bombus&taxon_rank=subgenus"))).toEqual(["TERRESTRIS"]);
    expect(await found(w, query("taxon=Bombus&taxon_rank=genus"))).toEqual(["BOMBUS", "TERRESTRIS"]);
    expect(await nodeIdOf(w.db, "subgenus", "Bombus")).not.toBe(await nodeIdOf(w.db, "genus", "Bombus"));
  });

  it("still finds a subgenus by typed text with brackets, by the start of its name and what is under it", async () => {
    const w = await world();
    expect(await found(w, query("taxon=Nomada%20(Xanthidium)"))).toEqual(["SPECIES2", "SUBGENUS"]);
    expect(await found(w, query("taxon=Nomada%20(Xan"))).toEqual(["SPECIES2", "SUBGENUS"]);
  });

  it("falls back to the typed prefix when the name exists at another rank only, or at none", async () => {
    const w = await world();
    // Nomadinae is a subfamily: as a genus it names no node, so the prefix (whole-name rule) applies.
    expect(await taxonIdsUnder(w.db, "genus", "Nomadinae")).toBeNull();
    expect(await found(w, query("taxon=Nomadinae&taxon_rank=genus"))).toEqual(await found(w, query("taxon=Nomadinae")));
    expect(await found(w, query("taxon=Nomadinae&taxon_rank=genus"))).toContain("SUBFAMILY");
    const all = await found(w, query(""));
    expect(await found(w, query("taxon=Nothing&taxon_rank=genus"))).toEqual([]);
    expect(all.length).toBeGreaterThan(0);
  });

  it("takes a rank that is not a rank as no pick", async () => {
    const w = await world();
    expect(query("taxon=Nomada&taxon_rank=Genus%201")).toMatchObject({ taxon: "Nomada", taxonRank: "" });
    // A well-formed word that is no rank of the tree names no node either.
    expect(await found(w, query("taxon=Nomad&taxon_rank=clade"))).toContain("PREFIXGENUS");
    expect(await found(w, query("taxon_rank=genus"))).toEqual(await found(w, query("")));
  });

  it("finds a sample by one of its specimens and a specimen by its own name", async () => {
    const w = await world();
    // A second specimen on the sample GENUS, named Bombus mixtus.
    const [[sampleId]] = (await rows(w.conn, `SELECT s.entity_id FROM sample s WHERE s.sample_number = 'GENUS'`)) as [[number]];
    const [[spId]] = (await rows(w.conn, `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sampleId}, 2, 'SECOND') RETURNING entity_id`)) as [[number]];
    await w.conn.run(`INSERT INTO determination (specimen_id, animal_id, determiner_id, is_expert, channel, verbatim_identification) VALUES (${spId}, ${await w.id("Bombus mixtus")}, ${w.staff}, true, 'ecdysis_import', 'x')`);
    const nomada = query(`taxon=Nomada&taxon_rank=genus`);
    const samples = await listSamples(w.db, nomada, w.staff, STAFF_READER, { limit: 100, offset: 0, hostNames: new Map() });
    const specimens = await listSpecimens(w.db, nomada, w.staff, STAFF_READER, { limit: 100, offset: 0, hostNames: new Map() });
    expect(samples.rows.map((r) => r.sample_number)).toContain("GENUS");
    expect(samples.total).toBe(5);
    expect(specimens.total).toBe(5);
    expect(specimens.rows.map((r) => r.field_number)).not.toContain("SECOND");
    const bombus = query(`taxon=Bombus&taxon_rank=genus`);
    expect((await listSpecimens(w.db, bombus, w.staff, STAFF_READER, { limit: 100, offset: 0, hostNames: new Map() })).rows.map((r) => r.field_number)).toContain("SECOND");
    expect((await listSamples(w.db, bombus, w.staff, STAFF_READER, { limit: 100, offset: 0, hostNames: new Map() })).rows.map((r) => r.sample_number).sort()).toEqual(["BOMBUS", "GENUS", "TERRESTRIS"]);
  });

  it("judges a specimen by its name of record: the expert's, where a volunteer's is in the taxon and the expert's is not", async () => {
    const w = await world();
    const [[sampleId]] = (await rows(w.conn, `SELECT s.entity_id FROM sample s WHERE s.sample_number = 'NONE'`)) as [[number]];
    const [[spId]] = (await rows(w.conn, `SELECT entity_id FROM specimen WHERE sample_id = ${sampleId}`)) as [[number]];
    await w.conn.run(
      `INSERT INTO determination (specimen_id, animal_id, determiner_name, is_expert, channel, recorded_at, verbatim_identification)
       VALUES (${spId}, ${await w.id("Nomada fervida")}, 'A Volunteer', false, 'in_app', TIMESTAMPTZ '2026-01-01 00:00:00+00', 'x'),
              (${spId}, ${await w.id("Bombus mixtus")}, NULL, true, 'ecdysis_import', TIMESTAMPTZ '2026-01-02 00:00:00+00', 'x')`,
    );
    for (const text of [`taxon=Nomada&taxon_rank=genus`, "taxon=Nomada"]) expect(await found(w, query(text)), text).not.toContain("NONE");
    expect(await found(w, query(`taxon=Bombus&taxon_rank=genus`))).toContain("NONE");
    expect(await found(w, query("taxon=Bombus"))).toContain("NONE");
  });

  it("finds the same for a reader who is not staff", async () => {
    const w = await world();
    const reader = { staff: false, personIds: [w.staff] };
    const q = query("taxon=Nomada&taxon_rank=genus");
    expect((await listSpecimens(w.db, q, w.staff, reader, { limit: 100, offset: 0, hostNames: new Map() })).total).toBe(5);
    expect((await listSamples(w.db, q, w.staff, reader, { limit: 100, offset: 0, hostNames: new Map() })).total).toBe(5);
  });

  it("ends on a cycle in the filing", async () => {
    const w = await world();
    // Nomada filed under its own species: a loop through the picked genus.
    await w.conn.run(`INSERT INTO animal_filing (animal_id, parent_id) SELECT g.entity_id, s.entity_id FROM animal g, animal s WHERE g.scientific_name = 'Nomada' AND s.scientific_name = 'Nomada fervida'`);
    const under = await taxonIdsUnder(w.db, "genus", "Nomada");
    expect(under).toContain(await w.id("Nomada fervida alpina"));
    expect(new Set(under).size).toBe(under!.length);
    expect(await found(w, query(`taxon=Nomada&taxon_rank=genus`))).toEqual(["GENUS", "SPECIES", "SPECIES2", "SUBGENUS", "SUBSPECIES"]);
  });

  it("combines with every determination state, the genus filter, the host rank and the sort by date determined, on both listings", async () => {
    const w = await world();
    const extras = ["", "&genus_agreement=agreed", "&genus_agreement=disagreed", "&host_rank=none", "&host_rank=species", "&host_rank=genus", "&sort=determined", "&sort=determined&dir=desc"];
    const combos = [...DETERMINATION_STATES.map((det) => `&det=${det}`), ...extras.slice(1), "&det=species&genus_agreement=agreed&host_rank=genus&sort=determined"];
    for (const extra of combos) {
      const q = query(`taxon=Nomada&taxon_rank=genus${extra}`);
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
    const q = query("taxon=Nomada&taxon_rank=genus");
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

  it("shows the picked taxon's name in the pill and the box, and sends its rank with the menu's own fields", async () => {
    const w = await app();
    for (const path of ["/specimens", "/samples"]) {
      const body = await (await w.server.request(`${path}?scope=all&taxon=Nomada&taxon_rank=genus`)).text();
      expect(body, path).toContain(`<taxon-filter-box rank-name="taxon_rank" picked="genus"><input id="taxon" name="taxon" type="text" value="Nomada" autocomplete="off"/></taxon-filter-box>`);
      // One pill, the taxon by its name.
      expect(body, path).toContain(`<span class="chip">Taxon: Nomada <a href="${path}?scope=all" aria-label="Remove the Taxon filter"`);
      expect(body.match(/class="chip"/g)).toHaveLength(1);
      // The menu's own form carries the rank itself, so the other columns' forms carry it as hidden fields and this one does not.
      const form = body.slice(body.lastIndexOf('<form method="get"', body.indexOf("<taxon-filter-box")), body.indexOf("<taxon-filter-box"));
      expect(form, path).not.toContain("taxon_rank");
      expect(body, path).toContain(`<input type="hidden" name="taxon_rank" value="genus"/>`);
      expect(body, path).toContain(`<input type="hidden" name="taxon" value="Nomada"/>`);
    }
  });

  it("is a plain text box with no rank when only text is asked for", async () => {
    const w = await app();
    const body = await (await w.server.request("/specimens?scope=all&taxon=Nom")).text();
    expect(body).toContain(`<taxon-filter-box rank-name="taxon_rank"><input id="taxon" name="taxon" type="text" value="Nom" autocomplete="off"/></taxon-filter-box>`);
    expect(body).toContain(`<span class="chip">Taxon starting with: Nom <a href="/specimens?scope=all" aria-label="Remove the Taxon starting with filter"`);
  });

  it("filters by the text, with a pill, when the rank and name name no node", async () => {
    const w = await app();
    const body = await (await w.server.request("/specimens?scope=all&taxon=Nomadinae&taxon_rank=genus")).text();
    expect(body).toContain(`<span class="chip">Taxon starting with: Nomadinae `);
    expect(body).toContain("6 specimens");
    // The page does not hold the stale rank: the box is drawn as a plain text box.
    expect(body).toContain(`<taxon-filter-box rank-name="taxon_rank"><input id="taxon" name="taxon" type="text" value="Nomadinae"`);
    expect(body).not.toContain('name="taxon_rank" value=');
  });

  it("carries the rank in the sort, search and paging links", async () => {
    const w = await app();
    const genus = await w.id("Nomada");
    // Sixty more specimens named Nomada, on the sample GENUS, so that there are two pages.
    await w.conn.run(
      `INSERT INTO specimen (sample_id, specimen_number, field_number)
       SELECT sp.sample_id, 1 + g, 'EXTRA' || g FROM specimen sp, generate_series(1, 60) t(g)
       WHERE sp.sample_id = (SELECT sample_id FROM specimen WHERE field_number IN (SELECT field_number FROM specimen) ORDER BY entity_id LIMIT 1 OFFSET 2)
         AND sp.specimen_number = 1`,
    );
    await w.conn.run(
      `INSERT INTO determination (specimen_id, animal_id, determiner_id, is_expert, channel, verbatim_identification)
       SELECT entity_id, ${genus}, ${w.staff}, true, 'ecdysis_import', 'x' FROM specimen WHERE field_number LIKE 'EXTRA%'`,
    );
    const body = await (await w.server.request("/specimens?scope=all&taxon=Nomada&taxon_rank=genus")).text();
    expect(body).toContain(`sort=field`);
    expect(body).toMatch(new RegExp(`href="/specimens\\?[^"]*taxon=Nomada&amp;taxon_rank=genus[^"]*page=2"`));
    expect(body).toMatch(new RegExp(`href="/specimens\\?[^"]*taxon=Nomada&amp;taxon_rank=genus[^"]*sort=field"`));
    expect(body).toContain(`<form class="search" role="search" method="get" action="/specimens"><input type="hidden" name="scope" value="all"/><input type="hidden" name="taxon" value="Nomada"/><input type="hidden" name="taxon_rank" value="genus"/>`);
  });

  it("is not a parameter of the API, which refuses it as it refuses any parameter it does not take", async () => {
    const w = await app();
    for (const path of ["/specimens", "/samples", "/specimens/count", "/samples/count"]) {
      const res = await w.api(`${path}?scope=all&taxon=Nomada&taxon_rank=genus`);
      expect(res.status, path).toBe(400);
      expect(((await res.json()) as { message: string }).message, path).toContain('Unknown parameter "taxon_rank"');
    }
  });

  it("filters the downloads", async () => {
    const w = await app();
    const csv = await (await w.server.request(`/samples.csv?scope=all&taxon=Nomada&taxon_rank=genus`)).text();
    expect(csv.split("\n").filter((l) => /^"?(GENUS|SPECIES|SUBGENUS|SUBSPECIES|SPECIES2)\b/.test(l)).length).toBe(5);
    expect(csv).not.toContain("PREFIXGENUS");
    const xlsx = await w.server.request(`/specimens.xlsx?scope=all&taxon=Nomada&taxon_rank=genus`);
    expect(xlsx.status).toBe(200);
    const read = readXlsxHere(new Uint8Array(await xlsx.arrayBuffer()));
    if (!read.ok) throw new Error(read.refusal);
    const cells = read.sheet.rows.map((r) => [...r.cells.values()].map((c) => c.text).join("|"));
    // The heading row and the five specimens, none of the others.
    expect(cells).toHaveLength(6);
    expect(cells.join("\n")).toContain("Nomada fervida alpina");
    expect(cells.join("\n")).not.toContain("Nomadopsis");
  });
});
