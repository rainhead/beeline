import { beforeEach, describe, expect, test } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKysely } from "../src/db.js";
import { identificationBatches } from "../src/app/your-bees.js";
import { identificationsOf } from "../src/app/dwc-archive.js";
import { loadEcdysis } from "../src/load-ecdysis.js";
import { createMemoryDb, insertCleanSample, rows } from "./helpers.js";

/**
 * The name Ecdysis shows on a specimen's record is the name Beeline holds
 * (beeline-uhx1, Peter 2026-12-01): each load compares the record with the
 * newest event Ecdysis gave the specimen and records a new one where it
 * differs, whatever the identification history says.
 */

const ALIASES = new URL("./fixtures/ecdysis/determiner-aliases.csv", import.meta.url).pathname;

type Instance = Awaited<ReturnType<typeof createMemoryDb>>["instance"];
let instance: Instance;
let conn: DuckDBConnection;
let a: number;
let b: number;
let ada: number;

beforeEach(async () => {
  ({ instance, conn } = await createMemoryDb());
  await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('family', 'Megachilidae'), ('family', 'Andrenidae'), ('family', 'Apidae')`);
  await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'genus', 'Osmia', entity_id FROM animal WHERE scientific_name = 'Megachilidae'`);
  await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'genus', 'Andrena', entity_id FROM animal WHERE scientific_name = 'Andrenidae'`);
  await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'genus', 'Panurginus', entity_id FROM animal WHERE scientific_name = 'Andrenidae'`);
  await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'genus', 'Bombus', entity_id FROM animal WHERE scientific_name = 'Apidae'`);
  for (const [genus, species] of [["Osmia", "Osmia tristella"], ["Osmia", "Osmia lignaria"], ["Andrena", "Andrena sladeni"], ["Bombus", "Bombus vosnesenskii"]]) {
    await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'species', '${species}', entity_id FROM animal WHERE scientific_name = '${genus}'`);
  }
  ada = Number(((await rows(conn, `INSERT INTO person (display_name) VALUES ('Ada Collector') RETURNING entity_id`)) as [[number]])[0][0]);
  const sample = await insertCleanSample(conn, { specimen_count: "2", collector_id: String(ada) });
  const specimen = async (n: number, fieldNumber: string) =>
    Number(((await rows(conn, `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, ${n}, '${fieldNumber}') RETURNING entity_id`)) as [[number]])[0][0]);
  a = await specimen(1, "2303966");
  b = await specimen(2, "2303967");
});

/** One occurrence of the fixture's: [catalog number, recordID, name, identifiedBy, dateIdentified, qualifier, sex, caste]. */
type Occ = [string, string, string, string, string, string?, string?, string?];
const header = "id,catalogNumber,recordID,scientificName,identifiedBy,dateIdentified,identificationQualifier,sex,reproductiveCondition,identificationRemarks,family,modified\n";
const occurrenceLine = (o: Occ, n: number, modified: string) =>
  `${n},${o[0]},${o[1]},${o[2]},${o[3]},${o[4]},${o[5] ?? ""},${o[6] ?? ""},${o[7] ?? ""},,,${modified}`;

/** A flat export: the records alone. */
async function flat(occurrences: Occ[], modified = "2026-11-20 10:00:00"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ecdysis-record-flat-"));
  const path = join(dir, "export.csv");
  await writeFile(path, header + occurrences.map((o, i) => occurrenceLine(o, 100 + i, modified)).join("\n") + "\n");
  return path;
}

/** An archive: the records, and each occurrence's history as [recordID, name, identifiedBy, dateIdentified, enteredAt]. */
async function archive(occurrences: Occ[], history: Record<string, Array<[string, string, string, string, string]>>, modified = "2026-11-20 10:00:00"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ecdysis-record-archive-"));
  await writeFile(join(dir, "occurrences.csv"), header + occurrences.map((o, i) => occurrenceLine(o, 100 + i, modified)).join("\n") + "\n");
  const lines = occurrences.flatMap((o, i) =>
    (history[o[1]] ?? []).map(([id, name, by, date, entered]) => `${100 + i},${by},${date},,${name},0,,${id},${entered}`),
  );
  await writeFile(join(dir, "identifications.csv"), "coreid,identifiedBy,dateIdentified,identificationQualifier,scientificName,identificationIsCurrent,identificationRemarks,recordID,modified\n" + lines.join("\n") + "\n");
  return dir;
}

const load = (path: string, now?: string) =>
  loadEcdysis(conn, { path, catalogPrefix: "WSDA_", determinerAliases: ALIASES, ...(now === undefined ? {} : { now: new Date(now) }) });
const names = async (specimenId: number) =>
  (await rows(conn, `SELECT an.scientific_name, d.verbatim_identification FROM determination d JOIN animal an ON an.entity_id = d.animal_id WHERE d.specimen_id = ${specimenId} AND d.channel = 'ecdysis_import' ORDER BY d.recorded_at, d.entity_id`)) as string[][];
const shown = async (specimenId: number) =>
  (await rows(conn, `SELECT an.scientific_name FROM determination_of_record r JOIN animal an ON an.entity_id = r.animal_id WHERE r.specimen_id = ${specimenId}`))[0]?.[0];

const A = "WSDA_2303966";
const B = "WSDA_2303967";

describe("the record's name against the history", () => {
  test("a record finer than its history is the name Beeline holds, and a reload records nothing", async () => {
    // Record Osmia tristella; the history, flagged current, says Osmia.
    const dir = await archive([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]], { "occ-a": [["h1", "Osmia", "Ellen Expert", "2026", "2026-05-01 10:00:00"]] });
    const first = await load(dir, "2026-12-02T10:00:00Z");
    expect(first).toMatchObject({ loaded: 2, fromRecord: 1 });
    expect(await names(a)).toEqual([["Osmia", "Osmia"], ["Osmia tristella", "Osmia tristella"]]);
    expect(await shown(a)).toBe("Osmia tristella");
    expect(await rows(conn, `SELECT source FROM ecdysis_identification WHERE occurrence_id = 'occ-a' ORDER BY source`)).toEqual([["history"], ["occurrence"]]);
    expect(await load(dir, "2026-12-03T10:00:00Z")).toMatchObject({ loaded: 0, fromRecord: 0, alreadyLoaded: 2 });
    expect(await names(a)).toHaveLength(2);
  });

  test("a record that names another taxon beside its history is the name Beeline holds", async () => {
    const dir = await archive([[A, "occ-a", "Bombus vosnesenskii", "Ellen Expert", "2026"]], { "occ-a": [["h1", "Andrena sladeni", "Ellen Expert", "2026", "2026-05-01 10:00:00"]] });
    await load(dir);
    expect(await shown(a)).toBe("Bombus vosnesenskii");
    expect(await names(a)).toEqual([["Andrena sladeni", "Andrena sladeni"], ["Bombus vosnesenskii", "Bombus vosnesenskii"]]);
  });

  test("a record named where the history says undetermined is recorded", async () => {
    const dir = await archive([[A, "occ-a", "Andrena", "Ellen Expert", "2026-08-11"]], { "occ-a": [["h1", "undetermined", "Ellen Expert", "2026-08-11", "2026-08-11 10:00:00"]] });
    const result = await load(dir);
    expect(result).toMatchObject({ loaded: 1, fromRecord: 1, placeholders: 1 });
    expect(await shown(a)).toBe("Andrena");
  });

  test("an empty or undetermined record says nothing: the name stays, and the emptying is counted", async () => {
    await load(await flat([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"], [B, "occ-b", "Andrena sladeni", "Ellen Expert", "2026"]]));
    const emptied = await load(await flat([[A, "occ-a", "", "Ellen Expert", "2026"], [B, "occ-b", "undetermined", "Ellen Expert", "2026"]], "2026-11-21 10:00:00"));
    expect(emptied).toMatchObject({ loaded: 0, fromRecord: 0, emptied: 2 });
    expect(await shown(a)).toBe("Osmia tristella");
    expect(await shown(b)).toBe("Andrena sladeni");
  });

  test("a record that goes from A to B and back to A is three events", async () => {
    // A flat export of the record alone: the third load restates the first
    // event's name, which adoption of an unclaimed event used to swallow.
    await load(await flat([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]], "2026-11-20 10:00:00"));
    await load(await flat([[A, "occ-a", "Andrena sladeni", "Ellen Expert", "2026"]], "2026-11-21 10:00:00"));
    const third = await load(await flat([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]], "2026-11-22 10:00:00"));
    expect(third).toMatchObject({ loaded: 1, fromRecord: 1 });
    expect((await names(a)).map((n) => n[0])).toEqual(["Osmia tristella", "Andrena sladeni", "Osmia tristella"]);
    expect(await shown(a)).toBe("Osmia tristella");
    expect(await rows(conn, `SELECT count(DISTINCT record_id) FROM ecdysis_identification WHERE occurrence_id = 'occ-a'`)).toEqual([[3n]]);
    expect(await load(await flat([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]], "2026-11-22 10:00:00"))).toMatchObject({ loaded: 0 });
  });

  test("a later identification in the history that the record states keys the event and carries its entry time", async () => {
    await load(await archive([[A, "occ-a", "Osmia", "Ellen Expert", "2026"]], { "occ-a": [["h1", "Osmia", "Ellen Expert", "2026", "2026-05-01 10:00:00"]] }), "2026-11-25T10:00:00Z");
    // Ecdysis then gets a finer identification entered on 28 November, and the record follows.
    const later = await archive(
      [[A, "occ-a", "Osmia tristella", "Bea Bee", "2026-11-28"]],
      { "occ-a": [["h1", "Osmia", "Ellen Expert", "2026", "2026-05-01 10:00:00"], ["h2", "Osmia tristella", "Bea Bee", "2026-11-28", "2026-11-28 09:30:00"]] },
      "2026-11-28 09:30:00",
    );
    const result = await load(later, "2026-12-02T10:00:00Z");
    expect(result).toMatchObject({ loaded: 1, fromRecord: 1 });
    expect(await rows(conn, `SELECT record_id, source, CAST(entered_at AS VARCHAR) FROM ecdysis_identification WHERE record_id = 'h2'`)).toEqual([["h2", "occurrence", "2026-11-28 09:30:00"]]);
    expect(await shown(a)).toBe("Osmia tristella");
    // Recorded at load time, not at the moment Ecdysis entered it.
    expect(await rows(conn, `SELECT strftime(d.recorded_at, '%Y-%m-%d') FROM determination d JOIN ecdysis_identification e ON e.determination_id = d.entity_id WHERE e.record_id = 'h2'`)).toEqual([["2026-12-02"]]);
    expect(await load(later, "2026-12-03T10:00:00Z")).toMatchObject({ loaded: 0 });
  });

  test("a history row that states something else than the record is past, and the record is recorded after it", async () => {
    // Ecdysis entered Osmia lignaria afterwards but the record still says Osmia tristella.
    const dir = await archive(
      [[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]],
      { "occ-a": [["h1", "Osmia lignaria", "Bea Bee", "2026-11-01", "2026-11-01 09:00:00"]] },
    );
    await load(dir, "2026-12-02T10:00:00Z");
    expect((await names(a)).map((n) => n[0])).toEqual(["Osmia lignaria", "Osmia tristella"]);
    expect(await shown(a)).toBe("Osmia tristella");
  });

  test("a record family and order name bycatch under the occurrence's own family when the tree lacks the name", async () => {
    await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('family', 'Vespidae')`);
    const dir = await mkdtemp(join(tmpdir(), "ecdysis-record-bycatch-"));
    await writeFile(
      join(dir, "export.csv"),
      "id,catalogNumber,recordID,scientificName,identifiedBy,dateIdentified,identificationQualifier,identificationRemarks,family,modified\n" +
        `100,${A},occ-a,Eumeninae,Ellen Expert,2026,,,Vespidae,2026-11-20 10:00:00\n`,
    );
    const result = await load(join(dir, "export.csv"));
    expect(result).toMatchObject({ loaded: 1, fromRecord: 1, filedUnder: [{ name: "Eumeninae", under: "Vespidae", rows: 1 }] });
    expect(await names(a)).toEqual([["Vespidae", "Eumeninae"]]);
  });
});

describe("Nomenclatural Adjustment", () => {
  const panurginus = (): Occ => [A, "occ-a", "Panurginus", "Nomenclatural Adjustment", "2026-01-05"];

  test("names no determiner, is marked, and stays in expert_identification", async () => {
    await load(await archive([[A, "occ-a", "Andrena", "Ellen Expert", "2026"]], { "occ-a": [["h1", "Andrena", "Ellen Expert", "2026", "2026-05-01 10:00:00"]] }));
    await load(await flat([panurginus()], "2026-11-21 10:00:00"));
    expect(await rows(conn, `SELECT d.determiner_id, d.determiner_name, d.is_expert FROM determination d WHERE d.specimen_id = ${a} ORDER BY d.recorded_at, d.entity_id`)).toEqual([
      [null, "Ellen Expert", true],
      [null, null, true],
    ]);
    expect(await rows(conn, `SELECT e.nomenclatural_adjustment FROM ecdysis_identification e JOIN determination d ON d.entity_id = e.determination_id WHERE d.specimen_id = ${a} ORDER BY d.recorded_at, d.entity_id`)).toEqual([[false], [true]]);
    expect(await rows(conn, `SELECT an.scientific_name, ei.is_nomenclatural_adjustment FROM expert_identification ei JOIN animal an ON an.entity_id = ei.animal_id WHERE ei.specimen_id = ${a} ORDER BY ei.stretch`)).toEqual([
      ["Andrena", false],
      ["Panurginus", true],
    ]);
  });

  test("is not an identification in Your bees, and leaves identifiedBy empty in the archives' identification rows", async () => {
    await load(await archive([[A, "occ-a", "Andrena", "Ellen Expert", "2026"]], { "occ-a": [["h1", "Andrena", "Ellen Expert", "2026", "2026-05-01 10:00:00"]] }), "2026-11-21T10:00:00Z");
    await load(await flat([panurginus()], "2026-11-22 10:00:00"), "2026-12-02T10:00:00Z");
    const db = createKysely(instance);
    const { batches, undated } = await identificationBatches(db, ada);
    // Ellen Expert's Andrena is news to Ada; the renaming is not.
    expect(batches.flatMap((x) => x.names.map((n) => n.scientific_name))).toEqual(["Andrena"]);
    expect(undated).toBe(0);
    const archiveRows = await identificationsOf(db, [a]);
    expect(archiveRows.map((r) => [r.scientific_name, r.determiner])).toEqual([["Andrena", "Ellen Expert"], ["Panurginus", null]]);
  });

  test("a blank or unknown determiner is not marked", async () => {
    await load(await flat([[A, "occ-a", "Andrena sladeni", "unknown", "s.d."], [B, "occ-b", "Osmia", "", "s.d."]]));
    expect(await rows(conn, `SELECT coalesce(nomenclatural_adjustment, false) FROM ecdysis_identification`)).toEqual([[false], [false]]);
  });
});

describe("the migration's backfill", () => {
  test("fills source from the key and marks the adjustments recorded before the column existed", async () => {
    const { readFileSync } = await import("node:fs");
    // A store as it was before the migration: the columns removed, rows keyed as the old loader keyed them.
    await load(await flat([[A, "occ-a", "Panurginus", "Nomenclatural Adjustment", "2026"]]));
    await conn.run(`UPDATE determination SET determiner_name = 'Nomenclatural Adjustment'`);
    await conn.run(`INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification, recorded_at)
                    SELECT ${b}, entity_id, true, 'ecdysis_import', 'Andrena', TIMESTAMPTZ '2026-06-01 00:00:00Z' FROM animal WHERE scientific_name = 'Andrena'`);
    await conn.run(`INSERT INTO ecdysis_identification (record_id, determination_id, occurrence_id) SELECT 'id-history', max(entity_id), 'occ-b' FROM determination`);
    await conn.run(`UPDATE ecdysis_identification SET source = NULL, nomenclatural_adjustment = false, occurrence_modified = NULL`);
    const sql = readFileSync(new URL("../migrations/0130-ecdysis-record-name-and-its-source.sql", import.meta.url), "utf8");
    // The migration adds the columns, which the fresh schema already has; run the rest.
    const updates = sql.split("\n").join("\n").match(/UPDATE ecdysis_identification[\s\S]*?;/g)!;
    expect(updates).toHaveLength(2);
    for (const u of updates) await conn.run(u);
    expect(await rows(conn, `SELECT record_id LIKE 'occ:%', source, nomenclatural_adjustment FROM ecdysis_identification ORDER BY 1`)).toEqual([
      [false, "history", false],
      [true, "occurrence", true],
    ]);
  });
});
