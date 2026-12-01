import { beforeEach, describe, expect, test, vi } from "vitest";
import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { createMemoryDb, insertCleanSample, rows } from "./helpers.js";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEcdysis, parseArgs } from "../src/load-ecdysis.js";
import { loadEcdysisTaxonomy } from "../src/load-ecdysis-taxonomy.js";

/**
 * Determinations from Ecdysis (beeline-9ut). The fixture is the shape of a
 * Symbiota Darwin Core archive as Washington's collection exports it —
 * catalog numbers under WSDA_, an identification history with one current
 * row per occurrence, "s.d." and bare years for dates, a placeholder
 * 'undetermined' row, a qualifier written as 'cf. <epithet>' — with fictional
 * people. The flat files are the occurrence-only export staff download today.
 */

const FIXTURES = new URL("./fixtures/ecdysis/", import.meta.url).pathname;
const ALIASES = `${FIXTURES}determiner-aliases.csv`;

let conn: DuckDBConnection;
let instance: DuckDBInstance;
let a: number;
let b: number;
let c: number;
let d: number;

beforeEach(async () => {
  ({ conn, instance } = await createMemoryDb());
  await conn.run(`INSERT INTO person (display_name) VALUES ('Ada Collector'), ('Sam Staff')`);
  await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('genus', 'Bombus'), ('genus', 'Andrena'), ('genus', 'Lasioglossum'), ('genus', 'Ceratina')`);
  for (const [genus, species] of [["Bombus", "Bombus vosnesenskii"], ["Andrena", "Andrena sladeni"], ["Lasioglossum", "Lasioglossum cooleyi"], ["Ceratina", "Ceratina acantha"]]) {
    await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'species', '${species}', entity_id FROM animal WHERE scientific_name = '${genus}'`);
  }
  const sample = await insertCleanSample(conn, { specimen_count: "4" });
  const specimen = async (n: number, fieldNumber: string) => {
    const [[id]] = (await rows(
      conn,
      `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, ${n}, '${fieldNumber}') RETURNING entity_id`,
    )) as [[number]];
    return Number(id);
  };
  a = await specimen(1, "2303966");
  b = await specimen(2, "2303967");
  c = await specimen(3, "2303968");
  d = await specimen(4, "2303969");
});

const one = async (sql: string) => (await rows(conn, sql))[0];
const record = (specimenId: number) =>
  one(`SELECT an.scientific_name, r.qualifier, coalesce(p.display_name, r.determiner_name), CAST(r.determined_on AS VARCHAR), r.determined_on_precision, r.notes, r.channel
       FROM determination_of_record r JOIN animal an ON an.entity_id = r.animal_id LEFT JOIN person p ON p.entity_id = r.determiner_id
       WHERE r.specimen_id = ${specimenId}`);

describe("sex and reproductive condition", () => {
  test("the occurrence's sex and caste land on its current identification, in the model's words", async () => {
    // Symbiota keeps the caste in dwc:reproductiveCondition, in mixed case
    // (worker, Gyne, drone on the BC Bee Atlas's dataset); it is the current
    // identification's, and a superseded one states neither (beeline-ni5m.5).
    const dir = await mkdtemp(join(tmpdir(), "ecdysis-castes-"));
    await writeFile(
      join(dir, "occurrences.csv"),
      "id,catalogNumber,recordID,scientificName,identificationQualifier,identifiedBy,dateIdentified,identificationRemarks,modified,sex,reproductiveCondition\n" +
        "100,WSDA_2303966,occ-a,Bombus vosnesenskii,,Ellen Expert,2025,,2025-09-23 14:13:48,Female,Gyne\n" +
        "101,WSDA_2303967,occ-b,Andrena sladeni,,Ellen Expert,2025,,2025-09-23 14:13:48,Male,\n" +
        "102,WSDA_2303968,occ-c,Lasioglossum cooleyi,,Ellen Expert,2025,,2025-09-23 14:13:48,,worker\n" +
        "103,WSDA_2303969,occ-d,Ceratina acantha,,Ellen Expert,2025,,2025-09-23 14:13:48,Unknown,\n",
    );
    await writeFile(
      join(dir, "identifications.csv"),
      "coreid,identifiedBy,dateIdentified,identificationQualifier,scientificName,identificationIsCurrent,identificationRemarks,recordID,modified\n" +
        "100,Ellen Expert,2025,,Bombus vosnesenskii,1,,id-a,2025-09-23 14:13:48\n" +
        "100,Ellen Expert,2024,,Bombus,0,,id-a-old,2024-09-23 14:13:48\n" +
        "101,Ellen Expert,2025,,Andrena sladeni,1,,id-b,2025-09-23 14:13:48\n" +
        "102,Ellen Expert,2025,,Lasioglossum cooleyi,1,,id-c,2025-09-23 14:13:48\n" +
        "103,Ellen Expert,2025,,Ceratina acantha,1,,id-d,2025-09-23 14:13:48\n",
    );
    await loadEcdysis(conn, { path: dir, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    const landed = () =>
      rows(conn, `SELECT d.specimen_id, an.scientific_name, d.sex, d.caste FROM determination d JOIN animal an ON an.entity_id = d.animal_id
                  WHERE d.channel = 'ecdysis_import' ORDER BY d.specimen_id, d.recorded_at`);
    expect(await landed()).toEqual([
      [a, "Bombus", null, null], // the superseded identification states neither
      [a, "Bombus vosnesenskii", "female", "gyne"],
      [b, "Andrena sladeni", "male", null],
      [c, "Lasioglossum cooleyi", "female", "worker"], // the caste decides the sex
      [d, "Ceratina acantha", null, null], // 'Unknown' is nothing the model can say
    ]);
  });

  test("an identification already recorded is filled from a later export, and a value it states is kept", async () => {
    // Every identification on the sandbox was recorded before the loader
    // read sex, so the first export after it is the first chance to fill
    // them; a re-load records no new event for an identification it holds
    // (CodeRabbit on this branch). A later export changing a stated value
    // does not move it: a determination is an append-only event.
    const write = async (sexes: { a: [string, string]; b: [string, string] }) => {
      const dir = await mkdtemp(join(tmpdir(), "ecdysis-fill-"));
      await writeFile(
        join(dir, "occurrences.csv"),
        "id,catalogNumber,recordID,scientificName,identificationQualifier,identifiedBy,dateIdentified,identificationRemarks,modified,sex,reproductiveCondition\n" +
          `100,WSDA_2303966,occ-a,Bombus vosnesenskii,,Ellen Expert,2025,,2025-09-23 14:13:48,${sexes.a.join(",")}\n` +
          `101,WSDA_2303967,occ-b,Andrena sladeni,,Ellen Expert,2025,,2025-09-23 14:13:48,${sexes.b.join(",")}\n`,
      );
      await writeFile(
        join(dir, "identifications.csv"),
        "coreid,identifiedBy,dateIdentified,identificationQualifier,scientificName,identificationIsCurrent,identificationRemarks,recordID,modified\n" +
          "100,Ellen Expert,2025,,Bombus vosnesenskii,1,,id-a,2025-09-23 14:13:48\n" +
          "101,Ellen Expert,2025,,Andrena sladeni,1,,id-b,2025-09-23 14:13:48\n",
      );
      return dir;
    };
    const sexes = () => rows(conn, `SELECT specimen_id, sex, caste FROM determination WHERE channel = 'ecdysis_import' ORDER BY specimen_id`);
    await loadEcdysis(conn, { path: await write({ a: ["", ""], b: ["Male", ""] }), catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(await sexes()).toEqual([[a, null, null], [b, "male", null]]);
    // A stated sex is kept against a later Female; a caste that would
    // contradict it (a male worker) is not taken either.
    await loadEcdysis(conn, { path: await write({ a: ["Female", "worker"], b: ["Female", "worker"] }), catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(await sexes()).toEqual([[a, "female", "worker"], [b, "male", null]]);
    // A caste that agrees with the stated sex fills in beside it.
    await loadEcdysis(conn, { path: await write({ a: ["Female", "worker"], b: ["Male", "drone"] }), catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(await sexes()).toEqual([[a, "female", "worker"], [b, "male", "drone"]]);
    expect(await rows(conn, `SELECT count(*) FROM determination WHERE channel = 'ecdysis_import'`)).toEqual([[2n]]);
  });
});

describe("an unpacked Darwin Core archive", () => {
  test("records the museum's catalog number of every specimen it matches, as Ecdysis writes it", async () => {
    // A catalog number is the museum's, so Beeline keeps Ecdysis's word for
    // it rather than deriving it from the field number (gh-98).
    const first = await loadEcdysis(conn, { path: `${FIXTURES}archive`, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(first.catalogNumbers).toBe(4);
    expect(await rows(conn, `SELECT specimen_id, catalog_number, occurrence_id FROM specimen_catalog_number ORDER BY specimen_id`)).toEqual([
      [a, "WSDA_2303966", "occ-a"],
      [b, "WSDA_2303967", "occ-b"],
      [c, "WSDA_2303968", expect.any(String)],
      [d, "WSDA_2303969", expect.any(String)],
    ]);
    // Loading again changes nothing, and says so.
    const again = await loadEcdysis(conn, { path: `${FIXTURES}archive`, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(again.catalogNumbers).toBe(0);
    expect(await one(`SELECT count(*) FROM specimen_catalog_number`)).toEqual([4n]);
  });

  test("follows a catalog number the museum changes, by the occurrence it was read from", async () => {
    await loadEcdysis(conn, { path: `${FIXTURES}archive`, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    const dir = await mkdtemp(join(tmpdir(), "beeline-ecdysis-"));
    const flat = join(dir, "export.csv");
    await writeFile(
      flat,
      "id,catalogNumber,recordID,scientificName,identifiedBy,dateIdentified,identificationQualifier,identificationRemarks,modified\n" +
        "100,WSDA_7000001,occ-a,Andrena sladeni,Sam A. Staff,2025,,,2026-10-01 10:00:00\n",
    );
    const result = await loadEcdysis(conn, { path: flat, catalogPrefix: "WSDA_", determinerAliases: ALIASES, force: true });
    expect(result.catalogNumbers).toBe(1);
    expect(await one(`SELECT catalog_number FROM specimen_catalog_number WHERE specimen_id = ${a}`)).toEqual(["WSDA_7000001"]);

    // One that comes back with no number keeps the one recorded.
    await writeFile(
      flat,
      "id,catalogNumber,recordID,scientificName,identifiedBy,dateIdentified,identificationQualifier,identificationRemarks,modified\n" +
        "100,,occ-a,Andrena sladeni,Sam A. Staff,2025,,,2026-10-02 10:00:00\n",
    );
    const blank = await loadEcdysis(conn, { path: flat, catalogPrefix: "WSDA_", determinerAliases: ALIASES, force: true });
    expect(blank.catalogNumbers).toBe(0);
    expect(await one(`SELECT catalog_number FROM specimen_catalog_number WHERE specimen_id = ${a}`)).toEqual(["WSDA_7000001"]);

    // And a revised identification under the new number, which spells no
    // field number, is still A's, by the occurrence its number was read from.
    await writeFile(
      flat,
      "id,catalogNumber,recordID,scientificName,identifiedBy,dateIdentified,identificationQualifier,identificationRemarks,modified\n" +
        "100,WSDA_7000001,occ-a,Ceratina acantha,Sam A. Staff,2026,,,2026-10-03 10:00:00\n",
    );
    await loadEcdysis(conn, { path: flat, catalogPrefix: "WSDA_", determinerAliases: ALIASES, force: true });
    expect((await record(a))?.[0]).toBe("Ceratina acantha");
  });

  test("gives neither of two specimens sharing a field number the museum's number", async () => {
    // A duplicate field number (beeline-1kb.14): at most one of them is the
    // museum's specimen, and nothing here says which.
    // The occurrences carry no name, so only their catalog numbers are read.
    const sample = await insertCleanSample(conn, { sample_number: "'2'" });
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, 1, '2303966')`);
    const dir = await mkdtemp(join(tmpdir(), "beeline-ecdysis-"));
    const flat = join(dir, "export.csv");
    await writeFile(
      flat,
      "id,catalogNumber,recordID,scientificName,identifiedBy,dateIdentified,identificationQualifier,identificationRemarks,modified\n" +
        "100,WSDA_2303966,occ-a,,,,,,2026-10-01 10:00:00\n" +
        "101,WSDA_2303967,occ-b,,,,,,2026-10-01 10:00:00\n",
    );
    const result = await loadEcdysis(conn, { path: flat, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(result).toMatchObject({ catalogNumbers: 1, ambiguousCatalogNumbers: 1 });
    expect(await rows(conn, `SELECT specimen_id, catalog_number FROM specimen_catalog_number`)).toEqual([[b, "WSDA_2303967"]]);
  });

  test("a field number on two specimens holds back that occurrence's identifications rather than failing the load (beeline-n1sz)", async () => {
    // A second specimen carrying A's field number (beeline-1kb.14): at most
    // one of the two is the museum's specimen, and nothing here says which.
    const sample = await insertCleanSample(conn, { sample_number: "'2'" });
    const twin = Number(
      ((await rows(
        conn,
        `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, 1, '2303966') RETURNING entity_id`,
      )) as [[number]])[0][0],
    );
    const result = await loadEcdysis(conn, { path: `${FIXTURES}archive`, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    // occ-a's three identifications wait: neither specimen is given them.
    expect(result).toMatchObject({ ambiguousCatalogNumbers: 1, ambiguousIdentifications: 3, loaded: 4 });
    expect(await one(`SELECT count(*) FROM determination WHERE specimen_id IN (${a}, ${twin})`)).toEqual([0n]);
    expect(await record(b)).toEqual(["Lasioglossum cooleyi", "cf.", "Ellen Expert", "2025-04-28", null, "Dialictus", "ecdysis_import"]);
  });

  test("an occurrence whose catalog number is already recorded keeps its specimen when a second one takes the field number", async () => {
    await loadEcdysis(conn, { path: `${FIXTURES}archive`, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    const sample = await insertCleanSample(conn, { sample_number: "'2'" });
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, 1, '2303966')`);
    // The museum's number is A's from the first load, so the occurrence is A's.
    const again = await loadEcdysis(conn, { path: `${FIXTURES}archive`, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(again).toMatchObject({ ambiguousIdentifications: 0, loaded: 0 });
    expect(await record(a)).toEqual(["Andrena sladeni", null, "Sam Staff", "2025-01-01", "year", null, "ecdysis_import"]);
  });

  test("records the history, and the identification Ecdysis calls current is the record", async () => {
    const result = await loadEcdysis(conn, { path: `${FIXTURES}archive`, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(result).toMatchObject({
      input: "archive",
      occurrences: 6,
      matched: 4,
      unmatched: 2,
      unmatchedSample: ["OTHER_2303966", "WSDA_9999999"],
      identifications: 8,
      placeholders: 1,
      alreadyLoaded: 0,
      unresolvedNames: [{ name: "Nomada", rows: 1 }],
      loaded: 6,
    });
    expect(result.determiners).toEqual([
      { name: "Ellen Expert", rows: 3, resolved: false },
      { name: "Sam A. Staff", rows: 3, resolved: true },
    ]);

    // Specimen A: the placeholder is skipped, the genus-level entry is
    // history, and the species-level one Ecdysis flags current is the
    // record — by recorded_at order, since dateIdentified ("2025") says
    // nothing finer than the year, and that is what the precision says.
    expect(await record(a)).toEqual(["Andrena sladeni", null, "Sam Staff", "2025-01-01", "year", null, "ecdysis_import"]);
    expect(await one(`SELECT count(*) FROM determination WHERE specimen_id = ${a}`)).toEqual([2n]);
    expect(
      await rows(conn, `SELECT an.scientific_name FROM determination d JOIN animal an ON an.entity_id = d.animal_id WHERE d.specimen_id = ${a} ORDER BY d.recorded_at`),
    ).toEqual([["Andrena"], ["Andrena sladeni"]]);

    // Specimen B: a real date, a qualifier the store admits, the remarks
    // kept as notes, a determiner the store has no person for.
    expect(await record(b)).toEqual(["Lasioglossum cooleyi", "cf.", "Ellen Expert", "2025-04-28", null, "Dialictus", "ecdysis_import"]);

    // Specimen C: the current identification names a taxon the store does
    // not carry (Nomada) and is reported rather than minted; the older
    // genus-level row loads with nothing said about its date or determiner.
    expect(await record(c)).toEqual(["Bombus", null, null, null, null, null, "ecdysis_import"]);

    // Every loaded determination is keyed to its Symbiota identification.
    expect(await rows(conn, `SELECT record_id, occurrence_id, CAST(entered_at AS VARCHAR) FROM ecdysis_identification ORDER BY record_id`)).toEqual([
      ["id-a2", "occ-a", "2025-09-23 14:13:48"],
      ["id-a3", "occ-a", "2025-03-01 10:00:00"],
      ["id-b1", "occ-b", "2025-05-02 09:00:00"],
      ["id-c2", "occ-c", "2025-01-01 00:00:00"],
      ["id-d1", "occ-d", "2026-02-03 17:32:21"],
      ["id-d2", "occ-d", "2026-02-20 11:00:00"],
    ]);
  });

  test("is idempotent: the same archive again records nothing", async () => {
    await loadEcdysis(conn, { path: `${FIXTURES}archive`, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    const again = await loadEcdysis(conn, { path: `${FIXTURES}archive`, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(again).toMatchObject({ loaded: 0, alreadyLoaded: 6, unresolvedNames: [{ name: "Nomada", rows: 1 }] });
    expect(await one(`SELECT count(*) FROM determination`)).toEqual([6n]);
  });

  test("a wrong prefix matches nothing and says so", async () => {
    const result = await loadEcdysis(conn, { path: `${FIXTURES}archive`, catalogPrefix: "OSAC_", determinerAliases: ALIASES });
    expect(result).toMatchObject({ matched: 0, unmatched: 6, loaded: 0 });
  });
});

describe("a flat occurrence export", () => {
  test("re-stating the archive's current identification records nothing; a revised one supersedes it", async () => {
    await loadEcdysis(conn, { path: `${FIXTURES}archive`, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    const same = await loadEcdysis(conn, { path: `${FIXTURES}flat-same.csv`, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(same).toMatchObject({ input: "flat", occurrences: 2, matched: 2, identifications: 2, alreadyLoaded: 2, loaded: 0 });

    // A revision, loaded later, supersedes: a current identification is
    // recorded when it crosses into Beeline, like any event.
    const revised = await loadEcdysis(conn, { path: `${FIXTURES}flat-revised.csv`, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(revised).toMatchObject({ loaded: 1, alreadyLoaded: 0 });
    expect(await record(a)).toEqual(["Bombus vosnesenskii", null, "Ellen Expert", "2026-01-01", "year", "revised after dissection", "ecdysis_import"]);
    // The earlier events stay: a correction is a newer event, never an edit.
    expect(await one(`SELECT count(*) FROM determination WHERE specimen_id = ${a}`)).toEqual([3n]);
    // And loading the revision again is a no-op, through the derived key.
    const again = await loadEcdysis(conn, { path: `${FIXTURES}flat-revised.csv`, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(again).toMatchObject({ loaded: 0, alreadyLoaded: 1 });
  });

  test("an export older than one already loaded is refused, since it would supersede the revisions", async () => {
    await loadEcdysis(conn, { path: `${FIXTURES}flat-revised.csv`, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    await expect(
      loadEcdysis(conn, { path: `${FIXTURES}flat-same.csv`, catalogPrefix: "WSDA_", determinerAliases: ALIASES }),
    ).rejects.toThrow(/load exports in the order they were taken/);
    expect(await one(`SELECT count(*) FROM determination`)).toEqual([1n]);
    // Forced, it loads as a current identification and so becomes the
    // record — which is exactly the damage the guard exists to refuse.
    const forced = await loadEcdysis(conn, { path: `${FIXTURES}flat-same.csv`, catalogPrefix: "WSDA_", determinerAliases: ALIASES, force: true });
    expect(forced.loaded).toBe(2);
    expect((await record(a))![0]).toBe("Andrena sladeni");
  });

  test("an archive loaded after a flat export records its history and restates nothing", async () => {
    await loadEcdysis(conn, { path: `${FIXTURES}flat-same.csv`, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(await one(`SELECT count(*) FROM determination`)).toEqual([2n]);
    const archive = await loadEcdysis(conn, { path: `${FIXTURES}archive`, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    // The archive's current rows for A and D are the flat load's events,
    // now under their recordIDs; the older rows are new history and land
    // before them in time.
    expect(archive).toMatchObject({ alreadyLoaded: 2, loaded: 4 });
    expect(await one(`SELECT count(*) FROM ecdysis_identification WHERE occurrence_id = 'occ-a'`)).toEqual([3n]);
    expect((await record(a))![0]).toBe("Andrena sladeni");
    // The history row carries the moment Ecdysis entered it; the current
    // one, loaded first by the flat export, the moment it crossed.
    const events = await rows(conn, `SELECT an.scientific_name, CAST(d.recorded_at AS VARCHAR) FROM determination d JOIN animal an ON an.entity_id = d.animal_id WHERE d.specimen_id = ${a} ORDER BY d.recorded_at`);
    expect(events.map((e) => e[0])).toEqual(["Andrena", "Andrena sladeni"]);
    expect(String(events[0]![1])).toMatch(/^2025-03-01/);
  });

  test("a flat export's current row, later superseded in the archive, is adopted as that history rather than skipped or doubled", async () => {
    // The case the first version got wrong on real data: the flat export
    // says Ceratina by Sam; the archive says that was superseded by
    // Ceratina acantha. Skipping the superseded row because it matched the
    // record as it then stood left it for the next load to record.
    await loadEcdysis(conn, { path: `${FIXTURES}flat-d.csv`, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    const archive = await loadEcdysis(conn, { path: `${FIXTURES}archive`, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(await record(d)).toEqual(["Ceratina acantha", null, "Ellen Expert", "2026-01-01", "year", null, "ecdysis_import"]);
    // Two events, not three: the archive's superseded row is the flat
    // load's event, now carrying its recordID as well.
    expect(await one(`SELECT count(*) FROM determination WHERE specimen_id = ${d}`)).toEqual([2n]);
    expect(await rows(conn, `SELECT record_id FROM ecdysis_identification WHERE occurrence_id = 'occ-d' ORDER BY record_id`)).toEqual([["id-d1"], ["id-d2"], [expect.stringMatching(/^occ:occ-d:/)]]);
    expect(await one(`SELECT count(DISTINCT determination_id) FROM ecdysis_identification WHERE occurrence_id = 'occ-d'`)).toEqual([2n]);
    // And the archive again records nothing.
    const again = await loadEcdysis(conn, { path: `${FIXTURES}archive`, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(again.loaded).toBe(0);
    void archive;
  });

  test("the current identification supersedes the legacy import's copy of it, and so gains its date", async () => {
    // What the legacy dump holds for Washington is the old system's copy of
    // Ecdysis's determinations, undated. The Ecdysis event is the same
    // assertion with more said about it, and it becomes the record.
    await conn.run(`INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_name, recorded_at)
                    SELECT ${a}, entity_id, true, 'legacy_import', 'Sam A. Staff', TIMESTAMPTZ '2026-08-20 22:20:40Z' FROM animal WHERE scientific_name = 'Andrena sladeni'`);
    await loadEcdysis(conn, { path: `${FIXTURES}archive`, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(await record(a)).toEqual(["Andrena sladeni", null, "Sam Staff", "2025-01-01", "year", null, "ecdysis_import"]);
  });

  test("a name the tree lacks and Ecdysis accepts is adopted, and its rows load", async () => {
    // Nomada, which the archive's current row for C names, as Ecdysis's
    // thesaurus files it in the fetch of 2026-10-24: a genus under a tribe
    // and a subfamily, which come in with it (beeline-45v.1.1, beeline-stoi).
    const dir = await mkdtemp(join(tmpdir(), "ecdysis-taxonomy-"));
    await writeFile(
      join(dir, "ecdysis-taxa.csv"),
      "tid,name,author,rank_id,parent_tid,status,accepted_tid\n" +
        "86587,Apidae,,140,83534,accepted,86587\n" +
        "113341,Nomadinae,,150,86587,accepted,113341\n" +
        "152575,Nomadini,,160,113341,accepted,152575\n" +
        '192089,Nomada,"Scopoli, 1770",180,152575,accepted,192089\n',
    );
    await writeFile(join(dir, "manifest.json"), '{"fetchedAt": "2026-10-24T05:12:21.489Z"}\n');
    await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('family', 'Apidae')`);
    await loadEcdysisTaxonomy(conn, dir);

    const result = await loadEcdysis(conn, { path: `${FIXTURES}archive`, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(result.adopted).toEqual([{ name: "Nomada", rank: "genus", tid: 192089, ancestors: ["Nomadini", "Nomadinae"] }]);
    expect(result.unresolvedNames).toEqual([]);
    expect(await record(c)).toEqual(["Nomada", null, "Ellen Expert", "2024-01-01", "year", "zonalis group", "ecdysis_import"]);
  });

  test("where the history flags nothing current, the occurrence's own determination is current", async () => {
    // 484 occurrences in the 2026-09-24 Washington archive, this one's
    // shape copied from them: a placeholder, then a genus and a nameless row
    // entered together, none flagged current, while the occurrence itself
    // says Lasioglossum, "cf. cooleyi", 2025. Read only from the flags, all
    // of it was history and the legacy copy stayed the record (beeline-9ut.6).
    await conn.run(`INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_name, recorded_at)
                    SELECT ${a}, entity_id, true, 'legacy_import', 'Sam A. Staff', TIMESTAMPTZ '2026-08-20 22:20:40Z' FROM animal WHERE scientific_name = 'Andrena sladeni'`);
    const result = await loadEcdysis(conn, { path: `${FIXTURES}archive-no-current`, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(result).toMatchObject({ identifications: 4, loaded: 2 });
    expect(await record(a)).toEqual(["Lasioglossum", null, "Ellen Expert", "2025-01-01", "year", "cf. cooleyi", "ecdysis_import"]);
    // The history's genus row stays history, in the past, beside the legacy copy.
    expect(
      await rows(conn, `SELECT d.channel, an.scientific_name FROM determination d JOIN animal an ON an.entity_id = d.animal_id WHERE d.specimen_id = ${a} ORDER BY d.recorded_at`),
    ).toEqual([["ecdysis_import", "Lasioglossum"], ["legacy_import", "Andrena sladeni"], ["ecdysis_import", "Lasioglossum"]]);
    // Keyed as a flat export keys the same row, so the archive again, or a
    // flat export of the same state, records nothing.
    expect(await rows(conn, `SELECT record_id FROM ecdysis_identification ORDER BY record_id`)).toEqual([["id-n2"], [expect.stringMatching(/^occ:occ-n:/)]]);
    expect((await loadEcdysis(conn, { path: `${FIXTURES}archive-no-current`, catalogPrefix: "WSDA_", determinerAliases: ALIASES })).loaded).toBe(0);
  });

  describe("where the history flags nothing current but holds what the occurrence says", () => {
    // Specimen 25039030's shape (beeline-f4qy): the occurrence names
    // Lasioglossum cf. cooleyi by Ellen Expert, 2025, and the history has the
    // same identification, unflagged, among others.
    const archive = async (history: string, occurrence = "Lasioglossum,Ellen Expert,2025,cf. cooleyi", modified = "2026-05-29 18:09:59") => {
      const dir = await mkdtemp(join(tmpdir(), "beeline-ecdysis-"));
      await writeFile(
        join(dir, "occurrences.csv"),
        "id,institutionCode,collectionCode,catalogNumber,recordID,scientificName,identifiedBy,dateIdentified,identificationQualifier,identificationRemarks,modified\n" +
          `200,WSUC,WSDA,WSDA_2303966,occ-n,${occurrence},,${modified}\n`,
      );
      await writeFile(
        join(dir, "identifications.csv"),
        "coreid,identifiedBy,dateIdentified,identificationQualifier,scientificName,identificationIsCurrent,genus,identificationRemarks,recordID,modified\n" +
          history.replace(/^(?=.)/gm, "200,"),
      );
      return dir;
    };
    const load = (path: string) => loadEcdysis(conn, { path, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    // Each recordID with the event it points at, so two ids on one event show.
    const recorded = () =>
      rows(conn, `SELECT e.record_id, d.entity_id FROM determination d JOIN ecdysis_identification e ON e.determination_id = d.entity_id WHERE d.specimen_id = ${a} ORDER BY e.record_id`);
    const events = () => one(`SELECT count(*) FROM determination WHERE specimen_id = ${a} AND channel = 'ecdysis_import'`);

    test("is one determination, recorded now and the record, that its history recordID and the occurrence's key both point to", async () => {
      const dir = await archive(
        "unknown,s.d.,,undetermined,0,,,id-1,2025-02-17 17:59:02\n" +
          "Ellen Expert,2025,cf. cooleyi,Lasioglossum,0,Lasioglossum,,id-2,2025-10-27 12:24:55\n",
      );
      expect(await load(dir)).toMatchObject({ identifications: 3, loaded: 1 });
      expect(await events()).toEqual([1n]);
      const pointers = await recorded();
      expect(pointers.map((r) => r[0])).toEqual(["id-2", expect.stringMatching(/^occ:occ-n:/)]);
      expect(pointers[0]![1]).toBe(pointers[1]![1]);
      expect(await record(a)).toEqual(["Lasioglossum", null, "Ellen Expert", "2025-01-01", "year", "cf. cooleyi", "ecdysis_import"]);
      expect(await one(`SELECT r.recorded_at > TIMESTAMPTZ '2026-01-01' FROM determination_of_record r WHERE r.specimen_id = ${a}`)).toEqual([true]);
    });

    test("a history row whose current flag is empty is merged as one that says no", async () => {
      const dir = await archive("Ellen Expert,2025,cf. cooleyi,Lasioglossum,,Lasioglossum,,id-2,2025-10-27 12:24:55\n");
      await load(dir);
      expect(await events()).toEqual([1n]);
      const pointers = await recorded();
      expect(pointers[0]![1]).toBe(pointers[1]![1]);
    });

    test("a history row with remarks the occurrence lacks keeps its own event, so the remarks are not lost", async () => {
      const dir = await archive("Ellen Expert,2025,cf. cooleyi,Lasioglossum,0,Lasioglossum,dissected specimen,id-2,2025-10-27 12:24:55\n");
      await load(dir);
      expect(await events()).toEqual([2n]);
      const pointers = await recorded();
      expect(pointers[0]![1]).not.toBe(pointers[1]![1]);
      expect(await one(`SELECT count(*) FROM determination WHERE specimen_id = ${a} AND contains(notes, 'dissected specimen')`)).toEqual([1n]);
    });

    test("links only the newest of several matching history rows; the older ones stay history", async () => {
      const dir = await archive(
        "Ellen Expert,2025,cf. cooleyi,Lasioglossum,0,Lasioglossum,,id-old,12/31/2025 10:00\n" +
          "Ellen Expert,2025,cf. cooleyi,Lasioglossum,0,Lasioglossum,,id-new,01/02/2026 08:00\n",
      );
      await load(dir);
      expect(await events()).toEqual([2n]);
      const pointers = new Map((await recorded()).map((r) => [String(r[0]), r[1]]));
      expect(pointers.get("id-new")).toBe([...pointers].find(([k]) => k.startsWith("occ:"))![1]);
      expect(pointers.get("id-old")).not.toBe(pointers.get("id-new"));
    });

    test("an archive again adds nothing, and nor does one beside a pair an earlier load recorded as two events", async () => {
      const dir = await archive("Ellen Expert,2025,cf. cooleyi,Lasioglossum,0,Lasioglossum,,id-2,2025-10-27 12:24:55\n");
      await load(dir);
      expect((await load(dir)).loaded).toBe(0);
      // The state production holds: the history recordID on one event, the
      // occurrence's derived key on another.
      const [[copy]] = (await rows(
        conn,
        `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification, determiner_name, determined_on, determined_on_precision, recorded_at)
         SELECT specimen_id, animal_id, true, 'ecdysis_import', 'Lasioglossum', determiner_name, determined_on, determined_on_precision, recorded_at - INTERVAL 1 DAY
         FROM determination WHERE specimen_id = ${a} AND channel = 'ecdysis_import' RETURNING entity_id`,
      )) as [[number]];
      await conn.run(`UPDATE ecdysis_identification SET determination_id = ${copy} WHERE record_id = 'id-2'`);
      expect((await load(dir)).loaded).toBe(0);
      expect(await events()).toEqual([2n]);
    });

    test("an older archive is refused even where the newer one's occurrence had gone back to an earlier name", async () => {
      // The occurrence (modified in May) names A, entered in January; B was
      // entered in February and nothing is flagged. The May time is stored
      // through the occurrence's copy, so a March archive naming B is older.
      await load(
        await archive(
          "Ellen Expert,2025,cf. cooleyi,Lasioglossum,0,Lasioglossum,,id-A,2026-01-10 09:00:00\n" +
            "Sam A. Staff,2026,,Bombus vosnesenskii,0,Bombus,,id-B,2026-02-10 09:00:00\n",
        ),
      );
      const march = await archive(
        "Ellen Expert,2025,cf. cooleyi,Lasioglossum,0,Lasioglossum,,id-A,2026-01-10 09:00:00\n" +
          "Sam A. Staff,2026,,Bombus vosnesenskii,0,Bombus,,id-B,2026-02-10 09:00:00\n",
        "Bombus vosnesenskii,Sam A. Staff,2026,",
        "2026-03-10 09:00:00",
      );
      await expect(load(march)).rejects.toThrow(/before the newest already loaded/);
    });

    test("an older recorded identification the occurrence goes back to becomes the record again", async () => {
      // id-A (Lasioglossum) was history and id-B (Bombus) the record; now the
      // occurrence names id-A's again and flags nothing, so it is recorded
      // again as the current identification, which makes it the record.
      const rows2 =
        "Ellen Expert,2025,cf. cooleyi,Lasioglossum,%A,Lasioglossum,,id-A,2025-10-27 12:24:55\n" +
        "Sam A. Staff,2026,,Bombus vosnesenskii,%B,Bombus,,id-B,2026-02-01 09:00:00\n";
      await load(await archive(rows2.replace("%A", "0").replace("%B", "1"), "Bombus vosnesenskii,Sam A. Staff,2026,"));
      expect((await record(a))?.[0]).toBe("Bombus vosnesenskii");
      const back = await archive(rows2.replace("%A", "0").replace("%B", "0"));
      expect(await load(back)).toMatchObject({ loaded: 1 });
      expect(await record(a)).toEqual(["Lasioglossum", null, "Ellen Expert", "2025-01-01", "year", "cf. cooleyi", "ecdysis_import"]);
      expect((await load(back)).loaded).toBe(0);
    });

    test("an archive after a flat export of the same identification adopts the flat export's event", async () => {
      // The flat export stamps the occurrence 2026-05-29; the history row was
      // entered months before. Promoting the row stands in for the
      // occurrence's copy, so the occurrence's own time is the export's.
      const dir = await mkdtemp(join(tmpdir(), "beeline-ecdysis-"));
      const flat = join(dir, "export.csv");
      await writeFile(
        flat,
        "id,catalogNumber,recordID,scientificName,identifiedBy,dateIdentified,identificationQualifier,identificationRemarks,modified\n" +
          "200,WSDA_2303966,occ-n,Lasioglossum,Ellen Expert,2025,cf. cooleyi,,2026-05-29 18:09:00\n",
      );
      await loadEcdysis(conn, { path: flat, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
      const result = await load(await archive("Ellen Expert,2025,cf. cooleyi,Lasioglossum,0,Lasioglossum,,id-2,2025-10-27 12:24:55\n"));
      expect(result.loaded).toBe(0);
      // The flat export's event was adopted, not doubled.
      expect(await one(`SELECT count(*) FROM determination WHERE specimen_id = ${a} AND channel = 'ecdysis_import'`)).toEqual([1n]);
    });

    test("an archive whose occurrence is older than what was loaded is still refused", async () => {
      await load(await archive("Ellen Expert,2025,cf. cooleyi,Lasioglossum,0,Lasioglossum,,id-2,2026-01-01 12:00:00\n"));
      const older = await archive(
        "Ellen Expert,2025,cf. cooleyi,Lasioglossum,0,Lasioglossum,,id-3,2025-10-27 12:24:55\n",
        "Lasioglossum,Ellen Expert,2025,cf. cooleyi",
        "2025-11-01 00:00:00",
      );
      await expect(load(older)).rejects.toThrow(/before the newest already loaded/);
    });

  });
});

describe("names the tree lacks", () => {
  // Shaped on the 2026-09-24 Washington archive's held-back names: the
  // occurrence carries its classification, the identification only its genus
  // (beeline-wqht). The people are fictional.
  const archive = async () => {
    const dir = await mkdtemp(join(tmpdir(), "ecdysis-bycatch-"));
    const occurrences = [
      ["100", "WSDA_2303966", "occ-a", "Euodynerus foraminatus", "", "Insecta", "Hymenoptera", "Vespidae", "Euodynerus"],
      ["101", "WSDA_2303967", "occ-b", "Eumeninae", "", "Insecta", "Hymenoptera", "Vespidae", ""],
      ["102", "WSDA_2303968", "occ-c", "Polistes aurifer", "cf. aurifer", "Insecta", "Hymenoptera", "Vespidae", "Polistes"],
      ["103", "WSDA_2303969", "occ-d", "Bombus (Pyrobombus)", "", "Insecta", "Hymenoptera", "Apidae", "Bombus"],
      ["104", "WSDA_2303970", "occ-e", "Hemipenthes sinuosa", "", "Insecta", "Diptera", "Bombyliidae", "Hemipenthes"],
    ];
    await writeFile(
      join(dir, "occurrences.csv"),
      "id,catalogNumber,recordID,scientificName,identificationQualifier,class,order,family,genus,identifiedBy,dateIdentified,identificationRemarks,modified\n" +
        occurrences.map((o) => `${o.join(",")},Ellen Expert,2025,,2025-09-23 14:13:48`).join("\n") +
        "\n",
    );
    await writeFile(
      join(dir, "identifications.csv"),
      "coreid,identifiedBy,dateIdentified,identificationQualifier,scientificName,identificationIsCurrent,genus,identificationRemarks,recordID,modified\n" +
        occurrences.map((o) => `${o[0]},Ellen Expert,2025,${o[4]},${o[3]},1,${o[8]},,id-${o[2]},2025-09-23 14:13:48`).join("\n") +
        "\n",
    );
    return dir;
  };
  const written = (specimenId: number) =>
    one(`SELECT d.verbatim_identification FROM determination_of_record d WHERE d.specimen_id = ${specimenId}`);

  test("bycatch is recorded under the nearest name the tree holds, as written; a bee waits for its name", async () => {
    await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('class', 'Insecta')`);
    await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'order', 'Hymenoptera', entity_id FROM animal WHERE scientific_name = 'Insecta'`);
    await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'family', 'Vespidae', entity_id FROM animal WHERE scientific_name = 'Hymenoptera'`);
    await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'genus', 'Polistes', entity_id FROM animal WHERE scientific_name = 'Vespidae'`);
    const [[e]] = (await rows(
      conn,
      `INSERT INTO specimen (sample_id, specimen_number, field_number) SELECT sample_id, 5, '2303970' FROM specimen WHERE entity_id = ${a} RETURNING entity_id`,
    )) as [[number]];
    // Bombyliidae is in neither the tree nor, here, anything but Ecdysis's
    // thesaurus, which is enough to say the bee fly is not a bee.
    await conn.run(`INSERT INTO ecdysis_taxon (tid, rank, name, status, accepted_tid, fetched_on)
                    VALUES (83620, 'family', 'Bombyliidae', 'accepted', 83620, DATE '2026-10-24')`);

    const result = await loadEcdysis(conn, { path: await archive(), catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(result).toMatchObject({ loaded: 4, unresolvedNames: [{ name: "Bombus (Pyrobombus)", rows: 1 }] });
    expect(result.filedUnder).toEqual([
      { name: "Eumeninae", under: "Vespidae", rows: 1 },
      { name: "Euodynerus foraminatus", under: "Vespidae", rows: 1 },
      { name: "Hemipenthes sinuosa", under: "Insecta", rows: 1 },
      { name: "Polistes aurifer", under: "Polistes", rows: 1 },
    ]);

    // A genus the tree does not hold falls to the occurrence's family, and so
    // does a subfamily the tree does not hold yet (the refiling test below
    // holds one).
    expect(await record(a)).toEqual(["Vespidae", null, "Ellen Expert", "2025-01-01", "year", null, "ecdysis_import"]);
    expect(await written(a)).toEqual(["Euodynerus foraminatus"]);
    expect((await record(b))![0]).toBe("Vespidae");
    // A genus it does hold catches its species; the qualifier, which is about
    // the epithet, is kept in the notes rather than on a genus.
    expect(await record(c)).toEqual(["Polistes", null, "Ellen Expert", "2025-01-01", "year", "cf. aurifer", "ecdysis_import"]);
    // Neither family nor order is in the tree, so the class.
    expect((await record(Number(e)))![0]).toBe("Insecta");
    // A bee's record waits for its name, though its genus is right there.
    expect(await one(`SELECT count(*) FROM determination WHERE specimen_id = ${d}`)).toEqual([0n]);
    expect(await rows(conn, `SELECT * FROM determination_misplaced_qualifier`)).toEqual([]);

    // Loading again records nothing and reports nothing filed.
    const again = await loadEcdysis(conn, { path: await archive(), catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(again).toMatchObject({ loaded: 0, filedUnder: [] });
  });

  /** The tree the bycatch tests share, with the thesaurus holding Vespidae and, from `withSubfamily`, Eumeninae. */
  const vespidaeTree = async (withSubfamily: boolean) => {
    await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('class', 'Insecta')`);
    await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'order', 'Hymenoptera', entity_id FROM animal WHERE scientific_name = 'Insecta'`);
    await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'family', 'Vespidae', entity_id FROM animal WHERE scientific_name = 'Hymenoptera'`);
    await conn.run(`INSERT INTO ecdysis_taxon (tid, rank, name, status, accepted_tid, fetched_on)
                    VALUES (96610, 'family', 'Vespidae', 'accepted', 96610, DATE '2026-10-24')`);
    if (withSubfamily) await eumeninaeArrives();
  };
  const eumeninaeArrives = () =>
    conn.run(`INSERT INTO ecdysis_taxon (tid, rank, name, status, accepted_tid, parent_tid, admitted_parent_tid, fetched_on)
              VALUES (97001, 'subfamily', 'Eumeninae', 'accepted', 97001, 96610, 96610, DATE '2026-11-21')`);

  test("a record filed under its family while its subfamily was not in the tree is made again under it, once (beeline-stoi)", async () => {
    await vespidaeTree(false);
    const first = await loadEcdysis(conn, { path: await archive(), catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(first.filedUnder).toContainEqual({ name: "Eumeninae", under: "Vespidae", rows: 1 });
    expect((await record(b))![0]).toBe("Vespidae");
    expect(await one(`SELECT count(*) FROM determination WHERE specimen_id = ${b}`)).toEqual([1n]);
    const oldEvent = await one(`SELECT entity_id FROM determination WHERE specimen_id = ${b}`);

    // The thesaurus now has the subfamily, and the next load adopts it.
    await eumeninaeArrives();
    const second = await loadEcdysis(conn, { path: await archive(), catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(second.adopted.map((n) => n.name)).toEqual(["Eumeninae"]);
    expect(second.refiled).toBe(1);
    expect(second.loaded).toBe(0);
    expect(await record(b)).toEqual(["Eumeninae", null, "Ellen Expert", "2025-01-01", "year", null, "ecdysis_import"]);
    expect(await rows(conn, `SELECT p.scientific_name FROM animal_tree a JOIN animal p ON p.entity_id = a.filed_under_id WHERE a.scientific_name = 'Eumeninae'`)).toEqual([["Vespidae"]]);
    // The old event stays, superseded; the recordID follows the new one, so the
    // entry time Ecdysis gave is the new determination's.
    expect(await rows(conn, `SELECT count(*) FROM determination WHERE specimen_id = ${b}`)).toEqual([[2n]]);
    const newEvent = await one(`SELECT d.entity_id FROM determination_of_record d WHERE d.specimen_id = ${b}`);
    expect(Number(newEvent![0])).toBeGreaterThan(Number(oldEvent![0]));
    expect(await rows(conn, `SELECT determination_id FROM ecdysis_identification WHERE record_id = 'id-occ-b'`)).toEqual([[newEvent![0]]]);
    // What the front page reads (schema/111): one expert identification for the specimen, now Eumeninae, dated by the entry in Ecdysis.
    expect(
      await rows(
        conn,
        `SELECT an.scientific_name, CAST(e.identified_at AS VARCHAR), e.identified_at_is_bound
         FROM expert_identification e JOIN animal an ON an.entity_id = e.animal_id WHERE e.specimen_id = ${b} AND e.is_latest`,
      ),
    ).toEqual([["Eumeninae", "2025-09-23 21:13:48+00", false]]);

    // Nothing more to do the third time.
    const third = await loadEcdysis(conn, { path: await archive(), catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(third).toMatchObject({ refiled: 0, loaded: 0, adopted: [] });
    expect(await rows(conn, `SELECT count(*) FROM determination WHERE specimen_id = ${b}`)).toEqual([[2n]]);
  });

  test("a record made again keeps the sex its old event stated when the export row states none", async () => {
    await vespidaeTree(false);
    await loadEcdysis(conn, { path: await archive(), catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    // The old event came to state a sex (an earlier export, or the fill step); the archive row states none.
    await conn.run(`UPDATE determination SET sex = 'female' WHERE specimen_id = ${b}`);
    await eumeninaeArrives();
    const result = await loadEcdysis(conn, { path: await archive(), catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(result.refiled).toBe(1);
    expect(await rows(conn, `SELECT an.scientific_name, r.sex, r.caste FROM determination_of_record r JOIN animal an ON an.entity_id = r.animal_id WHERE r.specimen_id = ${b}`)).toEqual([["Eumeninae", "female", null]]);
  });

  test("a record that is no longer the specimen's determination of record is left where it was filed", async () => {
    await vespidaeTree(false);
    await loadEcdysis(conn, { path: await archive(), catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    // A later expert determination of the same specimen by hand.
    await conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification, determiner_name)
       SELECT ${b}, entity_id, true, 'worksheet_import', 'Vespidae', 'Sheet Expert' FROM animal WHERE scientific_name = 'Vespidae'`,
    );
    await eumeninaeArrives();
    const result = await loadEcdysis(conn, { path: await archive(), catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(result.refiled).toBe(0);
    expect(await rows(conn, `SELECT count(*) FROM determination WHERE specimen_id = ${b}`)).toEqual([[2n]]);
  });

  test("a qualifier never lands on a node coarser than a species", async () => {
    await vespidaeTree(true);
    const dir = await mkdtemp(join(tmpdir(), "ecdysis-qualifier-"));
    await writeFile(
      join(dir, "export.csv"),
      "id,catalogNumber,recordID,scientificName,identifiedBy,dateIdentified,identificationQualifier,identificationRemarks,modified,family,genus\n" +
        "100,WSDA_2303966,occ-a,Eumeninae,Ellen Expert,2025,cf. Eumeninae,,2025-09-23 14:13:48,Vespidae,\n",
    );
    await loadEcdysis(conn, { path: join(dir, "export.csv"), catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(await record(a)).toEqual(["Eumeninae", null, "Ellen Expert", "2025-01-01", "year", "cf. Eumeninae", "ecdysis_import"]);
    expect(await rows(conn, `SELECT * FROM determination_misplaced_qualifier`)).toEqual([]);
  });

  test("an occurrence of a bee family keeps a bycatch-looking name from falling back", async () => {
    // An identification whose genus is unknown, on an occurrence Ecdysis now
    // files under Apidae: the name may be a bee's, so it waits.
    await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('family', 'Apidae')`);
    const dir = await mkdtemp(join(tmpdir(), "ecdysis-bee-family-"));
    await writeFile(
      join(dir, "export.csv"),
      "id,catalogNumber,recordID,scientificName,identifiedBy,dateIdentified,identificationQualifier,identificationRemarks,modified,family,genus\n" +
        "100,WSDA_2303966,occ-a,Xeromelecta larreae,Ellen Expert,2025,,,2025-09-23 14:13:48,Apidae,Xeromelecta\n",
    );
    const result = await loadEcdysis(conn, { path: join(dir, "export.csv"), catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(result).toMatchObject({ loaded: 0, filedUnder: [], unresolvedNames: [{ name: "Xeromelecta larreae", rows: 1 }] });
  });

  test("a family column that names no family is no evidence either", async () => {
    await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('class', 'Insecta')`);
    const dir = await mkdtemp(join(tmpdir(), "ecdysis-unknown-family-"));
    await writeFile(
      join(dir, "export.csv"),
      "id,catalogNumber,recordID,scientificName,identifiedBy,dateIdentified,identificationQualifier,identificationRemarks,modified,class,family\n" +
        "100,WSDA_2303966,occ-a,Euodynerus,Ellen Expert,2025,,,2025-09-23 14:13:48,Insecta,unknown\n",
    );
    const result = await loadEcdysis(conn, { path: join(dir, "export.csv"), catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(result).toMatchObject({ loaded: 0, filedUnder: [], unresolvedNames: [{ name: "Euodynerus", rows: 1 }] });
  });

  test("with no family to say it is not a bee, an order does not catch it", async () => {
    // An export without the classification columns, and a genus the tree
    // lacks: Hymenoptera is in the tree, but so are the bees.
    await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('order', 'Hymenoptera')`);
    const dir = await mkdtemp(join(tmpdir(), "ecdysis-no-family-"));
    await writeFile(
      join(dir, "export.csv"),
      "id,catalogNumber,recordID,scientificName,identifiedBy,dateIdentified,identificationQualifier,identificationRemarks,modified,order\n" +
        "100,WSDA_2303966,occ-a,Euodynerus,Ellen Expert,2025,,,2025-09-23 14:13:48,Hymenoptera\n",
    );
    const result = await loadEcdysis(conn, { path: join(dir, "export.csv"), catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(result).toMatchObject({ loaded: 0, filedUnder: [], unresolvedNames: [{ name: "Euodynerus", rows: 1 }] });
  });

  test("a superseded identification is not classified by what the occurrence is now", async () => {
    // Ecdysis calls the specimen a bee fly now; an earlier row called it a
    // potter wasp, a genus the tree lacks. The occurrence's Bombyliidae is not
    // that row's family, so it waits; the current row is filed by it.
    await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('class', 'Insecta')`);
    await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'family', 'Bombyliidae', entity_id FROM animal WHERE scientific_name = 'Insecta'`);
    const dir = await mkdtemp(join(tmpdir(), "ecdysis-history-"));
    await writeFile(
      join(dir, "occurrences.csv"),
      "id,catalogNumber,recordID,scientificName,identifiedBy,dateIdentified,identificationQualifier,identificationRemarks,modified,class,order,family,genus\n" +
        "100,WSDA_2303966,occ-a,Hemipenthes sinuosa,Ellen Expert,2025,,,2025-09-23 14:13:48,Insecta,Diptera,Bombyliidae,Hemipenthes\n",
    );
    await writeFile(
      join(dir, "identifications.csv"),
      "coreid,identifiedBy,dateIdentified,identificationQualifier,scientificName,identificationIsCurrent,genus,identificationRemarks,recordID,modified\n" +
        "100,Ellen Expert,2024,,Euodynerus,0,Euodynerus,,id-a1,2024-05-01 10:00:00\n" +
        "100,Ellen Expert,2025,,Hemipenthes sinuosa,1,Hemipenthes,,id-a2,2025-09-23 14:13:48\n",
    );
    const result = await loadEcdysis(conn, { path: dir, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    expect(result).toMatchObject({
      loaded: 1,
      filedUnder: [{ name: "Hemipenthes sinuosa", under: "Bombyliidae", rows: 1 }],
      unresolvedNames: [{ name: "Euodynerus", rows: 1 }],
    });
    expect((await record(a))![0]).toBe("Bombyliidae");
  });

  test("a revision filed under the same broader name is recorded, not taken for the earlier one", async () => {
    await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('family', 'Vespidae')`);
    await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'genus', 'Polistes', entity_id FROM animal WHERE scientific_name = 'Vespidae'`);
    const dir = await mkdtemp(join(tmpdir(), "ecdysis-revised-"));
    const flat = async (name: string, modified: string) => {
      const path = join(dir, `${modified.slice(0, 10)}.csv`);
      await writeFile(
        path,
        "id,catalogNumber,recordID,scientificName,identifiedBy,dateIdentified,identificationQualifier,identificationRemarks,modified,family,genus\n" +
          `100,WSDA_2303966,occ-a,${name},Ellen Expert,2025,,,${modified},Vespidae,Polistes\n`,
      );
      return path;
    };
    await loadEcdysis(conn, { path: await flat("Polistes aurifer", "2025-09-23 14:13:48"), catalogPrefix: "WSDA_", determinerAliases: ALIASES, now: new Date("2026-02-01T00:00:00Z") });
    const revised = await loadEcdysis(conn, { path: await flat("Polistes dominula", "2026-03-02 09:00:00"), catalogPrefix: "WSDA_", determinerAliases: ALIASES, now: new Date("2026-03-03T00:00:00Z") });
    expect(revised).toMatchObject({ loaded: 1, alreadyLoaded: 0 });
    expect(await written(a)).toEqual(["Polistes dominula"]);
    expect(await one(`SELECT count(*) FROM determination WHERE specimen_id = ${a}`)).toEqual([2n]);
  });
});

describe("the CLI's arguments", () => {
  test("the path survives without --prefix, and the options come in any order", () => {
    expect(parseArgs(["export.csv"])).toEqual({ path: "export.csv", db: undefined, catalogPrefix: "WSDA_", force: false });
    expect(parseArgs(["--force", "export.csv", "store.duckdb"])).toEqual({ path: "export.csv", db: "store.duckdb", catalogPrefix: "WSDA_", force: true });
    expect(parseArgs(["archive", "--prefix", "OSAC_", "store.duckdb"])).toEqual({ path: "archive", db: "store.duckdb", catalogPrefix: "OSAC_", force: false });
    expect(parseArgs(["--prefix", "OSAC_", "archive"])).toMatchObject({ path: "archive", catalogPrefix: "OSAC_" });
  });
});

describe("two collections", () => {
  // Each atlas's archive is taken on its own schedule, so the order check
  // compares an archive only with what its own collection already loaded.
  const archive = async (occurrence: string, identification: string) => {
    const dir = await mkdtemp(join(tmpdir(), "ecdysis-two-"));
    await writeFile(
      join(dir, "occurrences.csv"),
      "id,catalogNumber,recordID,scientificName,identificationQualifier,identifiedBy,dateIdentified,identificationRemarks,modified\n" + occurrence,
    );
    await writeFile(
      join(dir, "identifications.csv"),
      "coreid,identifiedBy,dateIdentified,identificationQualifier,scientificName,identificationIsCurrent,identificationRemarks,recordID,modified\n" + identification,
    );
    return dir;
  };

  test("one collection's archive is not refused for being older than another collection's", async () => {
    const washington = await archive(
      "100,WSDA_2303966,occ-wa,Bombus vosnesenskii,,Ellen Expert,2026,,2026-11-10 13:01:00\n",
      "100,Ellen Expert,2026,,Bombus vosnesenskii,1,,id-wa,2026-11-10 13:01:00\n",
    );
    await loadEcdysis(conn, { path: washington, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    const bc = await archive(
      "201,BCBA_2303967,occ-bc,Andrena sladeni,,B. Zand,,,2025-10-13 18:35:00\n",
      "201,B. Zand,,,Andrena sladeni,1,,id-bc,2025-10-13 18:35:00\n",
    );
    expect((await loadEcdysis(conn, { path: bc, catalogPrefix: "BCBA_", determinerAliases: ALIASES })).loaded).toBe(1);
    // An older export of the same collection is still refused.
    const older = await archive(
      "201,BCBA_2303967,occ-bc,Andrena sladeni,,B. Zand,,,2025-01-01 00:00:00\n",
      "201,B. Zand,,,Andrena sladeni,1,,id-bc-older,2025-01-01 00:00:00\n",
    );
    await expect(loadEcdysis(conn, { path: older, catalogPrefix: "BCBA_", determinerAliases: ALIASES })).rejects.toThrow(/before the newest already loaded/);
  });
});

describe("one Ecdysis identification recorded twice (beeline-f4qy)", () => {
  // The occurrence names Lasioglossum cf. cooleyi by Ellen Expert, 2025; its history holds the same
  // identification, unflagged, entered on 27 October 2025.
  const ENTERED = "2025-10-27 12:24:55";
  const SAME = `Ellen Expert,2025,cf. cooleyi,Lasioglossum,0,Lasioglossum,,id-2,${ENTERED}\n`;
  const archive = async (history: string, occurrence = "Lasioglossum,Ellen Expert,2025,cf. cooleyi") => {
    const dir = await mkdtemp(join(tmpdir(), "beeline-ecdysis-"));
    await writeFile(
      join(dir, "occurrences.csv"),
      "id,institutionCode,collectionCode,catalogNumber,recordID,scientificName,identifiedBy,dateIdentified,identificationQualifier,identificationRemarks,modified\n" +
        `200,WSUC,WSDA,WSDA_2303966,occ-n,${occurrence},,2026-05-29 18:09:59\n`,
    );
    await writeFile(
      join(dir, "identifications.csv"),
      "coreid,identifiedBy,dateIdentified,identificationQualifier,scientificName,identificationIsCurrent,genus,identificationRemarks,recordID,modified\n" +
        history.replace(/^(?=.)/gm, "200,"),
    );
    return dir;
  };
  const load = (path: string) => loadEcdysis(conn, { path, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
  const count = async (sql: string) => Number((await one(sql))![0]);
  const events = () => count(`SELECT count(*) FROM determination WHERE specimen_id = ${a} AND channel = 'ecdysis_import'`);
  const pointsAt = (recordId: string) => count(`SELECT determination_id FROM ecdysis_identification WHERE record_id = '${recordId}'`);
  const copyKey = async () => String((await one(`SELECT record_id FROM ecdysis_identification WHERE record_id LIKE 'occ:%'`))![0]);
  const BEFORE_FIX = "2026-11-10 12:00:00+00";

  /** The state production holds: id-2 on a determination of its own (H) beside the occurrence's copy (O), both loaded by one load. */
  const doubled = async (history = SAME) => {
    const dir = await archive(history);
    await load(dir);
    const o = await pointsAt(await copyKey());
    const [[h]] = (await rows(
      conn,
      `INSERT INTO determination (specimen_id, animal_id, qualifier, verbatim_identification, determiner_id, determiner_name, is_expert, channel,
                                  determined_on, determined_on_precision, recorded_at, notes)
       SELECT specimen_id, animal_id, qualifier, verbatim_identification, determiner_id, determiner_name, is_expert, channel,
              determined_on, determined_on_precision, TIMESTAMPTZ '${ENTERED}+00' + INTERVAL 3 MICROSECOND, notes
       FROM determination WHERE entity_id = ${o} RETURNING entity_id`,
    )) as [[number]];
    await conn.run(`UPDATE ecdysis_identification SET determination_id = ${h} WHERE record_id = 'id-2'`);
    await conn.run(`UPDATE ecdysis_identification SET loaded_at = TIMESTAMPTZ '${BEFORE_FIX}'`);
    return { dir, o, h: Number(h) };
  };

  test("a pair with the bug's signature becomes one determination, its recordIDs on the one that stays", async () => {
    const { dir, o, h } = await doubled();
    const before = await record(a);
    const stored = (await rows(conn, `SELECT * EXCLUDE (entity_id) FROM determination WHERE entity_id = ${h}`))[0]!;
    expect(await events()).toBe(2);
    expect(await load(dir)).toMatchObject({ merged: 1, mergeSkipped: 0, loaded: 0 });
    expect(await events()).toBe(1);
    expect(await pointsAt("id-2")).toBe(o);
    expect(await pointsAt(await copyKey())).toBe(o);
    expect(await record(a)).toEqual(before);
    expect(await count(`SELECT count(*) FROM determination WHERE entity_id = ${h}`)).toBe(0);
    // Every column of the deleted row is kept.
    const kept = await rows(
      conn,
      `SELECT specimen_id, animal_id, qualifier, verbatim_identification, sex, caste, determiner_id, determiner_name, is_expert, channel,
              determined_on, determined_on_precision, recorded_at, notes FROM determination_merged WHERE removed_id = ${h} AND kept_id = ${o} AND record_id = 'id-2'`,
    );
    expect(kept).toEqual([stored]);
    expect(await count(`SELECT count(*) FROM determination_merged`)).toBe(1);
    // A second load has nothing to merge.
    expect(await load(dir)).toMatchObject({ merged: 0, mergeSkipped: 0 });
    expect(await events()).toBe(1);
  });

  const left = (title: string, change: (o: number, h: number) => Promise<void>) =>
    test(`is left alone where ${title}`, async () => {
      const { dir, o, h } = await doubled();
      await change(o, h);
      expect(await load(dir)).toMatchObject({ merged: 0 });
      expect(await events()).toBe(2);
      expect(await pointsAt("id-2")).toBe(h);
      expect(await count(`SELECT count(*) FROM determination_merged`)).toBe(0);
    });
  left("the history row states a sex the copy does not", async (_o, h) => {
    await conn.run(`UPDATE determination SET sex = 'female' WHERE entity_id = ${h}`);
  });
  left("the notes differ", async (_o, h) => {
    await conn.run(`UPDATE determination SET notes = 'af. cooleyi' WHERE entity_id = ${h}`);
  });
  left("the dates differ", async (_o, h) => {
    await conn.run(`UPDATE determination SET determined_on = DATE '2024-01-01' WHERE entity_id = ${h}`);
  });
  left("the history row is the determination of record", async (o) => {
    await conn.run(`UPDATE determination SET recorded_at = TIMESTAMPTZ '2020-01-01 00:00:00+00' WHERE entity_id = ${o}`);
  });
  left("an earlier load made the history row, which then stated a sex (five production cases)", async () => {
    await conn.run(`UPDATE ecdysis_identification SET loaded_at = TIMESTAMPTZ '2026-11-05 12:00:00+00' WHERE record_id = 'id-2'`);
  });
  left("the copy was loaded after the fix was deployed", async () => {
    await conn.run(`UPDATE ecdysis_identification SET loaded_at = TIMESTAMPTZ '2026-12-02 12:00:00+00'`);
  });
  left("a worksheet's determination is the history row", async (_o, h) => {
    await conn.run(`INSERT INTO worksheet_determination (determination_id, file_id, file_name, file_modified_at, sheet, row_number)
                    VALUES (${h}, 'f', 'f.xlsx', now(), 'Sheet1', 2)`);
  });

  test("an occurrence whose history goes X, Y, X keeps its first X as an event of its own", async () => {
    // The history says X in January and Y in February; the occurrence says X again. Before, X in January was linked to
    // the occurrence's copy, which hid that Ecdysis had said Y between the two.
    const history =
      "Ellen Expert,2025,cf. cooleyi,Lasioglossum,0,Lasioglossum,,id-1,2026-01-10 09:00:00\n" +
      "Sam A. Staff,2026,,Bombus vosnesenskii,0,Bombus,,id-y,2026-02-01 09:00:00\n";
    const dir = await archive(history);
    expect(await load(dir)).toMatchObject({ loaded: 3, merged: 0 });
    expect(await events()).toBe(3);
    expect(await pointsAt("id-1")).not.toBe(await pointsAt(await copyKey()));
    // And the repair leaves the same shape alone where an earlier load made it.
    await conn.run(`UPDATE ecdysis_identification SET loaded_at = TIMESTAMPTZ '${BEFORE_FIX}'`);
    expect(await load(dir)).toMatchObject({ merged: 0 });
    expect(await events()).toBe(3);
  });

  test("a determination that is in several pairs is left alone, and counted", async () => {
    const { dir, h } = await doubled();
    const [[h2]] = (await rows(
      conn,
      `INSERT INTO determination (specimen_id, animal_id, qualifier, verbatim_identification, determiner_id, determiner_name, is_expert, channel,
                                  determined_on, determined_on_precision, recorded_at, notes)
       SELECT specimen_id, animal_id, qualifier, verbatim_identification, determiner_id, determiner_name, is_expert, channel,
              determined_on, determined_on_precision, recorded_at + INTERVAL 1 MICROSECOND, notes
       FROM determination WHERE entity_id = ${h} RETURNING entity_id`,
    )) as [[number]];
    await conn.run(
      `INSERT INTO ecdysis_identification (record_id, determination_id, occurrence_id, entered_at, loaded_at)
       SELECT 'id-3', ${h2}, occurrence_id, entered_at, loaded_at FROM ecdysis_identification WHERE record_id = 'id-2'`,
    );
    expect(await load(dir)).toMatchObject({ merged: 0, mergeSkipped: 2 });
    expect(await events()).toBe(3);
  });

  test("a merge cut short after the first transaction is finished by the next load, which never adopts the leftover", async () => {
    const { dir, o, h } = await doubled();
    // What the first transaction leaves: the record of the merge, and the recordID moved; the determination still there.
    await conn.run(
      `INSERT INTO determination_merged SELECT ${h}, ${o}, 'id-2', specimen_id, animal_id, qualifier, verbatim_identification, sex, caste, determiner_id,
              determiner_name, is_expert, channel, determined_on, determined_on_precision, recorded_at, notes, now()
       FROM determination WHERE entity_id = ${h}`,
    );
    await conn.run(`UPDATE ecdysis_identification SET determination_id = ${o} WHERE record_id = 'id-2'`);
    expect(await events()).toBe(2);
    expect(await load(dir)).toMatchObject({ merged: 0, loaded: 0 });
    expect(await events()).toBe(1);
    expect(await count(`SELECT count(*) FROM determination WHERE entity_id = ${h}`)).toBe(0);
    expect(await pointsAt("id-2")).toBe(o);
  });

  test("a copy that states a sex the history row does not is still merged (the common shape in production)", async () => {
    const { dir, o, h } = await doubled();
    await conn.run(`UPDATE determination SET sex = 'female' WHERE entity_id = ${o}`);
    expect(await load(dir)).toMatchObject({ merged: 1 });
    expect(await events()).toBe(1);
    expect(await pointsAt("id-2")).toBe(o);
    expect(await count(`SELECT count(*) FROM determination WHERE entity_id = ${h}`)).toBe(0);
  });

  test("a later row by another determiner with the same name keeps the pair as it is, whether it is stored or only in the archive", async () => {
    const later = "Sam A. Staff,2025,cf. cooleyi,Lasioglossum,0,Lasioglossum,,id-3,2026-01-10 09:00:00\n";
    const { dir } = await doubled(SAME + later);
    expect(await load(dir)).toMatchObject({ merged: 0 });
    // Stored only: this archive no longer holds the later row.
    expect(await load(await archive(SAME))).toMatchObject({ merged: 0 });
    expect(await pointsAt("id-2")).not.toBe(await pointsAt(await copyKey()));
  });

  test("a later archive row whose name the tree lacks, which is never stored, keeps the pair as it is", async () => {
    const { dir } = await doubled(SAME + "Ellen Expert,2025,,Osmia nosuchbee,0,Osmia,,id-u,2026-01-10 09:00:00\n");
    expect(await load(dir)).toMatchObject({ merged: 0 });
    expect(await events()).toBe(3);
  });

  test("a row Ecdysis entered after the doubling load does not keep the pair as it is, and loads as usual", async () => {
    const { dir, o, h } = await doubled();
    // The doubling load was on 10 November 2026, which is when the copy was recorded; Y was entered on the 20th.
    await conn.run(`UPDATE determination SET recorded_at = TIMESTAMPTZ '2026-11-10 12:00:00+00' WHERE entity_id = ${o}`);
    const later = await archive(SAME + "Sam A. Staff,2026,,Bombus vosnesenskii,0,Bombus,,id-y,2026-11-20 09:00:00\n");
    expect(await load(later)).toMatchObject({ merged: 1, loaded: 1 });
    expect(await pointsAt("id-2")).toBe(o);
    expect(await count(`SELECT count(*) FROM determination WHERE entity_id = ${h}`)).toBe(0);
    expect(await events()).toBe(2);
  });

  test("a pair whose occurrence is not in the archive, or in a flat export, is left alone", async () => {
    const { dir } = await doubled();
    const other = await mkdtemp(join(tmpdir(), "beeline-ecdysis-"));
    await writeFile(
      join(other, "occurrences.csv"),
      "id,institutionCode,collectionCode,catalogNumber,recordID,scientificName,identifiedBy,dateIdentified,identificationQualifier,identificationRemarks,modified\n" +
        "201,WSUC,WSDA,WSDA_2303967,occ-z,Bombus vosnesenskii,Sam A. Staff,2026,,,2026-05-29 18:09:59\n",
    );
    await writeFile(
      join(other, "identifications.csv"),
      "coreid,identifiedBy,dateIdentified,identificationQualifier,scientificName,identificationIsCurrent,genus,identificationRemarks,recordID,modified\n",
    );
    expect(await load(other)).toMatchObject({ merged: 0, mergeSkipped: 0 });
    const flat = join(other, "export.csv");
    await writeFile(
      flat,
      "id,catalogNumber,recordID,scientificName,identifiedBy,dateIdentified,identificationQualifier,identificationRemarks,modified\n" +
        "200,WSDA_2303966,occ-n,Lasioglossum,Ellen Expert,2025,cf. cooleyi,,2026-05-29 18:09:00\n",
    );
    expect(await load(flat)).toMatchObject({ merged: 0 });
    expect(await events()).toBe(2);
    // Its own archive then repairs it.
    expect(await load(dir)).toMatchObject({ merged: 1 });
  });

  test("a volunteer's determination of another name between the two leaves the pair, and is counted", async () => {
    const { dir } = await doubled();
    await conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification, determiner_name, recorded_at)
       SELECT ${a}, entity_id, true, 'worksheet_import', 'Bombus vosnesenskii', 'Sam A. Staff', TIMESTAMPTZ '2026-02-01 00:00:00+00'
       FROM animal WHERE scientific_name = 'Bombus vosnesenskii'`,
    );
    expect(await load(dir)).toMatchObject({ merged: 0, mergeSkipped: 1 });
    expect(await events()).toBe(2);
  });

  test("a matching history row followed by a placeholder is still one determination", async () => {
    const dir = await archive(
      "Ellen Expert,2025,cf. cooleyi,Lasioglossum,0,Lasioglossum,,id-1,2026-01-10 09:00:00\n" +
        "unknown,s.d.,,undetermined,0,,,id-p,2026-02-01 09:00:00\n",
    );
    await load(dir);
    expect(await events()).toBe(1);
  });

  test("another connection's read transaction, open across the commit, does not hold the delete back (DuckDB's answer)", async () => {
    const { dir, h } = await doubled();
    const other = await instance.connect();
    await other.run("BEGIN TRANSACTION");
    await other.run("SELECT count(*) FROM determination");
    let result;
    try {
      result = await load(dir);
    } finally {
      await other.run("ROLLBACK");
      other.closeSync();
    }
    expect(result).toMatchObject({ merged: 1, mergePending: 0 });
    expect(await count(`SELECT count(*) FROM determination WHERE entity_id = ${h}`)).toBe(0);
  });

  test("a delete that fails is logged and left, and the load still succeeds; the next load finishes it", async () => {
    // DuckDB did not refuse the delete with another connection's read transaction, uncommitted change to the row, or
    // uncommitted row naming it open, so the failure is made by wrapping the connection.
    const { dir, h } = await doubled();
    const failing = new Proxy(conn, {
      get(target, prop, receiver) {
        if (prop !== "run") return Reflect.get(target, prop, receiver);
        return (sql: string, ...rest: unknown[]) =>
          /^\s*DELETE FROM determination\b/.test(sql) ? Promise.reject(new Error("conflict")) : (target.run as (...a: unknown[]) => unknown)(sql, ...rest);
      },
    });
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((m: string) => void errors.push(String(m)));
    let result;
    try {
      result = await loadEcdysis(failing, { path: dir, catalogPrefix: "WSDA_", determinerAliases: ALIASES });
    } finally {
      spy.mockRestore();
    }
    expect(result).toMatchObject({ merged: 1, mergePending: 1 });
    expect(errors.join("\n")).toContain(`could not delete merged determination ${h}`);
    expect(await pointsAt("id-2")).toBe(await pointsAt(await copyKey()));
    expect(await load(dir)).toMatchObject({ merged: 0, mergePending: 0 });
    expect(await events()).toBe(1);
  });

  test("a sweep leaves a determination that is no longer the row that was saved, or whose kept one is gone", async () => {
    const { dir, o, h } = await doubled();
    await conn.run(
      `INSERT INTO determination_merged SELECT ${h}, ${o}, 'id-2', specimen_id, animal_id, qualifier, verbatim_identification, sex, caste, determiner_id,
              determiner_name, is_expert, channel, determined_on, determined_on_precision, recorded_at + INTERVAL 1 DAY, notes, now()
       FROM determination WHERE entity_id = ${h}`,
    );
    await conn.run(`UPDATE ecdysis_identification SET determination_id = ${o} WHERE record_id = 'id-2'`);
    const result = await load(dir);
    expect(await count(`SELECT count(*) FROM determination WHERE entity_id = ${h}`)).toBe(1);
    expect(result.mergePending).toBe(1);
  });

  test("DuckDB refuses to delete the determination in the transaction that moved its recordID, which is why the delete comes after", async () => {
    const { o, h } = await doubled();
    await conn.run("BEGIN TRANSACTION");
    try {
      await conn.run(`UPDATE ecdysis_identification SET determination_id = ${o} WHERE record_id = 'id-2'`);
      await expect(conn.run(`DELETE FROM determination WHERE entity_id = ${h}`)).rejects.toThrow();
    } finally {
      await conn.run("ROLLBACK");
    }
  });

  test("the only foreign keys to determination are ecdysis_identification's and worksheet_determination's", async () => {
    // The repair deletes a determination once these two no longer name it. A table that gains a foreign key to
    // determination has to be added to finishMerges and to findDuplicatePairs (src/load-ecdysis.ts) first.
    const tables = (
      await rows(conn, `SELECT DISTINCT table_name FROM duckdb_constraints() WHERE constraint_type = 'FOREIGN KEY' AND referenced_table = 'determination' ORDER BY 1`)
    ).map((r) => String(r[0]));
    expect(tables).toEqual(["ecdysis_identification", "worksheet_determination"]);
  });
});
