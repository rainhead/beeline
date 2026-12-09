import type { DuckDBConnection } from "@duckdb/node-api";
import { DuckDBInstance } from "@duckdb/node-api";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFrozenLog } from "./helpers.js";
import { SAMPLE_STATE_SQL, STORE_IDENTITY_SQL, type SampleChange, type SampleChangeSource } from "../src/sample-change.js";
import { beforeAll, describe, expect, test } from "vitest";
import { compareLegacyExport, DEFAULT_RULINGS, DIFFERENCE_KIND_SQL, namesSpecies, seasonDate, writeDifferences } from "../src/compare-legacy-export.js";
import { parseRulings, readRulings, RULING_COLUMNS, rulingProblem, type Ruling } from "../src/legacy-export-rulings.js";
import { writeLegacyExport } from "../src/legacy-export.js";
import { matchAndFileAnimals } from "../src/load-ecdysis-taxonomy.js";
import { promotedStore } from "./promoted-store.js";

describe("the date a record's season is judged on", () => {
  // The first day, as a sample is judged on date_start: a trap set in
  // December and emptied in January is December's season. The last day only
  // where the first does not parse. Roman months are the legacy file's own
  // (2022-VI-26/2022-VII-29 in the corpus).
  test.each([
    [["2025", "XII", "28", "2026", "I", "3"], "2025-12-28"],
    [["2026", "2", "20", "", "", ""], "2026-02-20"],
    [["2022", "VI", "26", "2022", "VII", "29"], "2022-06-26"],
    [["", "", "", "2026", "III", "5"], "2026-03-05"],
  ])("%j is judged on %s", async ([year, month, day, year2, month2, day2], expected) => {
    const conn = await (await DuckDBInstance.create(":memory:")).connect();
    const reader = await conn.runAndReadAll(
      `SELECT strftime(${seasonDate("t")}, '%Y-%m-%d') FROM (SELECT '${year}' AS "year", '${month}' AS "month", '${day}' AS "day",
              '${year2}' AS "year2", '${month2}' AS "month2", '${day2}' AS "day2") t`,
    );
    expect(reader.getRows()[0]![0]).toBe(expected);
    conn.closeSync();
  });
});

describe("the kind of a difference", () => {
  // Every pair but the two marked synthetic is lifted from the dev store's
  // comparison against the 2026-09-28 pull: (column, as exported, as the legacy record has it).
  const cases: [string, string, string, string][] = [
    ["phylum", "Arthropoda", "", "filled"],
    ["subgenus", "", "Lasioglossum (Dialictus)", "blanked"],
    ["locality", "Mary's  Peak", "Mary's Peak", "whitespace"], // synthetic
    ["sex", "male", "Male", "case"],
    ["coordinateUncertaintyInMeters", "10", "10.0", "number_form"], // synthetic
    ["month", "6", "VI", "date_form"],
    ["verbatimEventDate", "2022-6-26/2022-7-29", "2022-VI-26/2022-VII-29", "date_form"],
    ["verbatimEventDate", "5/17/2018", "2018-5-17/2018-5-17", "date_form"],
    ["verbatimEventDate", "8/25/2024", "VIII/25/2024", "date_form"], // from the sandbox, 2026-10-04
    ["verbatimEventDate", "2020-4-28/2020-4-29", "2020-4-28/2020-4-28", "changed"],
    ["country", "CA", "CAN", "country_code"],
    ["country", "USA", "CAN", "changed"],
    ["subgenus", "Lasioglossum (Dialictus)", "Dialictus", "subgenus_form"],
    ["genus", "Lasioglossum", "Lasioglossum (Dialictus)", "subgenus_form"],
    ["scientificName", "Halictus ligatus", "Halictus ligatus Say, 1837", "authorship"],
    ["scientificName", "Lasioglossum titusi", "Lasioglossum titusi (Crawford, 1902)", "authorship"],
    // Synthetic: a genus is not the authorship of the species it was, subgenus and all.
    ["scientificName", "Bombus", "Bombus (Pyrobombus) mixtus Cresson, 1878", "changed"],
    ["locality", "", " ", "whitespace"], // synthetic: a value of nothing but a space
    // In the shapes of the sandbox's comparison against the 2026-10-04 pull, names invented.
    ["firstNameInitial", "S.", "S", "initial_form"],
    ["firstNameInitial", "A.", "AC", "changed"],
    ["recordedBy", "Mary Ann Collector", "MaryAnn Collector", "name_spelling"],
    ["firstName", "Ada | Bea", "Ada and Bea", "collector_list_form"],
    ["firstNameInitial", "S. | S.", "S./S.", "collector_list_form"],
    ["lastName", "Collector | Trapper", "Collector&Trapper", "collector_list_form"],
    ["lastName", "Collector | Collector", "Collector", "collector_list_form"],
    ["lastName", "Collector | Trapper | Helper | Other", "Collector| Trapper | Helper | Other", "collector_list_form"],
    ["recordedBy", "Ada Collector | Bea Trapper", "Ada Collector", "collector_added"],
    ["firstName", "Bea | Ada", "Ada | Bea", "changed"],
    ["lastName", "Anderson", "Anders", "changed"], // synthetic: 'and' inside a name splits nothing
    ["scientificName", "Melissodes", "Melissodes sp.1", "morphospecies"],
    ["scientificName", "Lasioglossum (Dialictus)", "Lasioglossum  sp.1", "morphospecies"],
    ["scientificName", "Melissodes microstictus", "Melissodes sp.1", "changed"], // synthetic: a species is not the morphospecies
    ["firstName", "Ada | Bea", "Ada And Bea", "collector_list_form"], // synthetic
    ["verbatimElevation", "61", "65", "changed"],
    ["stateProvince", "WA", "OR", "changed"],
  ];

  test.each(cases)("%s: '%s' exported against '%s' is %s", async (column, exported, legacy, kind) => {
    const conn = await (await DuckDBInstance.create(":memory:")).connect();
    const lit = (s: string) => `'${s.replaceAll("'", "''")}'`;
    const reader = await conn.runAndReadAll(
      `SELECT ${DIFFERENCE_KIND_SQL} FROM (SELECT ${lit(column)} AS "column", ${lit(exported)} AS exported, ${lit(legacy)} AS legacy)`,
    );
    expect(reader.getRows()[0]![0]).toBe(kind);
    conn.closeSync();
  });
});

describe("whether an identification names a species", () => {
  // (epithet column, full name, names a species?): the old Beeline's shapes.
  const cases: [string, string, boolean][] = [
    ["", "Lasioglossum nr. tenax", true],
    ["", "Andrena (Melandrena) nivalis", true],
    ["", "Halictus ligatus Say, 1837", true],
    ["ligatus", "", true],
    ["", "Bombus", false],
    ["", "Melissodes sp.1", false],
    ["", "Andrena sp.", false],
    ["", "Bombus indet.", false],
    ["", "Not a bee", false],
    ["sp.", "Andrena sp.", false],
  ];
  test.each(cases)("epithet '%s', name '%s': %s", async (epithet, name, species) => {
    const conn = await (await DuckDBInstance.create(":memory:")).connect();
    const lit = (x: string) => `'${x.replaceAll("'", "''")}'`;
    const reader = await conn.runAndReadAll(`SELECT ${namesSpecies("e", "n")} FROM (SELECT ${lit(epithet)} AS e, ${lit(name)} AS n)`);
    expect(reader.getRows()[0]![0]).toBe(species);
    conn.closeSync();
  });
});

describe("the rulings file", () => {
  const header = RULING_COLUMNS.join(",");
  const row = (o: Partial<Ruling> = {}) =>
    RULING_COLUMNS.map((c) => ({ field_number: "", column: "sex", kind: "case", outcome: "expected", reason: "normalised",
                                 source: "beeline-6q8", decided_by: "P. Abrahamsen", decided_on: "2026-10-04", ...o })[c]).join(",");

  test("reads a well-formed ruling", () => {
    expect(parseRulings(`${header}\n${row()}\n`, "t")).toEqual([
      { field_number: "", column: "sex", kind: "case", outcome: "expected", reason: "normalised",
        source: "beeline-6q8", decided_by: "P. Abrahamsen", decided_on: "2026-10-04" },
    ]);
  });

  test.each([
    [{ column: "sexx" }, "neither an exported column"],
    [{ kind: "capitals" }, "not a kind of difference"],
    [{ outcome: "fine" }, "outcome 'fine'"],
    [{ reason: "" }, "says why"],
    [{ source: "" }, "where the call was made"],
    [{ decided_by: "" }, "who decided"],
    [{ decided_on: "4 Oct" }, "not a date"],
  ] as [Partial<Ruling>, string][])("refuses %o", (o, message) => {
    expect(() => parseRulings(`${header}\n${row(o)}\n`, "t")).toThrow(message);
  });

  test("accepts any promotion finding as a record kind", () => {
    expect(parseRulings(`${header}\n${row({ column: "(record)", kind: "duplicate_specimen" })}\n`, "t")).toHaveLength(1);
  });

  test("refuses the same column, kind and record ruled on twice", () => {
    expect(() => parseRulings(`${header}\n${row()}\n${row({ reason: "again" })}\n`, "t")).toThrow("twice");
  });

  test("the checked-in rulings are all well formed", async () => {
    // Written by hand, so a typo would otherwise surface only on the next comparison.
    expect((await readRulings(new URL("../ingest/legacy-export-rulings.csv", import.meta.url).pathname)).length).toBeGreaterThan(0);
  });
});

describe("comparing against rulings", () => {
  let conn: DuckDBConnection;
  let exportPath: string;
  let dir: string;
  let numbers: string[];

  // Differences are planted by editing staging after the export is written:
  // one record's method recapitalised, another's taxonomic notes filled, and
  // a third record dropped from staging, so the export holds it alone. Not
  // the sex, whose capitals are the sex and caste vocabulary's to explain.
  beforeAll(async () => {
    ({ conn } = await promotedStore("occurrences"));
    dir = await mkdtemp(join(tmpdir(), "compare-legacy-"));
    exportPath = join(dir, "occurrences.csv");
    await writeLegacyExport(conn, exportPath);
    numbers = ((await conn.runAndReadAll(
      `SELECT "fieldNumber" FROM legacy_occurrence WHERE "samplingProtocol" <> '' AND "fieldNumber" <> '' ORDER BY 1 LIMIT 1`,
    )).getRows() as [string][]).map(([n]) => n);
    const other = ((await conn.runAndReadAll(
      `SELECT "fieldNumber" FROM legacy_occurrence WHERE "fieldNumber" <> '' AND "fieldNumber" <> '${numbers[0]}' ORDER BY 1 DESC LIMIT 2`,
    )).getRows() as [string][]).map(([n]) => n);
    numbers.push(...other);
    await conn.run(`UPDATE legacy_occurrence SET "samplingProtocol" = upper("samplingProtocol") WHERE "fieldNumber" = '${numbers[0]}'`);
    await conn.run(`UPDATE legacy_occurrence SET "taxonomicNotes" = 'planted' WHERE "fieldNumber" = '${numbers.at(-2)}'`);
    await conn.run(`DELETE FROM legacy_occurrence WHERE "fieldNumber" = '${numbers.at(-1)}'`);
  });

  const ruling = (o: Partial<Ruling>): Ruling => ({
    field_number: "", column: "samplingProtocol", kind: "", outcome: "expected", reason: "test", source: "test",
    decided_by: "test", decided_on: "2026-10-04", ...o,
  });

  /** Every difference the comparison reports unexplained, as `number column kind`. */
  async function unexplained(rulings: Ruling[]): Promise<string[]> {
    await compareLegacyExport(conn, exportPath, rulings);
    const path = join(dir, `differences-${Math.random()}.csv`);
    await writeDifferences(conn, rulings, path);
    const rows = (await conn.runAndReadAll(
      `SELECT field_number, "column", kind FROM read_csv('${path}', header = true, all_varchar = true)
       WHERE coalesce(outcome, '') = '' ORDER BY ALL`,
    )).getRows() as [string, string, string][];
    return rows.map((r) => r.join(" "));
  }

  test("finds each planted difference, with its kind", async () => {
    const found = await unexplained([]);
    expect(found).toContain(`${numbers[0]} samplingProtocol case`);
    expect(found).toContain(`${numbers.at(-2)} taxonomicNotes blanked`);
    expect(found).toContain(`${numbers.at(-1)} (record) not_in_legacy`);
  });

  test("a ruling explains exactly the differences it names and nothing else", async () => {
    const before = await unexplained([]);
    const after = await unexplained([ruling({ field_number: numbers[0]!, kind: "case" })]);
    expect(before.filter((d) => !after.includes(d))).toEqual([`${numbers[0]} samplingProtocol case`]);
    expect(after.filter((d) => !before.includes(d))).toEqual([]);
  });

  test("the most specific ruling is the one that explains", async () => {
    const rulings = [ruling({ outcome: "expected" }), ruling({ field_number: numbers[0]!, outcome: "beeline-wrong" })];
    const r = await compareLegacyExport(conn, exportPath, rulings);
    expect(r.rulings.map((x) => [x.ruling.outcome, x.active + x.settled])).toEqual([["expected", 0], ["beeline-wrong", 1]]);
  });

  test("a ruling with no column covers its kind in every column, below a ruling naming the column", async () => {
    const before = await unexplained([]);
    const after = await unexplained([ruling({ column: "", kind: "case" })]);
    expect(before.filter((d) => !after.includes(d))).toContain(`${numbers[0]} samplingProtocol case`);
    const r = await compareLegacyExport(conn, exportPath, [
      ruling({ column: "", kind: "case", outcome: "expected" }),
      ruling({ kind: "case", outcome: "beeline-wrong" }),
    ]);
    expect(r.rulings.map((x) => [x.ruling.column, x.ruling.outcome, x.active + x.settled])).toEqual([
      ["", "expected", expect.any(Number)],
      ["samplingProtocol", "beeline-wrong", 1],
    ]);
    expect(rulingProblem(ruling({ column: "", kind: "" }))).toContain("must name a kind");
  });

  test("a beeline-wrong ruling that matches nothing is retired, any other matches nothing", async () => {
    const r = await compareLegacyExport(conn, exportPath, [
      ruling({ column: "caste", outcome: "beeline-wrong" }),
      ruling({ column: "caste", kind: "changed", outcome: "expected" }),
      ruling({ kind: "case", outcome: "beeline-wrong" }),
    ]);
    expect(r.rulings.map((x) => x.status)).toEqual(["retired", "matches-nothing", "explains"]);
  });

  test("every kind is counted in records, under its outcome, with a record to look at", async () => {
    const r = await compareLegacyExport(conn, exportPath, [ruling({ kind: "case", outcome: "expected" })]);
    const byKind = (kind: string, outcome: string) => r.kinds.find((k) => k.kind === kind && k.outcome === outcome);
    // The recapitalised method: one record, explained, quoted with its number.
    const method = byKind("case", "expected")!;
    expect(method.active + method.settled).toBe(1);
    expect(method.columns).toEqual(["samplingProtocol"]);
    expect(method.examples).toEqual([
      { column: "samplingProtocol", exported: expect.any(String), legacy: expect.any(String), n: 1, fieldNumber: numbers[0] },
    ]);
    expect(method.fieldNumbers).toEqual([numbers[0]]);
    expect(byKind("case", "unexplained")?.columns ?? []).not.toContain("samplingProtocol");
    // The record dropped from staging: a record kind quotes no pair, only the number.
    const dropped = byKind("not_in_legacy", "unexplained")!;
    expect(dropped.columns).toEqual(["(record)"]);
    expect(dropped.examples).toEqual([]);
    expect(dropped.fieldNumbers).toEqual([numbers.at(-1)]);
    // Unexplained first, then by outcome, largest first within each.
    const order = r.kinds.map((k) => k.outcome);
    expect(order.indexOf("unexplained")).toBe(0);
    expect(order.lastIndexOf("unexplained")).toBeLessThan(order.indexOf("expected"));
  });

  test("the same staging and export give the same answer", async () => {
    const a = await compareLegacyExport(conn, exportPath, []);
    const b = await compareLegacyExport(conn, exportPath, []);
    expect(b).toEqual(a);
    expect(a.reference.fingerprint).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("what the store knows about a difference", () => {
  let conn: DuckDBConnection;
  let dir: string;
  let exportPath: string;

  // Synthetic, in the shapes found on the sandbox: a collector the old system
  // misspelled, a login renamed on iNaturalist, and a sample whose legacy rows
  // named different places.
  beforeAll(async () => {
    ({ conn } = await promotedStore("occurrences"));
    // An expert identification the legacy system never received, as Ecdysis brings.
    await conn.run(`INSERT INTO determination (specimen_id, animal_id, verbatim_identification, is_expert, channel)
      SELECT sp.entity_id, a.entity_id, 'Bombus vosnesenskii', true, 'ecdysis_import'
      FROM specimen sp, animal a WHERE sp.field_number = '25000005' AND a.scientific_name = 'Bombus vosnesenskii'`);
    // A label name in the register's initials form, as one collector's J.M.
    await conn.run(`UPDATE person SET label_name = 'A.D. Collector' WHERE display_name = 'Ada Collector'`);
    // A point staff set on the sample of 25000002 (beeline-kgyd.4.2), whose county went with it: the export
    // writes the sample's county, the old record has its own.
    await conn.run(`UPDATE sample SET county = 'LinnCo'
      WHERE entity_id = (SELECT sample_id FROM specimen WHERE field_number = '25000002')`);
    await conn.run(`INSERT INTO sample_location_override (sample_id, latitude, longitude)
      SELECT l.sample_id, l.latitude, l.longitude FROM sample_location l JOIN specimen sp ON sp.sample_id = l.sample_id WHERE sp.field_number = '25000002'`);
    dir = await mkdtemp(join(tmpdir(), "compare-store-"));
    exportPath = join(dir, "occurrences.csv");
    await writeLegacyExport(conn, exportPath);
    await conn.run(`INSERT INTO legacy_collector_alias (alias, person, basis) VALUES ('Ada Colector', 'Ada Collector', 'test')`);
    // The misspelling, in the name and the part it spells.
    await conn.run(`UPDATE legacy_occurrence SET "recordedBy" = 'Ada Colector', "lastName" = 'Colector' WHERE "fieldNumber" = '25000001'`);
    // The same misspelling, and a first name wrong some other way besides.
    await conn.run(`UPDATE legacy_occurrence SET "recordedBy" = 'Ada Colector', "firstName" = 'Adda', "lastName" = 'Colector' WHERE "fieldNumber" = '25000003'`);
    await conn.run(`UPDATE legacy_occurrence SET "userLogin" = 'an_old_login' WHERE "fieldNumber" = '25000002'`);
    await conn.run(`UPDATE legacy_occurrence SET "userId" = '1', "userLogin" = 'someone_else' WHERE "fieldNumber" = '25000005'`);
    // A sample whose rows disagreed between what Beeline wrote and 'There'.
    await conn.run(
      `INSERT INTO sample_promotion_finding (sample_id, rule_name, details)
       SELECT s.entity_id, 'within_sample_disagreement', concat('locality: ', s.locality, ' | There')
       FROM specimen sp JOIN sample s ON s.entity_id = sp.sample_id WHERE sp.field_number = '25000003'`,
    );
    await conn.run(`UPDATE legacy_occurrence SET locality = 'There' WHERE "fieldNumber" = '25000003'`);
    // One whose rows disagreed between two other values: what Beeline wrote is not the merge's doing.
    await conn.run(
      `INSERT INTO sample_promotion_finding (sample_id, rule_name, details)
       SELECT sample_id, 'within_sample_disagreement', 'locality: Here | Somewhere else' FROM specimen WHERE field_number = '25000002'`,
    );
    await conn.run(`UPDATE legacy_occurrence SET locality = 'Somewhere else' WHERE "fieldNumber" = '25000002'`);
    // Misspelt names the alias file corrects, a genus and a species, and one it does not.
    await conn.run(`INSERT INTO legacy_taxon_alias (rank, alias, name, basis) VALUES
      ('genus', 'Bommbus', 'Bombus', 'test'), ('species', 'Bombus vosnesenski', 'Bombus vosnesenskii', 'test')`);
    await conn.run(`UPDATE legacy_occurrence SET "genusVolDet" = 'Bommbus' WHERE "fieldNumber" = '25000002'`);
    await conn.run(`UPDATE legacy_occurrence SET "specificEpithet" = 'vosnesenski' WHERE "fieldNumber" = '25000001'`);
    await conn.run(`UPDATE legacy_occurrence SET "genusVolDet" = 'Bumbus' WHERE "fieldNumber" = '25000005'`);
    // A genus column holding only the subgenus, as '(Peponapis)' does on the sandbox.
    await conn.run(`INSERT INTO animal (parent_id, rank, scientific_name)
      SELECT entity_id, 'subgenus', 'Lasioglossum (Dialictus)' FROM animal WHERE rank = 'genus' AND scientific_name = 'Lasioglossum'
        AND NOT EXISTS (SELECT 1 FROM animal WHERE scientific_name = 'Lasioglossum (Dialictus)')`);
    await conn.run(`UPDATE legacy_occurrence SET genus = '(Dialictus)' WHERE "fieldNumber" = '25000009'`);
    // An initial taken from the family name, as the sandbox's T. for an A.
    await conn.run(`UPDATE legacy_occurrence SET "firstNameInitial" = 'T.' WHERE "fieldNumber" = '25000002'`);
    // A staff correction to the place, as Caledon's on the sandbox: the row as
    // staged says one thing, the correction what Beeline wrote.
    await conn.run(`UPDATE legacy_occurrence SET locality = 'Kennedy Rd.' WHERE "fieldNumber" = '25000005'`);
    await conn.run(`INSERT INTO legacy_correction (_id, field, base_value, new_value, author, reason)
      SELECT o._id, 'locality', 'Kennedy Rd.', s.locality, 'test', 'test'
      FROM legacy_occurrence o JOIN specimen sp ON sp.field_number = o."fieldNumber" JOIN sample s ON s.entity_id = sp.sample_id
      WHERE o."fieldNumber" = '25000005'`);
    // And a correction elsewhere whose value is what 25000003 exports: it
    // explains 25000005's difference, never 25000003's.
    await conn.run(`UPDATE legacy_occurrence SET "stateProvince" = 'Wrong' WHERE "fieldNumber" = '25000003'`);
    await conn.run(`UPDATE legacy_occurrence SET "stateProvince" = 'Also wrong' WHERE "fieldNumber" = '25000005'`);
    await conn.run(`INSERT INTO legacy_correction (_id, field, base_value, new_value, author, reason)
      SELECT o._id, 'stateProvince', 'Also wrong', (SELECT s.state_province FROM specimen sp JOIN sample s ON s.entity_id = sp.sample_id
                                             WHERE sp.field_number = '25000003'), 'test', 'test'
      FROM legacy_occurrence o WHERE o."fieldNumber" = '25000005'`);
    // A record whose recordedBy lists its pair the other way round from its own
    // name columns, as 1,362 of one household pair's do.
    await conn.run(`UPDATE legacy_occurrence SET "recordedBy" = 'Ada Collector | Bea Trapper' WHERE "fieldNumber" = '25000005'`);
    // A one-day collection written as a range ending on its start, as the 2018 records are.
    await conn.run(`UPDATE legacy_occurrence SET year2 = "year", month2 = "month", day2 = "day" WHERE "fieldNumber" = '25000001'`);
    // A stand-in the legacy record printed 10 km from the true point Beeline
    // now holds, on an obscured observation (beeline-b34); and the same
    // distance on an observation nothing hides, which is not a stand-in.
    const point = async (fieldNumber: string, inatId: number, geoprivacy: string | null) => {
      await conn.run(`INSERT INTO observation_field (inat_id, geoprivacy) VALUES (${inatId}, ${geoprivacy === null ? "NULL" : `'${geoprivacy}'`})`);
      await conn.run(`UPDATE sample SET inat_observation_id = '${inatId}'
        WHERE entity_id = (SELECT sample_id FROM specimen WHERE field_number = '${fieldNumber}')`);
      await conn.run(`UPDATE sample_location SET source = 'inat_trusted'
        WHERE sample_id = (SELECT sample_id FROM specimen WHERE field_number = '${fieldNumber}')`);
      await conn.run(`UPDATE legacy_occurrence SET "decimalLatitude" = printf('%.4f', try_cast("decimalLatitude" AS DOUBLE) + 0.09)
        WHERE "fieldNumber" = '${fieldNumber}'`);
    };
    await point("25000002", 9002, "obscured");
    await point("25000005", 9005, null);
  });

  test("labels each difference the store can account for, and leaves the rest as changed", async () => {
    await compareLegacyExport(conn, exportPath, []);
    const path = join(dir, "differences.csv");
    await writeDifferences(conn, [], path);
    const kinds = (await conn.runAndReadAll(
      `SELECT field_number, "column", kind FROM read_csv('${path}', header = true, all_varchar = true)
       WHERE (field_number IN ('25000001', '25000003') AND "column" IN ('recordedBy', 'firstName', 'lastName'))
          OR (field_number IN ('25000002', '25000005') AND "column" = 'userLogin')
          OR (field_number IN ('25000002', '25000003') AND "column" = 'locality')
          OR (field_number IN ('25000001', '25000002', '25000005') AND "column" IN ('genusVolDet', 'specificEpithet'))
          OR (field_number = '25000009' AND "column" = 'genus')
          OR (field_number = '25000001' AND "column" = 'day2')
          OR (field_number = '25000005' AND "column" IN ('scientificName', 'locality', 'recordedBy'))
          OR (field_number IN ('25000002', '25000009') AND "column" = 'firstNameInitial')
          OR (field_number = '25000003' AND "column" = 'stateProvince')
          OR (field_number IN ('25000002', '25000005') AND "column" = 'decimalLatitude')
          OR (field_number = '25000002' AND "column" = 'county')
       ORDER BY 1, 2`,
    )).getRows();
    expect(kinds).toEqual([
      ["25000001", "day2", "one_day_range"],
      ["25000001", "lastName", "collector_alias"],
      ["25000001", "recordedBy", "collector_alias"],
      ["25000001", "specificEpithet", "taxon_alias"],
      ["25000002", "county", "staff_point"],
      ["25000002", "decimalLatitude", "standin_replaced"],
      ["25000002", "firstNameInitial", "initial_from_surname"],
      ["25000002", "genusVolDet", "taxon_alias"],
      ["25000002", "locality", "changed"], // Beeline wrote neither of the values the rows disagreed between
      ["25000002", "userLogin", "login_renamed"],
      // The parts no longer spell the misspelled name, so the alias explains neither.
      ["25000003", "firstName", "changed"],
      ["25000003", "lastName", "changed"],
      ["25000003", "locality", "sample_disagreement"],
      ["25000003", "recordedBy", "collector_alias"],
      ["25000003", "stateProvince", "changed"], // another record's correction is not this one's
      ["25000005", "decimalLatitude", "changed"], // nothing was hidden, so nothing stood in for it
      ["25000005", "genusVolDet", "changed"], // a misspelling nobody has curated
      ["25000005", "locality", "staff_correction"],
      ["25000005", "recordedBy", "collector_order_contradicted"],
      ["25000005", "scientificName", "newer_determination"],
      ["25000005", "specificEpithet", "newer_determination"],
      ["25000005", "userLogin", "changed"], // another user id: not a rename
      ["25000009", "firstNameInitial", "label_name"],
      ["25000009", "genus", "subgenus_form"],
    ]);
  });
});

describe("identifications, sex and caste, and reprints (beeline-eznn)", () => {
  let conn: DuckDBConnection;
  let dir: string;
  let exportPath: string;

  // Synthetic, in the shapes the production store showed on 2026-11-15:
  // an Ecdysis identification giving a sex the old record had otherwise
  // (2310599), a volunteer's identification from a worksheet, the old
  // Beeline's capitalised sex, and a label new Beeline printed again.
  beforeAll(async () => {
    ({ conn } = await promotedStore("occurrences"));
    await conn.run(`INSERT INTO determination (specimen_id, animal_id, verbatim_identification, sex, is_expert, channel)
      SELECT sp.entity_id, a.entity_id, 'Bombus vosnesenskii', 'female', true, 'ecdysis_import'
      FROM specimen sp, animal a WHERE sp.field_number = '25000005' AND a.scientific_name = 'Bombus vosnesenskii'`);
    await conn.run(`INSERT INTO determination (specimen_id, animal_id, verbatim_identification, sex, is_expert, channel)
      SELECT sp.entity_id, a.entity_id, 'Bombus', 'male', false, 'worksheet_import'
      FROM specimen sp, animal a WHERE sp.field_number = '25000002' AND a.scientific_name = 'Bombus'`);
    // Printed again in a run of new Beeline's, which minted no number for it.
    const [[staff]] = (await conn.runAndReadAll(`SELECT min(entity_id) FROM person`)).getRows() as [[number]];
    await conn.run(`INSERT INTO print_run (prepared_by, prepared_at, approved_by, approved_at, printed_by, printed_at)
      VALUES (${staff}, TIMESTAMP '2026-11-04 11:00:00', ${staff}, TIMESTAMP '2026-11-04 11:30:00', ${staff}, TIMESTAMP '2026-11-04 12:00:00')`);
    await conn.run(`INSERT INTO printed_label (print_run_id, specimen_id, sheet, cell, location_text, coordinates_text, date_text,
                                               collector_text, method_text, number_text, latitude, longitude, date_start, date_end)
      SELECT (SELECT max(entity_id) FROM print_run), sp.entity_id, 1, 0, 'here', '0 0', 'then', 'Ada', 'net', sp.field_number,
             0, 0, s.date_start, s.date_end
      FROM specimen sp JOIN sample s ON s.entity_id = sp.sample_id WHERE sp.field_number = '25000009'`);
    dir = await mkdtemp(join(tmpdir(), "compare-ident-"));
    exportPath = join(dir, "occurrences.csv");
    await writeLegacyExport(conn, exportPath);
    // The old records as they stood: a male where the expert now says female,
    // no volunteer identification, a capitalised sex, an older print date.
    await conn.run(`UPDATE legacy_occurrence SET sex = 'male' WHERE "fieldNumber" = '25000005'`);
    await conn.run(`UPDATE legacy_occurrence SET "genusVolDet" = '', "sexVolDet" = '' WHERE "fieldNumber" = '25000002'`);
    await conn.run(`UPDATE legacy_occurrence SET sex = upper(sex) WHERE "fieldNumber" = '25000001' AND sex <> ''`);
    await conn.run(`UPDATE legacy_occurrence SET "dateLabelPrint" = '11-Aug-25' WHERE "fieldNumber" = '25000009'`);
    // A range staff corrected to the one day it was (as on 25000003's
    // sample, collected on one day): the old record wrote an end the next
    // day, and the correction takes it away, so the export writes no end and
    // the date and days of the year as for one day.
    await conn.run(`UPDATE legacy_occurrence
      SET day2 = CAST(try_cast(day AS INTEGER) + 1 AS VARCHAR), month2 = month, year2 = year,
          "verbatimEventDate" = 'a range', "startDayofYear" = '1', "endDayofYear" = '2'
      WHERE "fieldNumber" = '25000003'`);
    await conn.run(`INSERT INTO legacy_correction (_id, field, base_value, new_value, author, reason)
      SELECT o._id, f.field, CASE f.field WHEN 'day2' THEN o.day2 WHEN 'month2' THEN o.month2 ELSE o.year2 END, '', 'test', 'one day'
      FROM legacy_occurrence o, (VALUES ('day2'), ('month2'), ('year2')) f(field) WHERE o."fieldNumber" = '25000003'`);
  });

  test("tells a newer identification, a reprint and a corrected date from a spelling of the old record's", async () => {
    await compareLegacyExport(conn, exportPath, []);
    const path = join(dir, "differences.csv");
    await writeDifferences(conn, [], path);
    const kinds = (await conn.runAndReadAll(
      `SELECT field_number, "column", kind FROM read_csv('${path}', header = true, all_varchar = true)
       WHERE (field_number = '25000005' AND "column" = 'sex')
          OR (field_number = '25000002' AND "column" IN ('genusVolDet', 'sexVolDet'))
          OR (field_number = '25000001' AND "column" = 'sex')
          OR (field_number = '25000009' AND "column" = 'dateLabelPrint')
          OR (field_number = '25000003' AND "column" IN ('day2', 'verbatimEventDate', 'startDayofYear', 'endDayofYear'))
       ORDER BY ALL`,
    )).getRows() as [string, string, string][];
    expect(kinds).toEqual([
      ["25000001", "sex", "sex_caste_vocabulary"],
      ["25000002", "genusVolDet", "newer_volunteer_determination"],
      ["25000002", "sexVolDet", "newer_volunteer_determination"],
      ["25000003", "day2", "staff_correction"],
      ["25000003", "endDayofYear", "staff_correction"],
      ["25000003", "startDayofYear", "staff_correction"],
      ["25000003", "verbatimEventDate", "staff_correction"],
      ["25000005", "sex", "newer_determination"],
      ["25000009", "dateLabelPrint", "reprinted"],
    ]);
  });

  test("calls an identification that lost a rank coarser, and leaves a taken-away value unexplained", async () => {
    // 25000009 was Lasioglossum nr. tenax; an expert's later identification
    // names only the genus. 25000003, which an expert's genus now names on the
    // old record, had a sex the export does not write: not the old default.
    // And 25000002's volunteer gave a caste the newest volunteer
    // identification takes away.
    await conn.run(`INSERT INTO determination (specimen_id, animal_id, verbatim_identification, is_expert, channel, recorded_at)
      SELECT sp.entity_id, a.entity_id, 'Lasioglossum', true, 'ecdysis_import', now() + INTERVAL 1 DAY
      FROM specimen sp, animal a WHERE sp.field_number = '25000009' AND a.scientific_name = 'Lasioglossum' AND a.rank = 'genus'`);
    const coarser = join(dir, "occurrences-coarser.csv");
    await writeLegacyExport(conn, coarser);
    await conn.run(`UPDATE legacy_occurrence SET genus = 'Bombus', sex = 'male' WHERE "fieldNumber" = '25000003'`);
    await conn.run(`UPDATE legacy_occurrence SET "casteVolDet" = 'worker' WHERE "fieldNumber" = '25000002'`);
    try {
      await compareLegacyExport(conn, coarser, []);
      const out = join(dir, "differences-coarser.csv");
      await writeDifferences(conn, [], out);
      const kinds = (await conn.runAndReadAll(
        `SELECT field_number, "column", kind FROM read_csv('${out}', header = true, all_varchar = true)
         WHERE (field_number = '25000009' AND "column" IN ('specificEpithet', 'scientificName'))
            OR (field_number = '25000003' AND "column" = 'sex')
            OR (field_number = '25000002' AND "column" = 'casteVolDet')
         ORDER BY ALL`,
      )).getRows() as [string, string, string][];
      expect(kinds).toEqual([
        ["25000002", "casteVolDet", "blanked"],
        ["25000003", "sex", "blanked"],
        // The old record wrote the species only in the full name, so only that column differs.
        ["25000009", "scientificName", "coarser_determination"],
      ]);
    } finally {
      await conn.run(`DELETE FROM determination WHERE channel = 'ecdysis_import' AND verbatim_identification = 'Lasioglossum'
                        AND specimen_id = (SELECT entity_id FROM specimen WHERE field_number = '25000009')`);
      await conn.run(`UPDATE legacy_occurrence SET genus = '', sex = '' WHERE "fieldNumber" = '25000003'`);
      await conn.run(`UPDATE legacy_occurrence SET "casteVolDet" = '' WHERE "fieldNumber" = '25000002'`);
    }
  });

  test("names what a newer identification lost, and the old default sex it no longer carries", async () => {
    // Planted on the old records after the export: 25000005's old
    // identification gave a subgenus the expert's newer one does not; and
    // 25000003, which nobody identified, had the old Beeline's default male,
    // which the export no longer carries.
    // The same genus as the newer identification's, so the subgenus is what it lost.
    await conn.run(`UPDATE legacy_occurrence SET genus = 'Bombus', subgenus = 'Pyrobombus' WHERE "fieldNumber" = '25000005'`);
    await conn.run(`UPDATE legacy_occurrence SET sex = 'male' WHERE "fieldNumber" = '25000003'`);
    try {
      await compareLegacyExport(conn, exportPath, []);
      const out = join(dir, "differences-loss.csv");
      await writeDifferences(conn, [], out);
      const kinds = (await conn.runAndReadAll(
        `SELECT field_number, "column", kind FROM read_csv('${out}', header = true, all_varchar = true)
         WHERE (field_number = '25000005' AND "column" = 'subgenus') OR (field_number = '25000003' AND "column" = 'sex')
         ORDER BY ALL`,
      )).getRows() as [string, string, string][];
      expect(kinds).toEqual([
        ["25000003", "sex", "unidentified_sex_dropped"],
        ["25000005", "subgenus", "subgenus_dropped"],
      ]);
    } finally {
      await conn.run(`UPDATE legacy_occurrence SET genus = '', subgenus = '' WHERE "fieldNumber" = '25000005'`);
      await conn.run(`UPDATE legacy_occurrence SET sex = '' WHERE "fieldNumber" = '25000003'`);
    }
  });

  test("names the subgenus Discover Life files a newer identification's species under (beeline-2zst)", async () => {
    const [[species, genus]] = (await conn.runAndReadAll(
      `SELECT a.scientific_name, split_part(a.scientific_name, ' ', 1)
       FROM specimen sp JOIN determination_of_record d ON d.specimen_id = sp.entity_id JOIN animal a ON a.entity_id = d.animal_id
       WHERE sp.field_number = '25000005'`,
    )).getRows() as [[string, string]];
    await conn.run(`UPDATE legacy_occurrence SET genus = '${genus}', subgenus = 'Dialictus' WHERE "fieldNumber" = '25000005'`);
    await conn.run(
      `INSERT INTO discoverlife_name (line_number, name, rank, relation, accepted_name, genus, subgenus, release, fetched_on)
       VALUES (1, '${species}', 'species', 'accepted', '${species}', '${genus}', 'Pyrobombus', 'v57.0', DATE '2026-12-08')`,
    );
    try {
      await matchAndFileAnimals(conn);
      const filed = join(dir, "occurrences-filed.csv");
      await writeLegacyExport(conn, filed);
      await compareLegacyExport(conn, filed, []);
      const out = join(dir, "differences-subgenus.csv");
      await writeDifferences(conn, [], out);
      const kinds = (await conn.runAndReadAll(
        `SELECT field_number, "column", kind, exported FROM read_csv('${out}', header = true, all_varchar = true)
         WHERE field_number = '25000005' AND "column" = 'subgenus'`,
      )).getRows();
      expect(kinds).toEqual([["25000005", "subgenus", "subgenus_discoverlife", "Bombus (Pyrobombus)"]]);
      // The old record's bare Pyrobombus against Bombus (Pyrobombus) is a difference of form, not of subgenus.
      await conn.run(`UPDATE legacy_occurrence SET subgenus = 'Pyrobombus' WHERE "fieldNumber" = '25000005'`);
      await compareLegacyExport(conn, filed, []);
      await writeDifferences(conn, [], join(dir, "differences-subgenus-form.csv"));
      expect(
        (await conn.runAndReadAll(
          `SELECT kind FROM read_csv('${join(dir, "differences-subgenus-form.csv")}', header = true, all_varchar = true)
           WHERE field_number = '25000005' AND "column" = 'subgenus'`,
        )).getRows(),
      ).toEqual([["subgenus_form"]]);
    } finally {
      await conn.run(`DELETE FROM animal_filing WHERE source = 'discoverlife'`);
      await conn.run(`DELETE FROM discoverlife_name`);
      await conn.run(`DELETE FROM animal WHERE rank = 'subgenus' AND scientific_name = '${genus} (Pyrobombus)'`);
      await conn.run(`UPDATE legacy_occurrence SET genus = '', subgenus = '' WHERE "fieldNumber" = '25000005'`);
    }
  });

  test("the checked-in rulings explain each of them", async () => {
    const rulings = await readRulings(new URL("../ingest/legacy-export-rulings.csv", import.meta.url).pathname);
    const r = await compareLegacyExport(conn, exportPath, rulings);
    const left = r.unexplained.groups.filter((g) =>
      ["sex_caste_vocabulary", "newer_volunteer_determination", "newer_determination", "reprinted"].includes(g.kind),
    );
    expect(left).toEqual([]);
  });
});

describe("why the plant differs from the old record's (beeline-qpys)", () => {
  // The lineage of the plant the samples below hold as their host.
  const TAXA: [number, string, string, number[]][] = [
    [211194, "Tracheophyta", "phylum", []],
    [711, "Asterales", "order", [211194]],
    [712, "Asteraceae", "family", [211194, 711]],
    [714, "Ericameria", "genus", [211194, 711, 712]],
    [715, "Ericameria nauseosa", "species", [211194, 711, 712, 714]],
  ];
  const ERICAMERIA = { genusPlant: "Ericameria", speciesPlant: "Ericameria nauseosa", taxonRankPlant: "species" };

  async function store(): Promise<DuckDBConnection> {
    const { conn } = await promotedStore("occurrences");
    for (const [id, name, rank, above] of TAXA) {
      await conn.run(`INSERT INTO inat_taxon (inat_taxon_id, name, rank, rank_level, is_active) VALUES (${id}, '${name}', '${rank}', 10, true)`);
      for (const [d, a] of [...above].reverse().entries()) await conn.run(`INSERT INTO inat_taxon_ancestor VALUES (${id}, ${a}, ${d + 1})`);
      await conn.run(`INSERT INTO inat_taxon_ancestor VALUES (${id}, ${id}, 0)`);
    }
    return conn;
  }
  const host = (conn: DuckDBConnection, fieldNumber: string, id: number | null) =>
    conn.run(`UPDATE sample SET host_inat_taxon_id = ${id ?? "NULL"}, host_name_as_observed = ${id === null ? "NULL" : "'Ericameria nauseosa'"},
                     host_rank = ${id === null ? "NULL" : "'species'"}
              WHERE entity_id = (SELECT sample_id FROM specimen WHERE field_number = '${fieldNumber}')`);
  const old = (conn: DuckDBConnection, fieldNumber: string, set: Record<string, string>) =>
    conn.run(`UPDATE legacy_occurrence SET ${Object.entries(set).map(([k, v]) => `"${k}" = '${v}'`).join(", ")} WHERE "fieldNumber" = '${fieldNumber}'`);

  /** The kind of each plant difference, by record and column, written as the audit file is. */
  async function kinds(conn: DuckDBConnection, exportPath: string, rulings: Ruling[] = []): Promise<[string, string, string][]> {
    await compareLegacyExport(conn, exportPath, rulings);
    const path = `${exportPath}.differences.csv`;
    await writeDifferences(conn, rulings, path);
    return (await conn.runAndReadAll(
      `SELECT field_number, "column", kind FROM read_csv('${path}', header = true, all_varchar = true)
       WHERE "column" IN ('phylumPlant', 'orderPlant', 'familyPlant', 'genusPlant', 'speciesPlant', 'taxonRankPlant', 'relationshipOfResource')
       ORDER BY ALL`,
    )).getRows() as [string, string, string][];
  }

  test("tells a plant written another way, a family that moved, a host staff set, one that follows its observation", async () => {
    const conn = await store();
    // Sample 1 (25000001, 25000003, 25000009) holds Ericameria nauseosa, and so does the staff-set trap sample of
    // 25000002 and the trap sample of 25000005, which follows observation 888.
    await host(conn, "25000001", 715);
    await host(conn, "25000002", 715);
    await host(conn, "25000005", 715);
    await conn.run(`INSERT INTO sample_host_override (sample_id, host_inat_taxon_id, host_name, host_rank, set_by, reason)
      SELECT sp.sample_id, 715, 'Ericameria nauseosa', 'species', (SELECT min(entity_id) FROM person), 'the plant the bees were on'
      FROM specimen sp WHERE sp.field_number = '25000002'`);
    await conn.run(`UPDATE sample SET inat_observation_id = 888 WHERE entity_id = (SELECT sample_id FROM specimen WHERE field_number = '25000005')`);
    await conn.run(`INSERT INTO observation_field (inat_id, user_id, host_taxon_id, host_taxon_name, host_taxon_rank, host_is_tracheophyte)
      VALUES (888, 1, 715, 'Ericameria nauseosa', 'species', true)`);
    const dir = await mkdtemp(join(tmpdir(), "compare-plant-"));
    const exportPath = join(dir, "occurrences.csv");
    // The old records of the sample name one plant, so that the file writes the sample's host.
    for (const f of ["25000001", "25000003", "25000009"]) {
      await old(conn, f, { ...ERICAMERIA, familyPlant: "Asteraceae", orderPlant: "Asterales", phylumPlant: "Tracheophyta", relationshipOfResource: "visits flowers of" });
    }
    await writeLegacyExport(conn, exportPath);
    // The old records as they stood. The same plant, in the family old Beeline then gave it.
    await old(conn, "25000001", { ...ERICAMERIA, familyPlant: "Compositae", orderPlant: "Asterales", phylumPlant: "Tracheophyta", relationshipOfResource: "visits flowers of" });
    // The same plant in the genus column whole, with no species and no rank.
    await old(conn, "25000003", {
      genusPlant: "Ericameria nauseosa", speciesPlant: "", taxonRankPlant: "", familyPlant: "", orderPlant: "", phylumPlant: "", relationshipOfResource: "",
    });
    // Sample 1's third record still names what the file writes: nothing differs.
    // The two trap samples' records name no plant.

    const found = await kinds(conn, exportPath);
    const kindsOf = (fieldNumber: string) => found.filter(([f]) => f === fieldNumber).map(([, c, k]) => `${c} ${k}`);
    expect(kindsOf("25000001")).toEqual(["familyPlant taxonomy_moved"]);
    expect(kindsOf("25000003")).toEqual([
      "familyPlant plant_form", "genusPlant plant_form", "orderPlant plant_form", "phylumPlant plant_form",
      "relationshipOfResource visit_stated", "speciesPlant plant_form", "taxonRankPlant plant_form",
    ]);
    expect(kindsOf("25000009")).toEqual([]);
    expect(kindsOf("25000002")).toEqual([
      "familyPlant staff_host", "genusPlant staff_host", "orderPlant staff_host", "phylumPlant staff_host",
      // A trap's plant is near it: the existing kind, not the one for a visit.
      "relationshipOfResource filled", "speciesPlant staff_host", "taxonRankPlant staff_host",
    ]);
    expect(kindsOf("25000005")).toEqual([
      "familyPlant host_follows_observation", "genusPlant host_follows_observation", "orderPlant host_follows_observation",
      "phylumPlant host_follows_observation", "relationshipOfResource filled", "speciesPlant host_follows_observation",
      "taxonRankPlant host_follows_observation",
    ]);

    // Every one of them is ruled in the checked-in file, so the comparison reports none as unexplained.
    const rulings = await readRulings(new URL("../ingest/legacy-export-rulings.csv", import.meta.url).pathname);
    const r = await compareLegacyExport(conn, exportPath, rulings);
    const plant = new Set(["phylumPlant", "orderPlant", "familyPlant", "genusPlant", "speciesPlant", "taxonRankPlant", "relationshipOfResource"]);
    expect(r.unexplained.groups.filter((g) => plant.has(g.column))).toEqual([]);
  });

  test("calls a plant old Beeline named that is not a plant what it is, and leaves a real plant the store dropped unexplained", async () => {
    const conn = await store();
    // Sample 1 holds no host: its observation showed a person, so promotion cleared it.
    await host(conn, "25000001", null);
    const dir = await mkdtemp(join(tmpdir(), "compare-plant-"));
    const exportPath = join(dir, "occurrences.csv");
    await writeLegacyExport(conn, exportPath);
    // 25000003's old record names the person its observation showed; 25000001's names Salvia, in Tracheophyta.
    await old(conn, "25000003", {
      genusPlant: "Homo", speciesPlant: "Homo sapiens", taxonRankPlant: "species", familyPlant: "Hominidae", orderPlant: "Primates",
      phylumPlant: "Chordata",
    });
    const found = await kinds(conn, exportPath);
    const kindsOf = (fieldNumber: string) => found.filter(([f]) => f === fieldNumber).map(([, c, k]) => `${c} ${k}`);
    expect(kindsOf("25000003")).toEqual([
      "familyPlant not_a_plant", "genusPlant not_a_plant", "orderPlant not_a_plant", "phylumPlant not_a_plant", "speciesPlant not_a_plant", "taxonRankPlant not_a_plant",
    ]);
    expect(kindsOf("25000001")).toEqual([
      "familyPlant blanked", "genusPlant blanked", "orderPlant blanked", "phylumPlant blanked", "speciesPlant blanked", "taxonRankPlant blanked",
    ]);
  });

  const exportOf = async (conn: DuckDBConnection) => {
    const exportPath = join(await mkdtemp(join(tmpdir(), "compare-plant-")), "occurrences.csv");
    await writeLegacyExport(conn, exportPath);
    return exportPath;
  };
  const kindsOf = (found: [string, string, string][], fieldNumber: string) => found.filter(([f]) => f === fieldNumber).map(([, c, k]) => `${c} ${k}`);

  test("does not explain a plant the store dropped from a linked sample, though its observation names one", async () => {
    const conn = await store();
    // Sample 1's observation names Ericameria nauseosa, but the sample's host was cleared.
    await host(conn, "25000001", null);
    await conn.run(`UPDATE sample SET inat_observation_id = 889 WHERE entity_id = (SELECT sample_id FROM specimen WHERE field_number = '25000001')`);
    await conn.run(`INSERT INTO observation_field (inat_id, user_id, host_taxon_id, host_taxon_name, host_taxon_rank, host_is_tracheophyte)
      VALUES (889, 1, 715, 'Ericameria nauseosa', 'species', true)`);
    const exportPath = await exportOf(conn);
    await old(conn, "25000001", { ...ERICAMERIA, familyPlant: "Asteraceae", orderPlant: "Asterales", phylumPlant: "Tracheophyta" });
    const found = await kinds(conn, exportPath);
    expect(kindsOf(found, "25000001")).toEqual([
      "familyPlant blanked", "genusPlant blanked", "orderPlant blanked", "phylumPlant blanked", "speciesPlant blanked", "taxonRankPlant blanked",
    ]);
    // And nothing in the checked-in rulings explains it either.
    const rulings = await readRulings(new URL("../ingest/legacy-export-rulings.csv", import.meta.url).pathname);
    const r = await compareLegacyExport(conn, exportPath, rulings);
    expect(r.unexplained.groups.filter((g) => g.column === "genusPlant" && g.kind === "blanked")).toHaveLength(1);
  });

  test("does not explain a family that went blank on a linked sample whose host follows its observation", async () => {
    const conn = await store();
    await host(conn, "25000001", 715);
    await conn.run(`UPDATE sample SET inat_observation_id = 889 WHERE entity_id = (SELECT sample_id FROM specimen WHERE field_number = '25000001')`);
    await conn.run(`INSERT INTO observation_field (inat_id, user_id, host_taxon_id, host_taxon_name, host_taxon_rank, host_is_tracheophyte)
      VALUES (889, 1, 715, 'Ericameria nauseosa', 'species', true)`);
    // The cache has not read the family: the lineage is unknown, and the old record names another plant.
    await conn.run(`DELETE FROM inat_taxon WHERE inat_taxon_id = 712`);
    await old(conn, "25000001", { ...ERICAMERIA, familyPlant: "Asteraceae", orderPlant: "Asterales", phylumPlant: "Tracheophyta" });
    const exportPath = await exportOf(conn);
    const found = await kinds(conn, exportPath);
    // Same plant by name, so the old record's family stands in and nothing differs but the relationship.
    expect(kindsOf(found, "25000001").filter((k) => !k.startsWith("relationshipOfResource"))).toEqual([]);
    // With another plant named, the lineage is blank and the blank is nobody's doing but the cache's.
    await old(conn, "25000001", { genusPlant: "Ericameria", speciesPlant: "Ericameria other", taxonRankPlant: "species" });
    const another = await exportOf(conn);
    await old(conn, "25000001", { ...ERICAMERIA, familyPlant: "Asteraceae" });
    const lost = await kinds(conn, another);
    expect(kindsOf(lost, "25000001")).toContain("familyPlant blanked");
    expect(kindsOf(lost, "25000001")).not.toContain("familyPlant host_follows_observation");
  });

  test("writes the old record's rank where it is finer than the store's, and tells a rank old Beeline left blank", async () => {
    const conn = await store();
    // Sample 1 holds a family, with no id: the old records name a family and nothing else.
    await conn.run(`UPDATE sample SET host_inat_taxon_id = NULL, host_name_as_observed = 'Asteraceae', host_rank = 'family'
      WHERE entity_id = (SELECT sample_id FROM specimen WHERE field_number = '25000001')`);
    const family = { genusPlant: "", speciesPlant: "", familyPlant: "Asteraceae", orderPlant: "", phylumPlant: "" };
    await old(conn, "25000001", { ...family, taxonRankPlant: "tribe" });
    await old(conn, "25000003", { ...family, taxonRankPlant: "" });
    await old(conn, "25000009", { ...family, taxonRankPlant: "tribe" });
    const exportPath = await exportOf(conn);
    const found = await kinds(conn, exportPath);
    // A tribe the store holds as a family is written as the old record gave it: no difference, so no kind.
    expect(kindsOf(found, "25000001").filter((k) => k.startsWith("taxonRankPlant"))).toEqual([]);
    expect(kindsOf(found, "25000003").filter((k) => k.startsWith("taxonRankPlant"))).toEqual(["taxonRankPlant plant_form"]);
  });

  test("leaves a rank unexplained unless the store's is broader than the old record's", async () => {
    const conn = await store();
    await conn.run(`UPDATE sample SET host_inat_taxon_id = NULL, host_name_as_observed = 'Asteraceae', host_rank = 'family'
      WHERE entity_id = (SELECT sample_id FROM specimen WHERE field_number = '25000001')`);
    const family = { genusPlant: "", speciesPlant: "", familyPlant: "Asteraceae", orderPlant: "", phylumPlant: "" };
    await old(conn, "25000001", { ...family, taxonRankPlant: "tribe" });
    await old(conn, "25000003", { ...family, taxonRankPlant: "order" });
    await old(conn, "25000009", { ...family, taxonRankPlant: "mystery" });
    const exportPath = await exportOf(conn);
    const found = await kinds(conn, exportPath);
    const rank = (n: string) => kindsOf(found, n).filter((k) => k.startsWith("taxonRankPlant"));
    expect(rank("25000001")).toEqual([]);
    expect(rank("25000003")).toEqual(["taxonRankPlant changed"]);
    expect(rank("25000009")).toEqual(["taxonRankPlant changed"]);
  });

  test("writes a row's own family where the old rows of its sample name different families", async () => {
    const conn = await store();
    await conn.run(`UPDATE sample SET host_inat_taxon_id = 712, host_name_as_observed = 'Asteraceae', host_rank = 'family'
      WHERE entity_id = (SELECT sample_id FROM specimen WHERE field_number = '25000001')`);
    const none = { genusPlant: "", speciesPlant: "", orderPlant: "", phylumPlant: "", taxonRankPlant: "family" };
    await old(conn, "25000001", { ...none, familyPlant: "Asteraceae" });
    await old(conn, "25000003", { ...none, familyPlant: "Rosaceae" });
    await old(conn, "25000009", { ...none, familyPlant: "Asteraceae" });
    const exportPath = await exportOf(conn);
    const found = await kinds(conn, exportPath);
    expect(kindsOf(found, "25000003").filter((k) => k.startsWith("familyPlant"))).toEqual([]);
  });

  test("says a visit claimed to no plant is that, and keeps a number the old record gave", async () => {
    const conn = await store();
    await host(conn, "25000001", null);
    await old(conn, "25000001", { relationshipOfResource: "visits flowers of" });
    await old(conn, "25000003", { relationshipOfResource: "10" });
    await old(conn, "25000009", { relationshipOfResource: " near " });
    const exportPath = await exportOf(conn);
    const found = await kinds(conn, exportPath);
    const rel = (n: string) => kindsOf(found, n).filter((k) => k.startsWith("relationshipOfResource"));
    expect(rel("25000001")).toEqual(["relationshipOfResource claim_without_plant"]);
    expect(rel("25000009")).toEqual(["relationshipOfResource claim_without_plant"]);
    expect(rel("25000003")).toEqual([]);
  });
});

describe("a place edited in new Beeline (beeline-rj2t)", () => {
  let conn: DuckDBConnection;
  let dir: string;
  let exportPath: string;
  let logPath: string;

  // Three samples whose old record has a locality the sample no longer has. A person changed the first through the
  // app, so its history says so; nobody recorded a change to the second; a nightly pass set the third.
  beforeAll(async () => {
    ({ conn } = await promotedStore("occurrences"));
    // A store that has been built has an identity, which the entries filed by id carry.
    await conn.run("INSERT INTO schema_migration (name) VALUES ('0001-a-store-that-was-built.sql')");
    dir = await mkdtemp(join(tmpdir(), "compare-edited-"));
    exportPath = join(dir, "occurrences.csv");
    logPath = join(dir, "sample-change.csv");
    await writeLegacyExport(conn, exportPath);
    // The fixture's promotion found some of these samples' rows disagreeing about the place; not what is under test.
    await conn.run(`DELETE FROM sample_promotion_finding WHERE rule_name = 'within_sample_disagreement'`);
    for (const n of ["25000001", "25000002", "25000005"]) {
      await conn.run(`UPDATE legacy_occurrence SET locality = 'Steens Mtn. Wilderness' WHERE "fieldNumber" = '${n}'`);
    }
    const store = String((await conn.runAndReadAll(STORE_IDENTITY_SQL)).getRowObjects()[0]!.identity);
    const states = (await conn.runAndReadAll(`
      SELECT t.* FROM (${SAMPLE_STATE_SQL}) t JOIN specimen sp ON CAST(sp.sample_id AS VARCHAR) = t.sample_id
      WHERE sp.field_number IN ('25000001', '25000005')`)).getRowObjects();
    const entry = (sampleId: string, source: SampleChangeSource): SampleChange => {
      const st = states.find((r) => r.sample_id === sampleId)!;
      return {
        at: "2026-11-18T20:00:00.000Z", collector: String(st.collector ?? ""), sample_number: String(st.sample_number), date_start: String(st.date_start),
        field: "locality", old_value: "Steens Mtn. Wilderness", new_value: String(st.locality), author: source === "app" ? "someone" : "", source, reason: "", store, sample_id: sampleId,
      };
    };
    const ids = async (n: string) => String((await conn.runAndReadAll(`SELECT sample_id FROM specimen WHERE field_number = '${n}'`)).getRows()[0]![0]);
    await writeFrozenLog(logPath, [entry(await ids("25000001"), "app"), entry(await ids("25000005"), "observation_promotion")], { append: true });
  });

  const kindOf = async (log: string | null, fieldNumber: string) => {
    await compareLegacyExport(conn, exportPath, [], log);
    const rows = (await conn.runAndReadAll(
      `SELECT kind FROM cmp_value_difference WHERE field_number = '${fieldNumber}' AND "column" = 'locality'`,
    )).getRows();
    return rows.map(([k]) => k);
  };

  test("is its own kind where the history records a person setting what the file writes, and is explained", async () => {
    expect(await kindOf(logPath, "25000001")).toEqual(["edited_in_beeline"]);
    const rulings = await readRulings(DEFAULT_RULINGS);
    const r = await compareLegacyExport(conn, exportPath, rulings, logPath);
    const group = r.kinds.find((k) => k.kind === "edited_in_beeline");
    expect(group?.outcome).toBe("expected");
  });

  test("leaves the same difference unexplained where the history has no entry for it, or there is no log", async () => {
    expect(await kindOf(logPath, "25000002")).toEqual(["changed"]);
    expect(await kindOf(null, "25000001")).toEqual(["changed"]);
  });

  test("does not count a value a nightly pass set", async () => {
    expect(await kindOf(logPath, "25000005")).toEqual(["changed"]);
  });

  // Two entries for one field of one sample: which is the newest decides who set what the file writes.
  const twoEntries = async (first: SampleChangeSource, second: SampleChangeSource) => {
    const store = String((await conn.runAndReadAll(STORE_IDENTITY_SQL)).getRowObjects()[0]!.identity);
    const sampleId = String((await conn.runAndReadAll(`SELECT sample_id FROM specimen WHERE field_number = '25000009'`)).getRows()[0]![0]);
    const st = (await conn.runAndReadAll(`SELECT t.* FROM (${SAMPLE_STATE_SQL}) t WHERE t.sample_id = '${sampleId}'`)).getRowObjects()[0]!;
    await conn.run(`UPDATE legacy_occurrence SET locality = 'Steens Mtn. Wilderness' WHERE "fieldNumber" = '25000009'`);
    const entry = (at: string, source: SampleChangeSource, from: string, to: string): SampleChange => ({
      at, collector: String(st.collector ?? ""), sample_number: String(st.sample_number), date_start: String(st.date_start),
      field: "locality", old_value: from, new_value: to, author: source === "app" ? "someone" : "", source, reason: "", store, sample_id: sampleId,
    });
    const path = join(dir, `two-${first}-${second}.csv`);
    await writeFrozenLog(path, [
      entry("2026-11-10T20:00:00.000Z", first, "Steens Mtn. Wilderness", "Steens Mtn. (middle)"),
      entry("2026-11-18T20:00:00.000Z", second, "Steens Mtn. (middle)", String(st.locality)),
    ]);
    return path;
  };

  test("takes the newest entry for a field: a system change followed by a person's edit is the person's", async () => {
    expect(await kindOf(await twoEntries("observation_promotion", "app"), "25000009")).toEqual(["edited_in_beeline"]);
  });

  test("takes the newest entry for a field: a person's edit followed by a system change is not the person's", async () => {
    expect(await kindOf(await twoEntries("app", "observation_promotion"), "25000009")).toEqual(["changed"]);
  });
});
