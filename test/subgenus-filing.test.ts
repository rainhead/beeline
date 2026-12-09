import { cp, appendFile, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { classificationsByAnimal } from "../src/app/dwc-archive.js";
import { entryTaxa, forgetEntryTaxa } from "../src/app/determine.js";
import { taxonIdsUnder } from "../src/app/listings.js";
import { nameRows } from "../src/app/specimen-workbook.js";
import { adoptEcdysisNames } from "../src/adopt-ecdysis.js";
import { createKysely } from "../src/db.js";
import { describeFiling, fileAnimalsByEcdysis } from "../src/file-animals.js";
import { loadEcdysisTaxonomy, matchAndFileAnimals } from "../src/load-ecdysis-taxonomy.js";
import { createMemoryDb, insertCleanSample, rows } from "./helpers.js";

/**
 * Discover Life files the tree's bee species among the subgenera of their
 * genus (beeline-2zst, ADR 0010). The thesaurus is the real fixture of
 * 2026-10-24, which holds Bombus and its species Bombus caliginosus and
 * Bombus vosnesenskii directly under the genus, and the subgenera Lasioglossum
 * (Dialictus), (Lasioglossum) and (Leuchalictus); the checklist is a few rows
 * written here in the table's own shape.
 */

const FIXTURE_TAXONOMY = new URL("./fixtures/ecdysis-taxonomy/", import.meta.url).pathname;
/** The fixture with one more row: Ecdysis calls Cullumanobombus a synonym, so the node made for it carries a synonym's id, and every refresh keeps it. */
let ECDYSIS_TAXONOMY: string;

let instance: DuckDBInstance;
let conn: DuckDBConnection;

const id = async (name: string): Promise<number> => Number((await rows(conn, `SELECT entity_id FROM animal WHERE scientific_name = '${name}'`))[0]![0]);
async function node(rank: string, name: string, parent: string | null): Promise<void> {
  await conn.run(
    `INSERT INTO animal (rank, scientific_name, parent_id) VALUES ('${rank}', '${name}', ${parent === null ? "NULL" : await id(parent)})`,
  );
}

/** Where a node sits now, by name. */
const under = async (name: string) =>
  (await rows(conn, `SELECT p.scientific_name FROM animal_tree a LEFT JOIN animal p ON p.entity_id = a.filed_under_id WHERE a.scientific_name = '${name}'`))[0]![0];

let line = 0;
/** One accepted species of Discover Life's checklist, with the subgenus as that file writes it. */
async function checklist(species: string, genus: string, subgenus: string | null): Promise<void> {
  line += 1;
  await conn.run(
    `INSERT INTO discoverlife_name (line_number, name, rank, relation, accepted_name, genus, subgenus, release, fetched_on)
     VALUES (${line}, '${species}', 'species', 'accepted', '${species}', '${genus}', ${subgenus === null ? "NULL" : `'${subgenus}'`}, 'v57.0', DATE '2026-12-08')`,
  );
}

const filing = (source = "discoverlife") =>
  rows(
    conn,
    `SELECT a.scientific_name, p.scientific_name, f.source, f.discoverlife_release FROM animal_filing f
     JOIN animal a ON a.entity_id = f.animal_id JOIN animal p ON p.entity_id = f.parent_id WHERE f.source = '${source}' ORDER BY 1`,
  );
const snapshot = () => rows(conn, "SELECT animal_id, parent_id, source, CAST(filed_at AS TEXT) FROM animal_filing ORDER BY 1");
const stale = async () => [
  (await rows(conn, "SELECT count(*) FROM animal_filing_stale"))[0]![0],
  (await rows(conn, "SELECT count(*) FROM animal_ecdysis_stale"))[0]![0],
];

async function baseTree(): Promise<void> {
  await node("kingdom", "Animalia", null);
  await node("family", "Apidae", "Animalia");
  await node("family", "Halictidae", "Animalia");
  await node("genus", "Bombus", "Apidae");
  await node("genus", "Lasioglossum", "Halictidae");
  await node("genus", "Halictus", "Halictidae");
  await node("species", "Bombus vosnesenskii", "Bombus");
  await node("species", "Bombus caliginosus", "Bombus");
  await node("species", "Lasioglossum tenax", "Lasioglossum");
  await node("species", "Halictus confusus", "Halictus");
  // A subgenus the tree already holds, and Ecdysis too.
  await node("subgenus", "Lasioglossum (Dialictus)", "Lasioglossum");
}

async function checklistRows(): Promise<void> {
  await checklist("Bombus vosnesenskii", "Bombus", "Pyrobombus");
  await checklist("Bombus caliginosus", "Bombus", "Cullumanobombus");
  await checklist("Lasioglossum tenax", "Lasioglossum", "Dialictus");
  // The name is in Discover Life only under another genus.
  await checklist("Halictus confusus", "Lasioglossum", "Dialictus");
}

beforeAll(async () => {
  ECDYSIS_TAXONOMY = join(await mkdtemp(join(tmpdir(), "subgenus-filing-")), "/");
  await cp(FIXTURE_TAXONOMY, ECDYSIS_TAXONOMY, { recursive: true });
  await appendFile(join(ECDYSIS_TAXONOMY, "ecdysis-taxa.csv"), "999001,Bombus (Cullumanobombus),,190,173433,synonym,487834\n");
});

beforeEach(async () => {
  ({ instance, conn } = await createMemoryDb());
  line = 0;
  await baseTree();
  await loadEcdysisTaxonomy(conn, ECDYSIS_TAXONOMY);
  await checklistRows();
});

describe("filing species under the subgenera Discover Life gives", () => {
  test("a placed species goes under an existing subgenus, or under one made for it", async () => {
    const result = await matchAndFileAnimals(conn);
    expect(await under("Lasioglossum tenax")).toBe("Lasioglossum (Dialictus)");
    expect(await under("Bombus vosnesenskii")).toBe("Bombus (Pyrobombus)");
    expect(await under("Bombus caliginosus")).toBe("Bombus (Cullumanobombus)");
    // The made nodes sit under their genus by their creation parent, so they need no filing row.
    expect(await under("Bombus (Pyrobombus)")).toBe("Bombus");
    expect(result.subgenera).toMatchObject({
      loaded: true,
      placed: 3,
      moved: 3,
      created: ["Bombus (Cullumanobombus)", "Bombus (Pyrobombus)"],
      notPlaced: { other_genus: 1 },
    });
    expect(await filing()).toEqual([
      ["Bombus caliginosus", "Bombus (Cullumanobombus)", "discoverlife", "v57.0"],
      ["Bombus vosnesenskii", "Bombus (Pyrobombus)", "discoverlife", "v57.0"],
      ["Lasioglossum tenax", "Lasioglossum (Dialictus)", "discoverlife", "v57.0"],
    ]);
    // Ecdysis's rows are its own and carry no release.
    expect((await filing("ecdysis")).map((r) => [r[0], r[1], r[3]])).toEqual([
      ["Bombus", "Bombini", null],
      ["Lasioglossum", "Halictini", null],
    ]);
    // Each made node has exactly the id the store's match gives it: a synonym's, or none.
    expect(await rows(conn, "SELECT scientific_name, CAST(ecdysis_tid AS INTEGER) FROM animal WHERE rank = 'subgenus' ORDER BY 1")).toEqual([
      ["Bombus (Cullumanobombus)", 999001],
      ["Bombus (Pyrobombus)", null],
      ["Lasioglossum (Dialictus)", 487834],
    ]);
    expect(await stale()).toEqual([0n, 0n]);
    // The two values schema/020 says a test holds.
    expect(await rows(conn, "SELECT DISTINCT source FROM animal_filing ORDER BY 1")).toEqual([["discoverlife"], ["ecdysis"]]);
    // A species under a subgenus still has its genus as its anchor.
    expect(await rows(conn, "SELECT g.scientific_name FROM animal_anchor x JOIN animal g ON g.entity_id = x.anchor_id WHERE x.entity_id = " + (await id("Bombus vosnesenskii")))).toEqual([["Bombus"]]);
    expect(describeFiling(result)).toContain("Discover Life files 3 species under a subgenus, 3 moved this run");
  });

  test("a second run writes nothing", async () => {
    await matchAndFileAnimals(conn);
    const filed = await snapshot();
    const animals = await rows(conn, "SELECT count(*) FROM animal");
    const again = await matchAndFileAnimals(conn);
    expect(again.subgenera).toMatchObject({ placed: 3, moved: 0, created: [] });
    expect(again.moved).toEqual([]);
    expect(await snapshot()).toEqual(filed);
    expect(await rows(conn, "SELECT count(*) FROM animal")).toEqual(animals);
  });

  test("the weekly Ecdysis taxonomy load leaves the subgenus filing in place", async () => {
    await matchAndFileAnimals(conn);
    const filed = await snapshot();
    const refresh = await loadEcdysisTaxonomy(conn, ECDYSIS_TAXONOMY);
    expect(refresh.filing.subgenera).toMatchObject({ placed: 3, moved: 0 });
    expect(await snapshot()).toEqual(filed);
    expect(await under("Bombus vosnesenskii")).toBe("Bombus (Pyrobombus)");
    // The refresh keeps the synonym's id the made node was given.
    expect(await rows(conn, "SELECT CAST(ecdysis_tid AS INTEGER) FROM animal WHERE scientific_name = 'Bombus (Cullumanobombus)'")).toEqual([[999001]]);
    // Ecdysis still files the genera: Bombus under its tribe, the species' anchor unchanged.
    expect(await under("Bombus")).toBe("Bombini");
    expect(await stale()).toEqual([0n, 0n]);
  });

  test("an unloaded checklist deletes nothing, and says so", async () => {
    await matchAndFileAnimals(conn);
    const filed = await snapshot();
    await conn.run("DELETE FROM discoverlife_name");
    const result = await matchAndFileAnimals(conn);
    expect(result.subgenera).toMatchObject({ loaded: false, placed: 0, keptUnloaded: 3 });
    expect(describeFiling(result)).toContain("Discover Life's checklist is not loaded, so its 3 filings of species under subgenera were left as they were");
    expect(await snapshot()).toEqual(filed);
    // The weekly refresh does the same, and the rule has one row or none for each node.
    await loadEcdysisTaxonomy(conn, ECDYSIS_TAXONOMY);
    expect(await snapshot()).toEqual(filed);
    expect(await rows(conn, "SELECT count(*) FROM (SELECT entity_id FROM animal_filing_rule GROUP BY 1 HAVING count(*) > 1)")).toEqual([[0n]]);
    expect(await stale()).toEqual([0n, 0n]);
    // Loaded again, with a species Discover Life no longer places, the filing follows it.
    await checklist("Bombus vosnesenskii", "Bombus", null);
    await checklist("Bombus caliginosus", "Bombus", "Cullumanobombus");
    await checklist("Lasioglossum tenax", "Lasioglossum", "Dialictus");
    const after = await matchAndFileAnimals(conn);
    expect(after.subgenera).toMatchObject({ loaded: true, placed: 2, moved: 1 });
    expect(await under("Bombus vosnesenskii")).toBe("Bombus");
  });

  test("a species in another genus than Discover Life's is left where it is", async () => {
    const result = await matchAndFileAnimals(conn);
    expect(await under("Halictus confusus")).toBe("Halictus");
    expect(await rows(conn, "SELECT outcome FROM animal_discoverlife_subgenus WHERE species_name = 'Halictus confusus'")).toEqual([["other_genus"]]);
    expect(result.subgenera.notPlaced.other_genus).toBe(1);
  });

  test("a node has one rule row, whichever source files it", async () => {
    await matchAndFileAnimals(conn);
    expect(await rows(conn, "SELECT count(*) FROM (SELECT entity_id FROM animal_filing_rule GROUP BY 1 HAVING count(*) > 1)")).toEqual([[0n]]);
    expect(await rows(conn, `SELECT source FROM animal_filing_rule WHERE entity_id = ${await id("Bombus vosnesenskii")}`)).toEqual([["discoverlife"]]);
    // Ecdysis's own rule still reaches the genus.
    expect(await rows(conn, `SELECT source FROM animal_filing_rule WHERE entity_id = ${await id("Bombus")}`)).toEqual([["ecdysis"]]);
    expect(await rows(conn, "SELECT count(*) FROM animal_filing_stale")).toEqual([[0n]]);
  });

  test("runs when the thesaurus is empty too", async () => {
    await conn.run("DELETE FROM ecdysis_taxon");
    await conn.run("DELETE FROM animal_filing");
    await conn.run("UPDATE animal SET ecdysis_tid = NULL");
    const result = await matchAndFileAnimals(conn);
    expect((await fileAnimalsByEcdysis(conn)).needsCachedLoad).toBe(false);
    expect(result.subgenera.placed).toBe(3);
    expect(await under("Bombus vosnesenskii")).toBe("Bombus (Pyrobombus)");
    expect(await stale()).toEqual([0n, 0n]);
  });

  test("a species adopted later is filed in the same run", async () => {
    await conn.run("DELETE FROM animal WHERE scientific_name = 'Bombus caliginosus'");
    await adoptEcdysisNames(conn, ["Bombus caliginosus"]);
    expect(await under("Bombus caliginosus")).toBe("Bombus (Cullumanobombus)");
    expect(await stale()).toEqual([0n, 0n]);
  });

  test("subspecies follow their species", async () => {
    await matchAndFileAnimals(conn);
    await node("subspecies", "Bombus vosnesenskii nova", "Bombus vosnesenskii");
    await matchAndFileAnimals(conn);
    expect(await under("Bombus vosnesenskii nova")).toBe("Bombus vosnesenskii");
    expect(await rows(conn, `SELECT count(*) FROM animal_anchor WHERE entity_id = ${await id("Bombus vosnesenskii nova")} AND anchor_id = ${await id("Bombus vosnesenskii")}`)).toEqual([[1n]]);
  });

  test("a store rebuilt from the same names and checklist files the same way", async () => {
    await matchAndFileAnimals(conn);
    const first = await filing();
    const firstSubgenera = await rows(conn, "SELECT scientific_name FROM animal WHERE rank = 'subgenus' ORDER BY 1");
    // A reseeded store has the same species under their genus, the thesaurus and the checklist carried over.
    const other = await createMemoryDb();
    const saved = conn;
    conn = other.conn;
    try {
      line = 0;
      await baseTree();
      await loadEcdysisTaxonomy(conn, ECDYSIS_TAXONOMY);
      await checklistRows();
      await matchAndFileAnimals(conn);
      expect(await filing()).toEqual(first);
      expect(await rows(conn, "SELECT scientific_name FROM animal WHERE rank = 'subgenus' ORDER BY 1")).toEqual(firstSubgenera);
    } finally {
      conn = saved;
    }
  });
});

describe("what reads the tree now that a subgenus is an ancestor", () => {
  test("the picker and the workbook's Names tab leave out a made subgenus nothing vouches for, and keep one with a determination", async () => {
    await matchAndFileAnimals(conn);
    // Lasioglossum (Dialictus) existed before the filing: take its Ecdysis id away and give it a determination instead,
    // so only the determination keeps it offered. Bombus (Cullumanobombus) has a synonym's id. Bombus (Pyrobombus), made by
    // the filing with no id and no determination, is hidden.
    await conn.run("UPDATE animal SET ecdysis_tid = NULL WHERE scientific_name = 'Lasioglossum (Dialictus)'");
    await conn.run(`INSERT INTO person (display_name) VALUES ('Ada')`);
    const sample = await insertCleanSample(conn);
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, 1, '26000101')`);
    await conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification)
       SELECT (SELECT max(entity_id) FROM specimen), ${await id("Lasioglossum (Dialictus)")}, true, 'in_app', 'Lasioglossum (Dialictus)'`,
    );
    forgetEntryTaxa();
    const db = createKysely(instance);
    const names = async () => (await entryTaxa(db, Date.now(), [])).map((t) => t.name);
    const workbook = async () => (await nameRows(db)).map((r) => r[0]);
    for (const offered of [names, workbook]) {
      expect(await offered()).toContain("Lasioglossum (Dialictus)");
      expect(await offered()).toContain("Bombus (Cullumanobombus)");
      expect(await offered()).not.toContain("Bombus (Pyrobombus)");
    }
    // Its species are offered, with the family found by walking through the hidden subgenus.
    const species = (await entryTaxa(db, Date.now(), [])).find((t) => t.name === "Bombus vosnesenskii");
    expect(species).toMatchObject({ family: "Apidae", bee: true });
    await conn.run(
      `INSERT INTO animal_curation (animal_id, kind, ecdysis_fetched_on, taxonomist, decided_on, reason)
       VALUES (${await id("Bombus (Pyrobombus)")}, 'addition', DATE '2026-12-08', 'Test', DATE '2026-12-08', 'A subgenus the program keeps')`,
    );
    forgetEntryTaxa();
    expect(await names()).toContain("Bombus (Pyrobombus)");
    expect(await workbook()).toContain("Bombus (Pyrobombus)");
  });

  test("the listings' Taxon box lists a subgenus the picker hides, and picking it finds the specimens of its species", async () => {
    await matchAndFileAnimals(conn);
    await conn.run(`INSERT INTO person (display_name) VALUES ('Ada')`);
    const sample = await insertCleanSample(conn);
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, 1, '26000102')`);
    await conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification)
       SELECT (SELECT max(entity_id) FROM specimen), ${await id("Bombus vosnesenskii")}, true, 'in_app', 'Bombus vosnesenskii'`,
    );
    forgetEntryTaxa();
    const db = createKysely(instance);
    // Bombus (Pyrobombus) has no Ecdysis id, curation addition or determination, so the picker's rule hides it.
    const picker = (await entryTaxa(db, Date.now(), [])).map((t) => t.name);
    const box = await entryTaxa(db, Date.now(), [], true);
    expect(picker).not.toContain("Bombus (Pyrobombus)");
    expect(box.map((t) => t.name)).toContain("Bombus (Pyrobombus)");
    // The box lists what the picker lists, and only that and the subgenera the picker hides.
    expect(box.filter((t) => t.rank !== "subgenus").map((t) => t.name)).toEqual(
      (await entryTaxa(db, Date.now(), [])).filter((t) => t.rank !== "subgenus").map((t) => t.name),
    );
    const ids = await taxonIdsUnder(db, "subgenus", "Bombus (Pyrobombus)", []);
    expect(ids).toContain(await id("Bombus vosnesenskii"));
    const found = await rows(conn, `SELECT count(*) FROM determination WHERE animal_id IN (${ids!.join(",")})`);
    expect(found).toEqual([[1n]]);
  });

  test("picking a subgenus also finds a twin spelling of a species it holds, though the twin sits under the genus", async () => {
    await matchAndFileAnimals(conn);
    await node("species", "Bombus vosnesenskius", "Bombus");
    const spellings = [
      { rank: "species", name: "Bombus vosnesenskius", offered_name: "Bombus vosnesenskii", decided_by: "Test", decided_on: "2026-12-08", reason: "Twin spellings." },
    ];
    const db = createKysely(instance);
    const found = await taxonIdsUnder(db, "subgenus", "Bombus (Pyrobombus)", spellings);
    expect(found).toEqual([await id("Bombus (Pyrobombus)"), await id("Bombus vosnesenskii"), await id("Bombus vosnesenskius")].sort((x, y) => x - y));
    expect(await under("Bombus vosnesenskius")).toBe("Bombus");
  });

  test("the Darwin Core archive's classification writes the subgenus with its genus, as the term asks", async () => {
    await matchAndFileAnimals(conn);
    const map = await classificationsByAnimal(createKysely(instance));
    expect(map.get(await id("Bombus vosnesenskii"))).toMatchObject({ genus: "Bombus", subgenus: "Bombus (Pyrobombus)" });
    expect(map.get(await id("Halictus confusus"))?.subgenus).toBeUndefined();
  });

  test("no label reads the tree or a determination, so none can change", async () => {
    for (const file of ["label-text.ts", "label-pdf.ts", "labels-in-run.ts", "label-pdf-worker.ts"]) {
      const text = await readFile(new URL(`../src/${file}`, import.meta.url), "utf8").catch(async () => readFile(new URL(`../src/app/${file}`, import.meta.url), "utf8"));
      expect(text, file).not.toMatch(/animal_tree|animal_filing|animal_anchor|FROM animal|JOIN animal/);
    }
  });
});
