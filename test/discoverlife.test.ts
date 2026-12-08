import { beforeEach, describe, expect, test } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { copyFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryDb, rows } from "./helpers.js";
import { migrate, MIGRATIONS_DIR, schemaDrift } from "../src/migrate.js";
import { fetchDiscoverLife, md5Of } from "../src/fetch-discoverlife.js";
import { describeDiscoverLife, loadDiscoverLife } from "../src/load-discoverlife.js";

/**
 * Discover Life's checklist, loaded and read against the tree (beeline-pcno).
 * The fixture is a dozen lines in the shape of the Zenodo file: each case the
 * view has a rule for has a line or two.
 */

const FIXTURE = new URL("./fixtures/discoverlife/discoverlife-Anthophila.tsv", import.meta.url).pathname;
let FIXTURE_MD5: string;
let conn: DuckDBConnection;
let dir: string;

async function folder(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "beeline-discoverlife-"));
  await copyFile(FIXTURE, join(d, "discoverlife-Anthophila.tsv"));
  await writeFile(join(d, "manifest.json"), JSON.stringify({ fetchedAt: "2026-12-08T10:00:00.000Z" }));
  return d;
}

async function node(rank: string, name: string, parent?: string): Promise<void> {
  const parentId = parent === undefined ? "NULL" : `(SELECT entity_id FROM animal WHERE scientific_name = '${parent}')`;
  await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) VALUES ('${rank}', '${name}', ${parentId})`);
}

const placement = () =>
  rows(conn, "SELECT species_name, outcome, subgenus, target_name, target_animal_id IS NOT NULL FROM animal_discoverlife_subgenus ORDER BY species_name");

beforeEach(async () => {
  FIXTURE_MD5 = md5Of(await readFile(FIXTURE));
  ({ conn } = await createMemoryDb());
  dir = await folder();
  for (const g of ["Bombus", "Andrena", "Anthophora", "Nomada", "Osmia", "Lasioglossum", "Halictus", "Triepeolus", "Hylaeus"]) await node("genus", g);
  await node("subgenus", "Bombus (Pyrobombus)", "Bombus");
  await node("subgenus", "Osmia (Diceratosmia)", "Osmia");
  const species: [string, string][] = [
    ["Bombus bifarius", "Bombus"],
    ["Andrena prunorum", "Andrena"],
    ["Anthophora ornata", "Anthophora"],
    ["Nomada ruficornis", "Nomada"],
    ["Osmia lignaria", "Osmia"],
    ["Lasioglossum tenax", "Lasioglossum"],
    ["Halictus confusus", "Halictus"],
    ["Triepeolus rugosus", "Triepeolus"],
    ["Hylaeus mesillae", "Hylaeus"],
    ["Hylaeus nowhere", "Hylaeus"],
  ];
  for (const [name, genus] of species) await node("species", name, genus);
});

describe("loading the checklist", () => {
  test("keeps each line, with the path taken apart and None made NULL", async () => {
    const result = await loadDiscoverLife(conn, dir, { expectedMd5: FIXTURE_MD5 });
    expect(result.rows).toBe(13);
    expect(result.fetchedOn).toBe("2026-12-08");
    expect(
      await rows(
        conn,
        `SELECT name, relation, rank, accepted_name, family, subfamily, tribe, subtribe, genus, subgenus
         FROM discoverlife_name WHERE line_number IN (1, 2, 12, 13) ORDER BY line_number`,
      ),
    ).toEqual([
      ["Bombus bifarius", "accepted", "species", "Bombus bifarius", "Apidae", "Apinae", "Bombini", null, "Bombus", "Pyrobombus"],
      ["Andrena prunorum", "accepted", "species", "Andrena prunorum", "Andrenidae", "Andreninae", null, null, "Andrena", "Callandrena_sensu_lato"],
      ["Acanthidium batrae", "homonym", null, null, null, null, null, null, null, null],
      ["Pyrobombus", "accepted", "subgenus", "Pyrobombus", "Apidae", "Apinae", "Bombini", null, "Bombus", "Pyrobombus"],
    ]);
  });

  test("loading again writes nothing, and a shorter file takes lines away", async () => {
    await loadDiscoverLife(conn, dir, { expectedMd5: FIXTURE_MD5 });
    const again = await loadDiscoverLife(conn, dir, { expectedMd5: FIXTURE_MD5 });
    expect(again.rows).toBe(13);
    const shorter = await mkdtemp(join(tmpdir(), "beeline-discoverlife-"));
    const lines = (await readFile(FIXTURE, "utf8")).split("\n");
    const text = lines.slice(0, 8).join("\n") + "\n";
    await writeFile(join(shorter, "discoverlife-Anthophila.tsv"), text);
    await writeFile(join(shorter, "manifest.json"), JSON.stringify({ fetchedAt: "2026-12-09T10:00:00.000Z" }));
    const result = await loadDiscoverLife(conn, shorter, { expectedMd5: md5Of(Buffer.from(text)) });
    expect(result.rows).toBe(7);
    expect(await rows(conn, "SELECT DISTINCT CAST(fetched_on AS TEXT) FROM discoverlife_name")).toEqual([["2026-12-09"]]);
  });

  test("refuses a file whose md5 is not the pinned one, and leaves the table as it was", async () => {
    await expect(loadDiscoverLife(conn, dir)).rejects.toThrow(/not the pinned 3b7af02a/);
    expect(await rows(conn, "SELECT count(*) FROM discoverlife_name")).toEqual([[0n]]);
    await expect(loadDiscoverLife(conn, dir, { expectedMd5: "0".repeat(32) })).rejects.toThrow(/refusing to load/);
  });

  test("a fetch refuses a download whose md5 differs, and keeps the file it had", async () => {
    const out = await mkdtemp(join(tmpdir(), "beeline-discoverlife-"));
    const body = await readFile(FIXTURE);
    const serve = (bytes: Uint8Array) => (async () => new Response(bytes as BodyInit)) as unknown as typeof fetch;
    await fetchDiscoverLife({ dir: out, fetch: serve(body), expectedMd5: FIXTURE_MD5 });
    expect(await readFile(join(out, "discoverlife-Anthophila.tsv"))).toEqual(body);
    await expect(fetchDiscoverLife({ dir: out, fetch: serve(Buffer.from("damaged")), expectedMd5: FIXTURE_MD5 })).rejects.toThrow(/not kept/);
    expect(await readFile(join(out, "discoverlife-Anthophila.tsv"))).toEqual(body);
  });
});

describe("where Discover Life would file each species", () => {
  beforeEach(async () => {
    await loadDiscoverLife(conn, dir, { expectedMd5: FIXTURE_MD5 });
  });

  test("applies each rule and moves nothing", async () => {
    const before = await rows(conn, "SELECT count(*) FROM animal_filing");
    expect(await placement()).toEqual([
      // A suffix is dropped; the tree has no such node.
      ["Andrena prunorum", "placed", "Callandrena", "Andrena (Callandrena)", false],
      // Uncertain counts as no subgenus.
      ["Anthophora ornata", "no_subgenus", null, null, false],
      // Accepted preferred over a synonym row naming another subgenus; the node exists.
      ["Bombus bifarius", "placed", "Pyrobombus", "Bombus (Pyrobombus)", true],
      // The name is in Discover Life only under another genus.
      ["Halictus confusus", "other_genus", null, null, false],
      ["Hylaeus mesillae", "placed", "Paraprosopis", "Hylaeus (Paraprosopis)", false],
      ["Hylaeus nowhere", "absent", null, null, false],
      // Found only as a synonym: read through its accepted name.
      ["Lasioglossum tenax", "placed", "Dialictus", "Lasioglossum (Dialictus)", false],
      ["Nomada ruficornis", "no_subgenus", null, null, false],
      // The accepted row says Osmia (Osmia); the synonym row's Diceratosmia is not read.
      ["Osmia lignaria", "placed", "Osmia", "Osmia (Osmia)", false],
      // Two accepted rows disagree.
      ["Triepeolus rugosus", "ambiguous", null, null, false],
    ]);
    expect(await rows(conn, "SELECT count(*) FROM animal_filing")).toEqual(before);
  });

  test("matches an existing subgenus node by rank and gives the id Ecdysis's match would", async () => {
    // A species-rank node spelled like the subgenus must not count as one.
    await node("species", "Hylaeus (Paraprosopis)");
    await conn.run(
      `INSERT INTO ecdysis_taxon (tid, rank, name, status, accepted_tid, fetched_on) VALUES
         (1, 'subgenus', 'Bombus (Pyrobombus)', 'accepted', 1, DATE '2026-12-01'),
         (2, 'subgenus', 'Hylaeus (Paraprosopis)', 'accepted', 2, DATE '2026-12-01'),
         (3, 'subgenus', 'Andrena (Callandrena)', 'synonym', 2, DATE '2026-12-01')`,
    );
    await conn.run("UPDATE animal SET ecdysis_tid = 1 WHERE scientific_name = 'Bombus (Pyrobombus)'");
    expect(
      await rows(
        conn,
        `SELECT species_name, target_animal_id IS NOT NULL, target_ecdysis_standing, target_ecdysis_tid
         FROM animal_discoverlife_subgenus WHERE outcome = 'placed' ORDER BY species_name`,
      ),
    ).toEqual([
      ["Andrena prunorum", false, "synonym", 3n],
      ["Bombus bifarius", true, "accepted", 1n],
      ["Hylaeus mesillae", false, "accepted", 2n],
      ["Lasioglossum tenax", false, "absent", null],
      ["Osmia lignaria", false, "absent", null],
    ]);
  });

  test("the report counts nodes and the reasons, and says what Ecdysis files differently", async () => {
    await conn.run(
      `INSERT INTO ecdysis_taxon (tid, rank, name, status, accepted_tid, fetched_on) VALUES
         (10, 'subgenus', 'Hylaeus (Paraprosopis)', 'accepted', 10, DATE '2026-12-01'),
         (11, 'subgenus', 'Osmia (Diceratosmia)', 'accepted', 11, DATE '2026-12-01')`,
    );
    await conn.run(
      `INSERT INTO ecdysis_taxon (tid, rank, name, status, accepted_tid, parent_tid, fetched_on) VALUES
         (20, 'species', 'Osmia lignaria', 'accepted', 20, 11, DATE '2026-12-01')`,
    );
    await conn.run("UPDATE animal SET ecdysis_tid = 20 WHERE scientific_name = 'Osmia lignaria'");
    const { report } = await loadDiscoverLife(conn, dir, { expectedMd5: FIXTURE_MD5 });
    expect(report.placed).toBe(5);
    expect(report.nodes).toEqual({ existing: 1, toCreateAcceptedInEcdysis: 1, toCreateNotAcceptedInEcdysis: 3 });
    expect(report.unusedNodes).toEqual(["Osmia (Diceratosmia)"]);
    expect(report.notPlaced).toEqual({ absent: 1, other_genus: 1, ambiguous: 1, no_subgenus: 2 });
    expect(report.ecdysisDiffers).toEqual({
      count: 1,
      examples: ["Osmia lignaria: Ecdysis Osmia (Diceratosmia), Discover Life Osmia (Osmia)"],
    });
    expect(describeDiscoverLife({ rows: 13, accepted: 9, release: "v57.0", fetchedOn: "2026-12-08", report })).toContain("moving nothing");
  });
});

describe("migration 0143", () => {
  test("brings the table and the view to a deployed store, leaving it as the schema makes it", async () => {
    const { conn: c } = await createMemoryDb();
    const shape = () =>
      rows(
        c,
        `SELECT 'column', c.column_name, c.data_type, c.is_nullable, d.comment FROM information_schema.columns c
           LEFT JOIN duckdb_columns() d ON d.table_name = c.table_name AND d.column_name = c.column_name
           WHERE c.table_name = 'discoverlife_name'
         UNION ALL SELECT 'table', table_name, NULL, NULL, comment FROM duckdb_tables() WHERE table_name = 'discoverlife_name'
         UNION ALL SELECT 'view', view_name, NULL, NULL, comment FROM duckdb_views() WHERE view_name = 'animal_discoverlife_subgenus'
         ORDER BY 1, 2`,
      );
    const built = await shape();
    expect(built.length).toBe(17);
    await c.run("DROP VIEW animal_discoverlife_subgenus");
    await c.run("DROP TABLE discoverlife_name");
    expect(await shape()).toEqual([]);
    const migrations = await mkdtemp(join(tmpdir(), "migration-0143-"));
    await copyFile(join(MIGRATIONS_DIR, "0143-discoverlife.sql"), join(migrations, "9999-under-test.sql"));
    expect(await migrate(c, { dir: migrations })).toEqual(["9999-under-test.sql"]);
    expect(await shape()).toEqual(built);
    expect(await schemaDrift(c)).toEqual([]);
  });
});
