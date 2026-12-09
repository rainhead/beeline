import { beforeEach, describe, expect, test } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { copyFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryDb, rows } from "./helpers.js";
import { migrate, MIGRATIONS_DIR, schemaDrift } from "../src/migrate.js";
import { fetchDiscoverLife, md5Of } from "../src/fetch-discoverlife.js";
import { NO_FILING } from "../src/file-animals.js";
import { describeDiscoverLife, discoverLifeReport, loadDiscoverLife, refreshDiscoverLife } from "../src/load-discoverlife.js";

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

async function folderWith(text: string, fetchedAt: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "beeline-discoverlife-"));
  await writeFile(join(d, "discoverlife-Anthophila.tsv"), text);
  await writeFile(join(d, "manifest.json"), JSON.stringify({ fetchedAt }));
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
  for (const g of ["Bombus", "Andrena", "Anthophora", "Nomada", "Osmia", "Lasioglossum", "Halictus", "Triepeolus", "Hylaeus", "Coelioxys", "Anthidium"]) await node("genus", g);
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
    ["Coelioxys alternatus", "Coelioxys"],
    ["Anthidium palliventre", "Anthidium"],
  ];
  for (const [name, genus] of species) await node("species", name, genus);
});

describe("loading the checklist", () => {
  test("keeps each line, with the path taken apart and None made NULL", async () => {
    const result = await loadDiscoverLife(conn, dir, { expectedMd5: FIXTURE_MD5 });
    expect(result.rows).toBe(15);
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

  test("loading the same file again writes no row, whatever day it is, and rewrites only a row that differs", async () => {
    await loadDiscoverLife(conn, dir, { expectedMd5: FIXTURE_MD5 });
    // Mark every row with an old day and spoil one: a row the merge rewrites takes the manifest's day back.
    await conn.run("UPDATE discoverlife_name SET fetched_on = DATE '2020-01-01'");
    await conn.run("UPDATE discoverlife_name SET authorship = 'spoiled' WHERE line_number = 2");
    await writeFile(join(dir, "manifest.json"), JSON.stringify({ fetchedAt: "2026-12-09T10:00:00.000Z" }));
    const again = await loadDiscoverLife(conn, dir, { expectedMd5: FIXTURE_MD5 });
    expect(again.rows).toBe(15);
    expect(await rows(conn, "SELECT line_number, authorship, CAST(fetched_on AS TEXT) FROM discoverlife_name WHERE fetched_on <> DATE '2020-01-01'")).toEqual([
      [2, "Cockerell, 1896", "2026-12-09"],
    ]);
    expect(await rows(conn, "SELECT count(*) FROM discoverlife_name WHERE fetched_on = DATE '2020-01-01'")).toEqual([[14n]]);
  });

  test("a shorter file takes lines away", async () => {
    await loadDiscoverLife(conn, dir, { expectedMd5: FIXTURE_MD5 });
    const text = (await readFile(FIXTURE, "utf8")).split("\n").slice(0, 8).join("\n") + "\n";
    const shorter = await folderWith(text, "2026-12-09T10:00:00.000Z");
    const result = await loadDiscoverLife(conn, shorter, { expectedMd5: md5Of(Buffer.from(text)) });
    expect(result.rows).toBe(7);
  });

  test("refuses a file whose md5 is not the pinned one, and leaves a loaded table as it was", async () => {
    await loadDiscoverLife(conn, dir, { expectedMd5: FIXTURE_MD5 });
    const snapshot = () => rows(conn, "SELECT * FROM discoverlife_name ORDER BY line_number");
    const loaded = await snapshot();
    expect(loaded.length).toBe(15);
    await expect(loadDiscoverLife(conn, dir)).rejects.toThrow(/not the pinned 3b7af02a/);
    await expect(loadDiscoverLife(conn, dir, { expectedMd5: "0".repeat(32) })).rejects.toThrow(/refusing to load/);
    expect(await snapshot()).toEqual(loaded);
  });

  test("refuses, inside the transaction, a file with no accepted species or an unknown relation, leaving the table as it was", async () => {
    await loadDiscoverLife(conn, dir, { expectedMd5: FIXTURE_MD5 });
    const snapshot = () => rows(conn, "SELECT * FROM discoverlife_name ORDER BY line_number");
    const loaded = await snapshot();
    const lines = (await readFile(FIXTURE, "utf8")).split("\n");
    const header = lines[0]!;
    const refused = async (text: string, message: RegExp) => {
      const d = await folderWith(text, "2026-12-09T10:00:00.000Z");
      await expect(loadDiscoverLife(conn, d, { expectedMd5: md5Of(Buffer.from(text)) })).rejects.toThrow(message);
      expect(await snapshot()).toEqual(loaded);
      // The transaction was rolled back, so the next load can begin one.
      await conn.run("BEGIN TRANSACTION");
      await conn.run("ROLLBACK");
    };
    // Only a homonym line: no accepted species.
    await refused([header, lines.find((l) => l.includes("HOMONYM_OF"))!].join("\n") + "\n", /no accepted species/);
    // A relation the loader does not know.
    await refused(lines.slice(0, 3).join("\n").replace("HAS_ACCEPTED_NAME", "SOMETHING_NEW") + "\n", /relation this loader does not know/);
  });

  test("a fetch refuses a download whose md5 differs, and keeps the file it had", async () => {
    const out = await mkdtemp(join(tmpdir(), "beeline-discoverlife-"));
    const body = await readFile(FIXTURE);
    const serve = (bytes: Uint8Array) => (async () => new Response(bytes as BodyInit)) as unknown as typeof fetch;
    await fetchDiscoverLife({ dir: out, fetch: serve(body), expectedMd5: FIXTURE_MD5 });
    expect(await readFile(join(out, "discoverlife-Anthophila.tsv"))).toEqual(body);
    await expect(fetchDiscoverLife({ dir: out, fetch: serve(Buffer.from("damaged")), expectedMd5: "0".repeat(32) })).rejects.toThrow(/not kept/);
    expect(await readFile(join(out, "discoverlife-Anthophila.tsv"))).toEqual(body);
  });
});

describe("where Discover Life would file each species", () => {
  beforeEach(async () => {
    // The view alone: nothing is filed, so each case reads the tree as it stood before the load.
    await loadDiscoverLife(conn, dir, { expectedMd5: FIXTURE_MD5, skipFiling: true });
  });

  test("applies each rule and moves nothing", async () => {
    const before = await rows(conn, "SELECT count(*) FROM animal_filing");
    expect(await placement()).toEqual([
      // A suffix is dropped; the tree has no such node.
      ["Andrena prunorum", "placed", "Callandrena", "Andrena (Callandrena)", false],
      // Uncertain counts as no subgenus.
      // The genus Discover Life writes as Anthidium_sensu_lato is the tree's Anthidium.
      ["Anthidium palliventre", "placed", "Anthidium", "Anthidium (Anthidium)", false],
      ["Anthophora ornata", "no_subgenus", null, null, false],
      // Accepted in Discover Life, and the tree already has the node Bombus (Pyrobombus).
      ["Bombus bifarius", "placed", "Pyrobombus", "Bombus (Pyrobombus)", true],
      // The name is in Discover Life only under another genus.
      // A subgenus written 'Coelioxys sl' loses the sl.
      ["Coelioxys alternatus", "placed", "Coelioxys", "Coelioxys (Coelioxys)", false],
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
      ["Anthidium palliventre", false, "absent", null],
      ["Bombus bifarius", true, "accepted", 1n],
      ["Coelioxys alternatus", false, "absent", null],
      ["Hylaeus mesillae", false, "accepted", 2n],
      ["Lasioglossum tenax", false, "absent", null],
      ["Osmia lignaria", false, "absent", null],
    ]);
  });

  test("says which kind of row was read", async () => {
    expect(await rows(conn, "SELECT species_name, matched_by FROM animal_discoverlife_subgenus WHERE species_name IN ('Osmia lignaria', 'Lasioglossum tenax', 'Hylaeus nowhere') ORDER BY 1")).toEqual([
      ["Hylaeus nowhere", null],
      ["Lasioglossum tenax", "synonym"],
      ["Osmia lignaria", "accepted"],
    ]);
  });

  test("a species already filed under a subgenus node is read under that node's genus", async () => {
    await conn.run(
      `INSERT INTO animal_filing (animal_id, parent_id)
       SELECT s.entity_id, g.entity_id FROM animal s, animal g WHERE s.scientific_name = 'Bombus bifarius' AND g.scientific_name = 'Bombus (Pyrobombus)'`,
    );
    expect(await rows(conn, "SELECT genus_name, outcome, target_name FROM animal_discoverlife_subgenus WHERE species_name = 'Bombus bifarius'")).toEqual([
      ["Bombus", "placed", "Bombus (Pyrobombus)"],
    ]);
  });

  test("two accepted Ecdysis names at one subgenus spelling are accepted but give no id", async () => {
    await conn.run(
      `INSERT INTO ecdysis_taxon (tid, rank, name, status, accepted_tid, fetched_on) VALUES
         (2, 'subgenus', 'Hylaeus (Paraprosopis)', 'accepted', 2, DATE '2026-12-01'),
         (3, 'subgenus', 'Hylaeus (Paraprosopis)', 'accepted', 3, DATE '2026-12-01')`,
    );
    expect(await rows(conn, "SELECT target_ecdysis_standing, target_ecdysis_tid FROM animal_discoverlife_subgenus WHERE species_name = 'Hylaeus mesillae'")).toEqual([
      ["accepted", null],
    ]);
  });

  test("reads Ecdysis's subgenus through the accepted name when the species holds a synonym's id", async () => {
    await conn.run(
      `INSERT INTO ecdysis_taxon (tid, rank, name, status, accepted_tid, parent_tid, fetched_on) VALUES
         (30, 'subgenus', 'Bombus (Pyrobombus)', 'accepted', 30, NULL, DATE '2026-12-01'),
         (31, 'species', 'Bombus bifarius', 'accepted', 31, 30, DATE '2026-12-01'),
         (32, 'species', 'Bombus bifarius old', 'synonym', 31, NULL, DATE '2026-12-01')`,
    );
    await conn.run("UPDATE animal SET ecdysis_tid = 32 WHERE scientific_name = 'Bombus bifarius'");
    expect(await rows(conn, "SELECT ecdysis_subgenus FROM animal_discoverlife_subgenus WHERE species_name = 'Bombus bifarius'")).toEqual([
      ["Bombus (Pyrobombus)"],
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
    const { report } = await loadDiscoverLife(conn, dir, { expectedMd5: FIXTURE_MD5, skipFiling: true });
    expect(report.placed).toBe(7);
    expect(report.nodes).toEqual({ existing: 1, toCreateAcceptedInEcdysis: 1, toCreateNotAcceptedInEcdysis: 5 });
    expect(report.unusedNodes).toEqual(["Osmia (Diceratosmia)"]);
    expect(report.notPlaced).toEqual({ absent: 1, other_genus: 1, ambiguous: 1, no_subgenus: 2 });
    expect(report.ecdysisDiffers).toEqual({
      count: 1,
      examples: ["Osmia lignaria: Ecdysis Osmia (Diceratosmia), Discover Life Osmia (Osmia)"],
    });
    expect(report.notOffered).toBe(2);
  });
});

describe("loading with the filing on", () => {
  test("files the species, makes the nodes, leaves nothing stale and says so", async () => {
    const result = await loadDiscoverLife(conn, dir, { expectedMd5: FIXTURE_MD5 });
    expect(result.filing.subgenera).toMatchObject({ loaded: true, placed: 7, moved: 7 });
    expect(result.filing.subgenera.created).toHaveLength(6);
    expect(await rows(conn, "SELECT count(*) FROM animal_filing WHERE source = 'discoverlife'")).toEqual([[7n]]);
    expect(await rows(conn, "SELECT p.scientific_name FROM animal_tree a JOIN animal p ON p.entity_id = a.filed_under_id WHERE a.scientific_name = 'Bombus bifarius'")).toEqual([["Bombus (Pyrobombus)"]]);
    expect(result.filingStale).toBe(0);
    expect(result.ecdysisStale).toBe(0);
    const text = describeDiscoverLife(result);
    expect(text).toContain("Discover Life files 7 species under a subgenus, 7 moved this run");
    expect(text).toContain("6 subgenus nodes created");
    expect(text).toContain("subgenus nodes are left out of the Identify specimens picker");
    expect(text).toContain("no filing moves pending");
  });
});

describe("an empty checklist", () => {
  test("is not loaded, never absent, and the report says so", async () => {
    expect(await rows(conn, "SELECT DISTINCT outcome FROM animal_discoverlife_subgenus")).toEqual([["not_loaded"]]);
    const result = { rows: 0, accepted: 0, release: "v57.0", fetchedOn: "2026-12-08", report: await discoverLifeReport(conn), filing: NO_FILING, filingStale: 0, ecdysisStale: 0 };
    expect(result.report.loaded).toBe(false);
    expect(describeDiscoverLife(result)).toMatch(/not loaded/);
  });
});

describe("fetching", () => {
  test("is skipped when the file on disk already has the pinned md5, and the manifest stays as it was", async () => {
    const before = await readFile(join(dir, "manifest.json"), "utf8");
    const never = (async () => {
      throw new Error("asked Zenodo");
    }) as unknown as typeof fetch;
    const result = await fetchDiscoverLife({ dir, fetch: never, expectedMd5: FIXTURE_MD5, now: new Date("2027-01-01") });
    expect(result.skipped).toBe(true);
    expect(await readFile(join(dir, "manifest.json"), "utf8")).toBe(before);
  });
});

describe("the job's deadline", () => {
  test("a download that stalls is stopped at the deadline, and the table is not touched", async () => {
    const stalled = ((_url: string, init?: { signal?: AbortSignal }) =>
      new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as unknown as typeof fetch;
    const empty = await mkdtemp(join(tmpdir(), "beeline-discoverlife-"));
    await expect(
      refreshDiscoverLife(conn, { dir: empty, deadlineMs: 20, fetchChecklist: (o) => fetchDiscoverLife({ ...o, fetch: stalled }) }),
    ).rejects.toThrow();
    expect(await rows(conn, "SELECT count(*) FROM discoverlife_name")).toEqual([[0n]]);
  });
});

describe("fetching with a damaged cache", () => {
  test("a manifest that does not parse is a cache miss: the file is fetched again and the manifest repaired", async () => {
    await writeFile(join(dir, "manifest.json"), "{ not json");
    const body = await readFile(FIXTURE);
    const result = await fetchDiscoverLife({ dir, fetch: (async () => new Response(body as BodyInit)) as unknown as typeof fetch, expectedMd5: FIXTURE_MD5 });
    expect(result.skipped).toBe(false);
    expect(JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")).md5).toBe(FIXTURE_MD5);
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
         -- the view's comment is not compared: migration 0144 changed it when the filing began to read the view
         UNION ALL SELECT 'view', view_name, NULL, NULL, NULL FROM duckdb_views() WHERE view_name = 'animal_discoverlife_subgenus'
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
    // 0143 states the view with the comment it had then. Migration 0144 changed the comment (the filing now reads the
    // view), so this one line of drift is the proof that 0143 still carries the earlier text, and nothing else differs.
    expect(await schemaDrift(c)).toEqual(["comment differs: animal_discoverlife_subgenus"]);
  });
});
