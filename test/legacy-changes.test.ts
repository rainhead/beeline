import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { InatClient } from "../src/app/auth.js";
import { en } from "../src/app/messages/en.js";
import { createApp } from "../src/app/server.js";
import { createKysely, openMemoryDuckDb } from "../src/db.js";
import { DEFAULT_RULINGS } from "../src/compare-legacy-export.js";
import { LegacyChangesPage } from "../src/app/views/legacy-changes.js";
import {
  changesDir,
  GENERATION,
  LINE_SQL,
  LINES,
  lineProgramFile,
  readChangesSummary,
  summaryFor,
  writeChanges,
  type ChangesSummary,
} from "../src/legacy-changes.js";
import { readRulings, RECORD_COLUMN } from "../src/legacy-export-rulings.js";
import { AT_LARGE, NO_STATE_WRITTEN } from "../src/legacy-program.js";
import { legacyExportPath, writeLegacyExport } from "../src/legacy-export.js";
import { scratchPaths } from "./helpers.js";
import { promotedStore } from "./promoted-store.js";

/** The line each (kind, column, outcome, old Beeline's value) goes to, by LINE_SQL itself; the old value is not blank unless given. */
async function linesOf(rows: [kind: string, column: string, outcome?: string, legacy?: string][]): Promise<string[]> {
  const conn = await (await openMemoryDuckDb()).connect();
  const reader = await conn.runAndReadAll(
    `SELECT ${LINE_SQL} FROM (VALUES ${rows
      .map(([k, c, o, l], i) => `('${k}', '${c}', '${o ?? "expected"}', '${l ?? "old"}', ${i})`)
      .join(", ")}) t(kind, "column", outcome, legacy, i) ORDER BY i`,
  );
  conn.closeSync();
  return (reader.getRows() as [string][]).map(([l]) => l);
}

describe("the line each difference is on", () => {
  // Every kind with every column it was found in, comparing the production
  // backup of 15 November 2026 (03:00 Pacific) with its own export: each must
  // be on a line that says what it is, never `other`.
  const production: [string, string[]][] = [
    ["authorship", ["scientificName"]],
    ["case", ["userLogin", "lastName", "recordedBy", "firstName", "scientificName", "genusVolDet", "specificEpithet"]],
    ["changed", ["userLogin", "firstNameInitial", "taxonRank", "firstName", "order", "scientificName", "userId", "recordedBy", "familyVolDet"]],
    ["coarser_determination", ["specificEpithet", "subgenus", "taxonRank", "family", "genus", "scientificName"]],
    ["collector_added", ["firstNameInitial", "recordedBy", "lastName", "firstName"]],
    ["collector_alias", ["lastName", "recordedBy", "firstName"]],
    ["collector_list_form", ["firstName", "lastName", "firstNameInitial"]],
    ["collector_order_contradicted", ["recordedBy"]],
    ["country_code", ["country"]],
    ["date_form", ["month", "month2", "verbatimEventDate"]],
    ["filled", [
      "coordinateSource", "specificEpithet", "userId", "taxonRank", "class", "verbatimElevation", "phylum", "decimalLatitude",
      "startDayofYear", "taxon_geoprivacy", "family", "geoprivacy", "coordinateUncertaintyInMeters", "decimalLongitude", "county",
      "locality", "url", "endDayofYear", "order", "userLogin", "scientificName", "occurrenceRemarks",
    ]],
    ["edited_in_beeline", ["locality", "stateProvince", "county"]],
    ["initial_form", ["firstNameInitial"]],
    ["initial_from_surname", ["firstNameInitial"]],
    ["label_name", ["firstNameInitial"]],
    ["login_renamed", ["userLogin"]],
    ["morphospecies", ["scientificName"]],
    ["name_spelling", ["firstName", "recordedBy"]],
    ["newer_determination", ["sex", "scientificName", "specificEpithet", "genus", "identifiedBy", "family", "subgenus", "taxonRank", "caste"]],
    ["newer_volunteer_determination", ["genusVolDet", "casteVolDet", "familyVolDet", "sexVolDet", "speciesVolDet"]],
    ["one_day_range", ["year2", "startDayofYear", "month2", "day2", "endDayofYear"]],
    ["repair_placed", [
      "decimalLatitude", "startDayofYear", "day2", "verbatimElevation", "verbatimEventDate", "endDayofYear", "sampleId", "url",
      "coordinateSource", "coordinateUncertaintyInMeters", "decimalLongitude", "year2", "month2", "day", "occurrenceRemarks", "month",
    ]],
    ["reprinted", ["dateLabelPrint"]],
    ["second_print", ["genus", "genusVolDet", "casteVolDet", "identifiedBy", "specificEpithet", "taxonRank", "caste", "scientificName", "family", "sexVolDet", "sex", "familyVolDet"]],
    ["sex_caste_vocabulary", ["sex", "sexVolDet"]],
    ["staff_correction", ["endDayofYear", "samplingProtocol", "verbatimEventDate", "year2", "month2", "startDayofYear", "county", "locality", "day2"]],
    ["staff_point", ["decimalLatitude", "decimalLongitude", "coordinateUncertaintyInMeters", "verbatimElevation", "coordinateSource", "country", "stateProvince", "county"]],
    ["standin_replaced", ["decimalLatitude", "decimalLongitude", "coordinateUncertaintyInMeters", "verbatimElevation", "coordinateSource"]],
    ["subgenus_discoverlife", ["subgenus"]],
    ["subgenus_dropped", ["subgenus"]],
    ["subgenus_form", ["genus", "scientificName", "genusVolDet"]],
    ["taxon_alias", ["speciesVolDet", "genusVolDet"]],
    ["unidentified_sex_dropped", ["sex"]],
    ["whitespace", ["speciesVolDet"]],
    ...["bad_date", "bad_specimen_number", "missing_sample_number", "missing_person", "duplicate_specimen", "tied_second_record", "minted_by_beeline"].map(
      (k): [string, string[]] => [k, [RECORD_COLUMN]],
    ),
  ];

  test("puts every kind found on production on a line that describes it, whether old Beeline's value was blank or not", async () => {
    const rows = production.flatMap(([kind, columns]) =>
      columns.flatMap((c): [string, string, string, string][] => [
        [kind, c, "expected", ""],
        [kind, c, "expected", "old"],
      ]),
    );
    const lines = await linesOf(rows);
    const other = rows.filter((_, i) => lines[i] === "other");
    expect(other).toEqual([]);
  });

  test("puts every kind a checked-in ruling names on a line, in the column it names", async () => {
    const rows = (await readRulings(DEFAULT_RULINGS))
      .filter((r) => r.kind !== "" && r.column !== "")
      .map((r): [string, string] => [r.kind, r.column]);
    const lines = await linesOf(rows);
    expect(rows.filter((_, i) => lines[i] === "other")).toEqual([]);
  });

  test("tells a newer expert's sex from the rest of the newer identification, and the account from the collector", async () => {
    expect(
      await linesOf([
        ["newer_determination", "sex"],
        ["newer_determination", "genus"],
        ["newer_determination", "genus", "expected", ""],
        ["changed", "userId"],
        ["changed", "firstName"],
        ["changed", "firstNameInitial"],
        ["changed", "scientificName"],
        ["filled", "specificEpithet"],
        ["filled", "phylum"],
      ]),
    ).toEqual(["newer_expert_sex", "expert_differs", "expert_added", "account", "collector_contradicted", "initials", "contradicted_name", "epithet_column", "classification"]);
  });

  test("puts each kind of plant difference on a line that says why (beeline-qpys), a host staff set under the staff's corrections", async () => {
    expect(
      await linesOf([
        ["staff_host", "genusPlant"],
        ["host_follows_observation", "familyPlant"],
        ["host_follows_observation", "genusPlant", "expected", ""],
        ["taxonomy_moved", "orderPlant"],
        ["not_a_plant", "speciesPlant", "reference-wrong"],
        ["plant_form", "speciesPlant"],
        ["sample_disagreement", "locality"],
        ["claim_without_plant", "relationshipOfResource", "reference-wrong"],
        ["visit_stated", "relationshipOfResource", "expected", ""],
        ["case", "taxonRankPlant", "reference-wrong"],
      ]),
    ).toEqual([
      "host_set_by_staff", "host_follows_observation", "host_follows_observation", "plant_family_moved", "not_a_plant",
      "plant_form", "sample_disagreement", "claim_without_plant", "visit_stated", "capitals",
    ]);
    expect(LINES.find((l) => l.id === "host_set_by_staff")!.category).toBe("staff");
  });

  test("puts a difference no ruling explains on a line of its own, whatever its kind", async () => {
    expect(await linesOf([["newer_determination", "genus", "unexplained"], ["changed", "url"]])).toEqual(["unexplained", "other"]);
  });

  test("no two lines take the same kind in the same column, so the order of the lines decides nothing", () => {
    const matches = LINES.flatMap((l) => l.match.map((m) => ({ line: l.id, ...m })));
    const clashes: string[] = [];
    for (const [i, a] of matches.entries()) {
      for (const b of matches.slice(i + 1)) {
        if (a.line === b.line) continue;
        const kinds = a.kinds.filter((k) => b.kinds.includes(k));
        const columnsMeet = a.columns === undefined || b.columns === undefined || a.columns.some((c) => b.columns!.includes(c));
        const oldMeets = a.old === undefined || b.old === undefined || a.old === b.old;
        if (kinds.length > 0 && columnsMeet && oldMeets) clashes.push(`${a.line} and ${b.line}: ${kinds.join(", ")}`);
      }
    }
    expect(clashes).toEqual([]);
  });

  test("every line has words, and ids the page can use as anchors and file names", () => {
    for (const l of LINES) {
      expect(l.id).toMatch(/^[a-z_]+$/);
      expect(l.title.length).toBeGreaterThan(0);
      expect(l.did.length).toBeGreaterThan(0);
    }
    expect(new Set(LINES.map((l) => l.id)).size).toBe(LINES.length);
  });
});

/** A night's folder from long before, named as the job names one. */
const OLDER_NIGHT = "2026-01-01T00-00-00-000Z";

/**
 * A store of the occurrences fixture with its export written and one night of
 * changes worked out from it: the state every test of "writing the changes"
 * starts from. Synthetic, in the shapes the production store showed on
 * 2026-11-15: an Ecdysis identification giving a sex the old record had
 * otherwise (2310599), and a difference no ruling explains.
 */
async function nightOfChanges() {
  const { instance, conn } = await promotedStore("occurrences");
  await conn.run(`INSERT INTO determination (specimen_id, animal_id, verbatim_identification, sex, is_expert, channel)
    SELECT sp.entity_id, a.entity_id, 'Bombus vosnesenskii', 'female', true, 'ecdysis_import'
    FROM specimen sp, animal a WHERE sp.field_number = '25000005' AND a.scientific_name = 'Bombus vosnesenskii'`);
  const exportsDir = await mkdtemp(join(tmpdir(), "legacy-changes-"));
  await writeLegacyExport(conn, legacyExportPath(exportsDir));
  await conn.run(`UPDATE legacy_occurrence SET sex = 'male' WHERE "fieldNumber" = '25000005'`);
  await conn.run(`UPDATE legacy_occurrence SET "taxonomicNotes" = 'planted' WHERE "fieldNumber" = '25000001'`);
  // An earlier night's folder that no summary names any more, and a folder
  // this did not write, as --out pointed at the exports folder would hold.
  const dir = changesDir(exportsDir);
  await mkdir(join(dir, OLDER_NIGHT), { recursive: true });
  await writeFile(join(dir, OLDER_NIGHT, "coarser.csv"), "stale");
  await mkdir(join(dir, "dwca"), { recursive: true });
  await conn.run("SET threads = 3");
  const summary = await writeChanges(conn, legacyExportPath(exportsDir), await readRulings(DEFAULT_RULINGS), dir);
  return { instance, conn, exportsDir, summary };
}

// Tests that only read what one night of changes wrote share it: they write
// nothing to the store or the folder.
describe("a night of changes", () => {
  let conn: DuckDBConnection;
  let exportsDir: string;
  let summary: ChangesSummary;

  beforeAll(async () => {
    ({ conn, exportsDir, summary } = await nightOfChanges());
  });

  test("counts the records on each line by program, with a record to look at and what changed on it", () => {
    const sex = summary.lines.find((l) => l.line === "newer_expert_sex")!;
    expect(Object.values(sex.records).reduce((t, x) => t + x, 0)).toBe(1);
    expect(sex.outcomes).toEqual([{ outcome: "expected", records: sex.records }]);
    // The summary names the programs it counts.
    expect(summary.programs.length).toBeGreaterThan(0);
    expect(Object.keys(sex.records).every((p) => summary.programs.includes(p))).toBe(true);
    const [example] = sex.examples;
    expect(example).toMatchObject({ fieldNumber: "25000005", values: [{ column: "sex", kind: "newer_determination", old: "male", new: "female" }] });
    expect(example!.specimenId).toEqual(expect.any(Number));
  });

  test("offers no download for specimens old Beeline never had", async () => {
    // Synthetic: the fixture numbers nothing in new Beeline, so the line is added to its summary.
    const numbered = { line: "numbered_here", records: { OBA: 2 }, values: 2, outcomes: [{ outcome: "expected", records: { OBA: 2 } }], examples: [], file: null, bytes: null };
    const page = String(await LegacyChangesPage({ m: en as never, summary: { ...summary, lines: [...summary.lines, numbered] } }));
    const article = page.slice(page.indexOf(`<article id="numbered_here"`), page.indexOf("</article>", page.indexOf(`<article id="numbered_here"`)));
    expect(article).toContain("Numbered by new Beeline");
    expect(article).not.toContain("Download");
  });

  test("lists each line's outcomes commonest first", () => {
    for (const l of summary.lines) {
      const sizes = l.outcomes.map((o) => Object.values(o.records).reduce((t, x) => t + x, 0));
      expect(sizes, l.line).toEqual([...sizes].sort((a, b) => b - a));
    }
  });

  test("puts what no ruling explains on its own line rather than leaving it off", () => {
    // The fixture has a few of its own, among them on this record.
    const unexplained = summary.lines.find((l) => l.line === "unexplained")!;
    const record = unexplained.examples.find((e) => e.fieldNumber === "25000001");
    expect(record?.values).toContainEqual({ column: "taxonomicNotes", kind: "blanked", old: "planted", new: "" });
    expect(unexplained.outcomes.map((o) => o.outcome)).toEqual(["unexplained"]);
  });

  test("writes each line's every value to its own file, in a folder of the night's own", async () => {
    const dir = join(changesDir(exportsDir), summary.generation);
    const sex = summary.lines.find((l) => l.line === "newer_expert_sex")!;
    const bytes = await readFile(join(dir, sex.file!));
    expect(bytes.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    const [header, ...rows] = bytes.subarray(3).toString("utf8").trim().split("\n");
    expect(header).toBe("field_number,program,column,old_beeline,new_beeline,what_new_beeline_did,outcome");
    expect(rows).toHaveLength(sex.values);
    expect(rows[0]).toBe("25000005,WABA,sex,male,female,Sex or caste from a newer expert identification,Not a fault in either");
    expect(sex.bytes).toBe((await stat(join(dir, sex.file!))).size);
    expect(await readChangesSummary(exportsDir)).toEqual(summary);
    // The older night's folder, which no summary named, is gone; the folder it did not write is not.
    await expect(stat(join(changesDir(exportsDir), OLDER_NIGHT))).rejects.toThrow();
    await stat(join(changesDir(exportsDir), "dwca"));
  });

  test("writes each program a file of its own rows on a line, with examples and value counts of its own (beeline-xazg)", async () => {
    const dir = join(changesDir(exportsDir), summary.generation);
    const sex = summary.lines.find((l) => l.line === "newer_expert_sex")!;
    expect(sex.examples.every((e) => e.program === "WABA")).toBe(true);
    expect(sex.valuesByProgram).toEqual({ WABA: sex.values });
    expect(Object.keys(sex.programFiles!)).toEqual(["WABA"]);
    const own = (await readFile(join(dir, lineProgramFile("newer_expert_sex", "WABA")))).subarray(3).toString("utf8");
    expect(own).toBe((await readFile(join(dir, sex.file!))).subarray(3).toString("utf8"));
    expect(sex.programFiles!.WABA).toBe((await stat(join(dir, lineProgramFile("newer_expert_sex", "WABA")))).size);
    // Every program's file holds that program's rows and no other's, and they are the whole file's rows between them.
    for (const l of summary.lines) {
      const whole = l.file === null ? [] : (await readFile(join(dir, l.file))).subarray(3).toString("utf8").trim().split("\n").slice(1);
      const parts: string[] = [];
      for (const program of Object.keys(l.programFiles ?? {})) {
        const rows = (await readFile(join(dir, lineProgramFile(l.line, program)))).subarray(3).toString("utf8").trim().split("\n").slice(1);
        if (l.line !== "tied_second_record") expect(rows.every((r) => r.split(",")[1] === program)).toBe(true);
        parts.push(...rows);
      }
      // Rows of a program with no file (At large) are the rest.
      expect(parts.every((r) => whole.includes(r))).toBe(true);
    }
    // A program's page shows its own and not another's.
    expect(summaryFor(summary, ["NOT A PROGRAM"])!.lines).toEqual([]);
    expect(summaryFor(summary, ["WABA"])!.lines.find((l) => l.line === "newer_expert_sex")!.records).toEqual(sex.records);
  });

  test("leaves no temporary table behind and puts the thread count back", async () => {
    const [[left]] = (await (await conn.run(`
      SELECT count(*) FROM (SELECT table_name AS n FROM duckdb_tables() WHERE temporary
                            UNION ALL SELECT view_name FROM duckdb_views() WHERE temporary)
      WHERE starts_with(n, 'cmp_') OR starts_with(n, 'chg_')`)).getRows()) as [[bigint]];
    expect(Number(left)).toBe(0);
    const [[threads]] = (await (await conn.run(`SELECT current_setting('threads')`)).getRows()) as [[bigint]];
    expect(Number(threads)).toBe(3);
  });

  test("says when nothing has been worked out yet", async () => {
    const { LegacyChangesPage } = await import("../src/app/views/legacy-changes.js");
    expect(String(await LegacyChangesPage({ m: en as never, summary: null }))).toContain(en.legacyChanges.missing);
  });
});

// Tests that add rows, nights or people each work out a night of their own,
// which takes about a second, rather than leave them for the next test.
describe("writing more changes", () => {
  let instance: DuckDBInstance;
  let conn: DuckDBConnection;
  let exportsDir: string;
  let summary: ChangesSummary;

  beforeEach(async () => {
    ({ instance, conn, exportsDir, summary } = await nightOfChanges());
  });

  test("writes Master Melittology's file of a line the records At large only, and of a line they share with an atlas (beeline-xazg)", async () => {
    // 25000005's sample files under no atlas: its line holds At large only. A second record on the same line, in OBA, makes it a mixed one.
    await conn.run(`DELETE FROM sample_atlas WHERE sample_id = (SELECT sample_id FROM specimen WHERE field_number = '25000005')`);
    await conn.run(`INSERT INTO determination (specimen_id, animal_id, verbatim_identification, sex, is_expert, channel)
      SELECT sp.entity_id, a.entity_id, 'Bombus vosnesenskii', 'female', true, 'ecdysis_import'
      FROM specimen sp, animal a WHERE sp.field_number = '25000001' AND a.scientific_name = 'Bombus vosnesenskii'`);
    await conn.run(`UPDATE legacy_occurrence SET sex = 'male' WHERE "fieldNumber" = '25000001'`);
    const dir = changesDir(await mkdtemp(join(tmpdir(), "legacy-changes-mm-")));
    const night = await writeChanges(conn, legacyExportPath(exportsDir), await readRulings(DEFAULT_RULINGS), dir);
    const rowsOf = async (file: string) => (await readFile(join(dir, night.generation, file))).subarray(3).toString("utf8").trim().split("\n").slice(1);
    const sex = night.lines.find((l) => l.line === "newer_expert_sex")!;
    expect(sex.records).toEqual({ OBA: 1, [AT_LARGE]: 1 });
    const mm = await rowsOf(lineProgramFile("newer_expert_sex", "MM"));
    expect(mm.map((r) => r.split(",").slice(0, 2).join(","))).toEqual([`25000005,${AT_LARGE}`]);
    expect(sex.programFiles).toHaveProperty("MM");
    expect(await rowsOf(lineProgramFile("newer_expert_sex", "OBA"))).toHaveLength(1);
    // Every line: MM's file holds exactly the rows of MM and At large, and a line with At large only has one.
    for (const l of night.lines.filter((x) => x.file !== null)) {
      const whole = await rowsOf(l.file!);
      const own = whole.filter((r) => [AT_LARGE, "MM"].includes(r.split(",")[1]!));
      if (l.line === "tied_second_record") continue;
      if (own.length > 0) expect(await rowsOf(lineProgramFile(l.line, "MM")), l.line).toEqual(own);
      else expect(l.programFiles ?? {}, l.line).not.toHaveProperty("MM");
    }
    const pureAtLarge = summaryFor(night, ["MM", AT_LARGE])!.lines.filter((l) => Object.keys(l.records).every((p) => p === AT_LARGE));
    for (const l of pureAtLarge) expect(l.programFiles, l.line).toHaveProperty("MM");
  });

  test("keeps the whole-line file for staff's page only: a program's cut never names it, the staff cut does (beeline-xazg)", async () => {
    for (const l of summaryFor(summary, ["WABA"])!.lines) expect([l.file, l.bytes]).toEqual([null, null]);
    const whole = summary.lines.find((l) => l.file !== null)!;
    const staff = summaryFor({ ...summary, lines: summary.lines.map((l) => ({ ...l, records: { ...l.records, [NO_STATE_WRITTEN]: 1 }, valuesByProgram: { ...l.valuesByProgram, [NO_STATE_WRITTEN]: 1 } })) }, [NO_STATE_WRITTEN])!;
    expect(staff.lines.find((l) => l.line === whole.line)!.file).toBe(whole.file);
  });

  test("gives a record new Beeline does not hold the held-back download rather than a file of blanks", async () => {
    // Synthetic: a record only old Beeline holds, ruled as promotion would
    // rule one it held back, written into a folder of its own.
    await conn.run(`INSERT INTO legacy_occurrence SELECT * REPLACE ('only-old' AS _id, '29999999' AS "fieldNumber")
                    FROM legacy_occurrence WHERE "fieldNumber" = '25000001'`);
    try {
      const rulings = [
        ...(await readRulings(DEFAULT_RULINGS)),
        { field_number: "", column: RECORD_COLUMN, kind: "not_exported", outcome: "reference-wrong", reason: "test", source: "test", decided_by: "test", decided_on: "2026-11-16" },
      ];
      const dir = changesDir(await mkdtemp(join(tmpdir(), "legacy-changes-held-")));
      const held = (await writeChanges(conn, legacyExportPath(exportsDir), rulings, dir)).lines.find((l) => l.line === "held_back")!;
      expect(held.examples.map((e) => e.fieldNumber)).toEqual(["29999999"]);
      expect(held).toMatchObject({ file: null, bytes: null });
      const generation = (await readdir(dir)).find((n) => GENERATION.test(n))!;
      expect(await readdir(join(dir, generation))).not.toContain("held_back.csv");
      const page = String(await LegacyChangesPage({ m: en as never, summary: (await readChangesSummary(join(dir, "..")))! }));
      expect(page).toContain(`href="/exports/held-back.csv"`);
      expect(page).not.toContain("held_back.csv");
    } finally {
      await conn.run(`DELETE FROM legacy_occurrence WHERE _id = 'only-old'`);
    }
  });

  test("keeps the night before's folder, which a reader may still be downloading from, and nothing older", async () => {
    const root = changesDir(exportsDir);
    const second = await writeChanges(conn, legacyExportPath(exportsDir), await readRulings(DEFAULT_RULINGS), root);
    expect(second.generation).not.toBe(summary.generation);
    await stat(join(root, summary.generation, "newer_expert_sex.csv"));
    const third = await writeChanges(conn, legacyExportPath(exportsDir), await readRulings(DEFAULT_RULINGS), root);
    await expect(stat(join(root, summary.generation))).rejects.toThrow();
    expect((await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort()).toEqual(
      [second.generation, third.generation, "dwca"].sort(),
    );
  });

  test("keeps the night an old-shaped summary names, which a reader may still be downloading from", async () => {
    const dir = changesDir(await mkdtemp(join(tmpdir(), "legacy-changes-oldnight-")));
    const night = "2026-11-19T12-00-00-000Z";
    await mkdir(join(dir, night), { recursive: true });
    await writeFile(join(dir, night, "unexplained.csv"), "old");
    await writeFile(join(dir, "summary.json"), JSON.stringify({ generation: night, matched: { active: 1, settled: 2 }, lines: [] }));
    const next = await writeChanges(conn, legacyExportPath(exportsDir), await readRulings(DEFAULT_RULINGS), dir);
    await stat(join(dir, night, "unexplained.csv"));
    expect(next.generation).not.toBe(night);
  });

  test("the page shows each line, and serves only the files the summary names, to admins only", async () => {
    const unusedInat: InatClient = {
      authorizeUrl: () => "unused",
      exchangeCode: () => Promise.reject(new Error("not under test")),
      identity: () => Promise.reject(new Error("not under test")),
    };
    const [[staff]] = (await (await conn.run(`INSERT INTO person (display_name) VALUES ('Sam Staff') RETURNING entity_id`)).getRows()) as [[number]];
    await conn.run(`INSERT INTO person_admin (person_id) VALUES (${staff})`);
    const [[volunteer]] = (await (await conn.run(`INSERT INTO person (display_name) VALUES ('Val Volunteer') RETURNING entity_id`)).getRows()) as [[number]];
    // Two more nights, so that the page shows the third and the second is the night before.
    const root = changesDir(exportsDir);
    const nightBefore = (await writeChanges(conn, legacyExportPath(exportsDir), await readRulings(DEFAULT_RULINGS), root)).generation;
    await writeChanges(conn, legacyExportPath(exportsDir), await readRulings(DEFAULT_RULINGS), root);
    let who = Number(staff);
    const app = createApp({
      ...(await scratchPaths()),
      db: createKysely(instance),
      config: { environment: "sandbox" as const, origin: "http://localhost:3054", exportsDir },
      inat: unusedInat,
      resolveSession: async () => ({ personId: who, login: "someone", iconUrl: null }),
    });
    expect(await (await app.request("/exports")).text()).toContain(`href="/exports/changes"`);
    // The line's records are Washington's, so they are on Washington's page and not on the page for records in no program.
    const unowned = await (await app.request("/exports/changes")).text();
    expect(unowned).toContain(en.legacyChanges.heading.replaceAll("'", "&#39;"));
    expect(unowned).not.toContain("Sex or caste from a newer expert identification");
    const page = await (await app.request("/programs/WaBA/data/changes")).text();
    expect(page).toContain("Sex or caste from a newer expert identification");
    expect(page).toContain(`href="#newer_expert_sex"`);
    expect(page).toContain("Not yet explained");
    // The page links to the night it shows, and the night before stays downloadable.
    const shown = (await readChangesSummary(exportsDir))!.generation;
    expect(page).toContain(`href="/programs/WaBA/data/changes/${shown}/newer_expert_sex.WABA.csv"`);
    for (const night of [shown, nightBefore]) {
      const res = await app.request(`/exports/changes/${night}/newer_expert_sex.csv`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/csv");
    }
    const own = await app.request(`/programs/WaBA/data/changes/${shown}/newer_expert_sex.WABA.csv`);
    expect(own.status).toBe(200);
    await own.arrayBuffer();
    // Another program's file by Washington's address, and Washington's by another's, are nobody's.
    expect((await app.request(`/programs/WaBA/data/changes/${shown}/newer_expert_sex.OBA.csv`)).status).toBe(404);
    expect((await app.request(`/programs/OBA/data/changes/${shown}/newer_expert_sex.WABA.csv`)).status).toBe(404);
    // A night removed, a line with nothing on it, a folder that is no night, a file that is no line's.
    expect((await app.request(`/exports/changes/${summary.generation}/newer_expert_sex.csv`)).status).toBe(404);
    expect((await app.request(`/exports/changes/${shown}/coarser.csv`)).status).toBe(404);
    expect((await app.request("/exports/changes/dwca/newer_expert_sex.csv")).status).toBe(404);
    expect((await app.request(`/exports/changes/${shown}/summary.csv`)).status).toBe(404);

    who = Number(volunteer);
    expect((await app.request("/exports/changes")).status).toBe(403);
    expect((await app.request(`/exports/changes/${shown}/newer_expert_sex.csv`)).status).toBe(403);
  });

});

describe("a summary written before the counts were by program", () => {
  // After a deploy the page reads the previous night's file until the job runs again.
  test("is read as none, so the page says it is not worked out yet", async () => {
    const exportsDir = await mkdtemp(join(tmpdir(), "legacy-changes-old-"));
    await mkdir(changesDir(exportsDir), { recursive: true });
    await writeFile(
      join(changesDir(exportsDir), "summary.json"),
      JSON.stringify({ writtenAt: "2026-11-19T12:00:00.000Z", activeSince: "2025-03-01", matched: { active: 1, settled: 2 }, generation: "x", lines: [{ line: "unexplained", active: 1, settled: 0, values: 1, outcomes: [], examples: [], file: null, bytes: null }] }),
    );
    expect(await readChangesSummary(exportsDir)).toBeNull();
    expect(String(await LegacyChangesPage({ m: en as never, summary: await readChangesSummary(exportsDir) }))).toContain(en.legacyChanges.missing);
  });
});

describe("the legacy-changes job", () => {
  test("refuses to run before there is an export, then writes the summary from it", async () => {
    const { buildJobs } = await import("../src/app/jobs/registry.js");
    const { runJob } = await import("../src/app/jobs/framework.js");
    const { instance, conn } = await promotedStore("occurrences");
    const dir = await mkdtemp(join(tmpdir(), "legacy-changes-job-"));
    const job = buildJobs({
      syncProjects: [],
      sweepDays: 365,
      personChangesPath: "unused",
      sampleChangesPath: "unused",
      sampleStatePath: "unused",
      exportsDir: dir,
    }).find((j) => j.name === "legacy-changes")!;
    const db = createKysely(instance);
    const last = () => db.selectFrom("job_run").select(["outcome", "detail"]).orderBy("entity_id", "desc").executeTakeFirstOrThrow();
    await runJob({ db, conn }, job);
    expect(await last()).toMatchObject({ outcome: "failed", detail: expect.stringMatching(/run legacy-export first/) });
    await writeLegacyExport(conn, legacyExportPath(dir));
    await runJob({ db, conn }, job);
    expect(await last()).toMatchObject({ outcome: "succeeded", detail: expect.stringMatching(/differing values on \d+ lines; records not yet explained \d+( \(.*?\))?, unsorted 0/) });
    expect(Object.values((await readChangesSummary(dir))!.matched).reduce((t, x) => t + x, 0)).toBeGreaterThan(0);
  });
});
