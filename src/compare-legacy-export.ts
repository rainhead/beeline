import type { DuckDBConnection } from "@duckdb/node-api";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { openDuckDb } from "./db.js";
import { LEGACY_EXPORT_COLUMNS, writeLegacyExport } from "./legacy-export.js";
import { OUTCOMES, readRulings, RECORD_COLUMN, type Ruling } from "./legacy-export-rulings.js";
import { duckdbReader } from "./person-change.js";
import { historyIsEmpty, readSampleHistoryParts, sampleHistory, sampleLogFor, SAMPLE_STATE_SQL, STORE_IDENTITY_SQL, type SampleChangeSource } from "./sample-change.js";
import { PROGRAM_CTES, regionProgramSql, SPECIMEN_PROGRAM_SELECT } from "./legacy-program.js";

/**
 * How far the legacy-format export is from what the legacy system itself
 * held (beeline-6q8): its done-test, the thing to read before telling
 * anybody downstream that the file is ready, and, during the parallel run,
 * the list of differences nobody has explained yet (beeline-en7i).
 *
 * The legacy side is the store's staged pull of production Mongo
 * (`legacy_occurrence`), which Beeline also imports from — so this measures
 * what Beeline does to the legacy records, and where its own iNaturalist
 * path disagrees with the legacy system's, rather than two independent
 * systems. The report names the pull it compared against by a fingerprint
 * of its rows, so two runs can say whether they read the same one.
 *
 * Rows are matched on fieldNumber — the identity printed on the pin, and the
 * key Andony's comparison joins on — counting only numbers that occur once on
 * each side, since a number the legacy file holds twice cannot be matched
 * honestly to either row. For every matched pair, each of the 63 columns is
 * compared as text, and each difference is given a kind (a blank filled,
 * Roman numerals, a country code, …; VALUE_KINDS). Each record is counted
 * twice over: by season, as every check in this repo is (CLAUDE.md: the active
 * seasons against the settled ones, on the record's own collecting date, its
 * first day, using the store's own line `season.active_since`), for this
 * module's own report; and by program (src/legacy-program.ts), which is what
 * the staff pages built on it read (beeline-z0pi). A number only one side
 * holds is a difference about the whole record, kinded by why. The rulings
 * (`ingest/legacy-export-rulings.csv`) then say which differences are
 * explained; what is left is the report.
 */

/** One (exported, legacy) pair, how often it occurs, and a record it occurs on. */
export interface Example {
  exported: string;
  legacy: string;
  n: number;
  /** The lowest field number carrying this pair: a record to look at, and the key Andony's comparison joins on. */
  fieldNumber: string;
}

export interface ColumnDifference {
  column: string;
  active: number;
  settled: number;
  /** The commonest pairs, to say what kind of difference it is; empty where the column names a person or a place. */
  examples: Example[];
  /** A few records to look at, whatever the column: the lowest field numbers. */
  fieldNumbers: string[];
}

/** Differences of one kind in one column that no ruling explains. */
export interface UnexplainedGroup extends ColumnDifference {
  kind: string;
}

/**
 * Every difference of one kind under one outcome, across the columns it
 * touches — the answer to "what kinds of difference are there, how many
 * records, and what do they look like" (GitHub #107). Counted in records
 * rather than differences, since a kind that touches four columns of one
 * record (collector_list_form) is one thing wrong with that record.
 */
export interface KindGroup {
  kind: string;
  /** The outcome of the rulings that explain the group, or `unexplained`. */
  outcome: string;
  /** The columns the kind touches, most affected first. */
  columns: string[];
  active: number;
  settled: number;
  /** The commonest pairs across the columns that may be quoted, each with its column. */
  examples: (Example & { column: string })[];
  fieldNumbers: string[];
}

export interface RulingResult {
  ruling: Ruling;
  active: number;
  settled: number;
  /**
   * `explains` while it matches something; a `beeline-wrong` ruling that
   * matches nothing is `retired` — the defect is gone — and any other that
   * matches nothing is `matches-nothing`, which is also how a misspelt one
   * shows itself.
   */
  status: "explains" | "retired" | "matches-nothing";
}

export interface ExportComparison {
  exported: number;
  legacy: number;
  /** The staged pull compared against: its row count and a hash of its rows. */
  reference: { rows: number; fingerprint: string };
  matched: { active: number; settled: number };
  /** The same pairs by program (src/legacy-program.ts); programs with none are absent. */
  matchedByProgram: Record<string, number>;
  onlyExported: number;
  onlyLegacy: number;
  /** Numbers held more than once on either side, left out of the match. */
  duplicated: number;
  /** Every difference by column, explained or not. */
  columns: ColumnDifference[];
  /** Every difference by kind and outcome, explained or not, in records. */
  kinds: KindGroup[];
  unexplained: { active: number; settled: number; groups: UnexplainedGroup[] };
  explained: { outcome: string; active: number; settled: number }[];
  rulings: RulingResult[];
}

// Columns whose values are a person's name, login, id or a coordinate:
// counted, never quoted, so the report can be pasted anywhere.
const IDENTIFYING = new Set([
  "userId", "userLogin", "firstName", "firstNameInitial", "lastName", "recordedBy", "identifiedBy",
  "decimalLatitude", "decimalLongitude", "locality", "url", "relatedResourceID",
]);

const MONTH_COLUMNS = ["month", "month2"];
const DATE_COLUMNS = ["day", "year", "day2", "year2", "verbatimEventDate", ...MONTH_COLUMNS];
const NAME_COLUMNS = ["genus", "subgenus", "specificEpithet", "scientificName", "genusVolDet", "speciesVolDet"];
const COLLECTOR_COLUMNS = ["recordedBy", "firstName", "lastName", "firstNameInitial"];
/** Every column legacy_occurrence_corrected reads through the corrections (ingest/promote-legacy.sql). */
const CORRECTABLE_COLUMNS = [
  "firstName", "lastName", "sampleId", "specimenId", "day", "month", "year", "day2", "month2", "year2",
  "decimalLatitude", "decimalLongitude", "coordinateUncertaintyInMeters", "verbatimElevation",
  "country", "stateProvince", "county", "locality", "samplingProtocol", "fieldNumber", "recordedBy",
];
/** Written from the collectors, so a corrected recordedBy changes them too (src/legacy-export.ts). */
const COLLECTOR_DERIVED_COLUMNS = ["firstName", "lastName", "firstNameInitial"];
/**
 * The columns the old system's records can be compared on: the export's minus `beelineModified`, which the old system
 * has no field for and which says only when Beeline last changed the row (GitHub #478). Compared, it would be a
 * difference on every record.
 */
const COMPARED_COLUMNS = LEGACY_EXPORT_COLUMNS.filter((c) => c !== "beelineModified");
/** Written from the first collector alone, so only a new first collector changes them. */
const FIRST_COLLECTOR_COLUMNS = ["userLogin", "userId"];
/** Written from the date, so a corrected date changes them too. */
const DATE_DERIVED_COLUMNS = ["verbatimEventDate", "startDayofYear", "endDayofYear"];
const DATE_FIELDS = ["day", "month", "year", "day2", "month2", "year2"];
/** What a specimen takes from its sample rather than its own record: the place, point, dates and number. */
const SAMPLE_COLUMNS = [
  "sampleId", ...DATE_FIELDS, ...DATE_DERIVED_COLUMNS, "decimalLatitude", "decimalLongitude",
  "coordinateUncertaintyInMeters", "coordinateSource", "verbatimElevation", "country", "stateProvince", "county",
  "locality", "samplingProtocol", "url", "occurrenceRemarks",
];
/** The volunteer's identification, which the old Beeline kept beside the expert's. */
const VOLUNTEER_COLUMNS = ["familyVolDet", "genusVolDet", "speciesVolDet", "sexVolDet", "casteVolDet"];
/** Sex and caste, the expert's and the volunteer's: each the column it is read from, and the column it is read with. */
const SEX_CASTE = [
  { column: "sex", macro: "legacy_sex_of", with: "caste" },
  { column: "caste", macro: "legacy_caste_of", with: "sex" },
  { column: "sexVolDet", macro: "legacy_sex_of", with: "casteVolDet" },
  { column: "casteVolDet", macro: "legacy_caste_of", with: "sexVolDet" },
] as const;
const IDENTIFICATION_COLUMNS = ["family", "genus", "subgenus", "specificEpithet", "scientificName", "taxonRank", "identifiedBy"];
/** The plant columns: the sample's floral host as the store holds it, with its lineage (beeline-qpys). */
const PLANT_COLUMNS = ["phylumPlant", "orderPlant", "familyPlant", "genusPlant", "speciesPlant", "taxonRankPlant"];
const PLANT_HIGHER_COLUMNS = ["phylumPlant", "orderPlant", "familyPlant"];
const ROMAN = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI", "XII"];

const list = (xs: readonly string[]) => xs.map((x) => `'${x}'`).join(", ");
/** A month the legacy file may spell in Roman numerals, as a number. */
const monthNumber = (x: string) =>
  `CASE upper(trim(${x})) ${ROMAN.map((r, i) => `WHEN '${r}' THEN '${i + 1}'`).join(" ")} ELSE trim(${x}) END`;
/** Roman months inside a Y-M-D date, as numbers: 2022-VI-26 → 2022-6-26. */
const deRoman = (x: string) => ROMAN.reduce((acc, r, i) => `replace(${acc}, '-${r}-', '-${i + 1}-')`, x);
/** The same for a leading month in M/D/Y: VIII/25/2024 → 8/25/2024. */
const deRomanMdy = (x: string) => ROMAN.reduce((acc, r, i) => `regexp_replace(${acc}, '^${r}/', '${i + 1}/')`, x);
/**
 * The date a record's season is judged on: its first collecting day, as the
 * store judges a sample on `date_start` (schema/102), so a trap set in
 * December and emptied in January is December's season. A record whose first
 * day does not parse falls back to its last. `t` is the alias of a table with
 * the template's date columns.
 */
export const seasonDate = (t: string) => `coalesce(
    try_cast(concat(${t}."year", '-', ${monthNumber(`${t}."month"`)}, '-', ${t}."day") AS DATE),
    try_cast(concat(${t}."year2", '-', ${monthNumber(`${t}."month2"`)}, '-', ${t}."day2") AS DATE))`;
const isoDay = (x: string, format: string) => `strftime(try_strptime(${x}, '${format}'), '%Y-%m-%d')`;
/** A date or a date range, as `start/end` in ISO; NULL when it is neither. */
const dateRange = (raw: string) => {
  const x = `trim(${deRomanMdy(`trim(${deRoman(raw)})`)})`;
  const ymd = (s: string) => isoDay(s, "%Y-%m-%d");
  const a = ymd(`split_part(${x}, '/', 1)`);
  const b = ymd(`split_part(${x}, '/', 2)`);
  const mdy = isoDay(x, "%m/%d/%Y");
  return `CASE
    WHEN regexp_full_match(${x}, '\\d{4}-\\d{1,2}-\\d{1,2}') THEN concat(${ymd(x)}, '/', ${ymd(x)})
    WHEN regexp_full_match(${x}, '\\d{4}-\\d{1,2}-\\d{1,2}/\\d{4}-\\d{1,2}-\\d{1,2}') AND ${a} IS NOT NULL AND ${b} IS NOT NULL
      THEN concat(${a}, '/', ${b})
    WHEN regexp_full_match(${x}, '\\d{1,2}/\\d{1,2}/\\d{4}') AND ${mdy} IS NOT NULL THEN concat(${mdy}, '/', ${mdy})
  END`;
};
const squash = (x: string) => `trim(regexp_replace(${x}, '\\s+', ' ', 'g'))`;
// A subgenus is one capitalised word in brackets; anything else bracketed
// (an author and year) is not one.
const withoutSubgenus = (x: string) => `trim(regexp_replace(${x}, '\\s*\\([A-Z][a-z]+\\)', '', 'g'))`;
/**
 * Whether an identification names a species: an epithet in its epithet
 * column, or after the genus in its full name, past any subgenus and any
 * qualifier (Lasioglossum nr. tenax, whose epithet column the old Beeline left
 * blank). An epithet is a whole lower-case word of three letters or more, so
 * sp., spp., indet. and "Not a bee" name none, and nor does a morphospecies
 * (Melissodes sp.1), which the model flattens to its genus anyway.
 */
export const namesSpecies = (epithet: string, name: string) =>
  `((trim(${epithet}) <> '' AND NOT regexp_full_match(lower(trim(${epithet})), '(sp|spp|indet|sp\\.|spp\\.|indet\\.|\\?)'))
    OR regexp_matches(${name}, '^[A-Z][a-z]+(\\s+\\([A-Z][a-z]+\\))?\\s+((cf|aff|nr)\\.\\s+)?[a-z][a-z-]{2,}(\\s|,|$)'))`;

const subgenusOf = (x: string) => `regexp_extract(${x}, '\\(([A-Z][a-z]+)\\)', 1)`;
// A collector column as its list of names, written any way the legacy entry
// form allowed: the same split as promotion's legacy_name_list.
const collectors = (x: string) =>
  `list_transform(regexp_split_to_array(trim(${x}), '\\s*(\\||/|&|\\b(?i:and)\\b)\\s*'), lambda y: trim(y))`;

/**
 * The kind of one difference, over columns `column`, `exported` and `legacy`
 * (never NULL: blank is ''). First match wins; the order is VALUE_KINDS'.
 */
export const DIFFERENCE_KIND_SQL = `CASE
  WHEN legacy = '' THEN 'filled'
  WHEN exported = '' AND trim(legacy) = '' THEN 'whitespace'
  WHEN exported = '' THEN 'blanked'
  WHEN ${squash("exported")} = ${squash("legacy")} THEN 'whitespace'
  WHEN lower(${squash("exported")}) = lower(${squash("legacy")}) THEN 'case'
  WHEN try_cast(exported AS DOUBLE) = try_cast(legacy AS DOUBLE) THEN 'number_form'
  WHEN "column" IN (${list(MONTH_COLUMNS)})
       AND try_cast(${monthNumber("exported")} AS INTEGER) = try_cast(${monthNumber("legacy")} AS INTEGER) THEN 'date_form'
  WHEN "column" IN (${list(DATE_COLUMNS)}) AND ${dateRange("exported")} = ${dateRange("legacy")} THEN 'date_form'
  WHEN "column" = 'country' AND length(legacy) = 3 AND length(exported) = 2
       AND upper(left(legacy, 2)) = upper(exported) THEN 'country_code'
  WHEN "column" = 'firstNameInitial' AND replace(exported, '.', '') = replace(legacy, '.', '') THEN 'initial_form'
  WHEN "column" IN (${list(COLLECTOR_COLUMNS)}) AND (
         ${collectors("legacy")} = ${collectors("exported")}
      OR (len(${collectors("legacy")}) = 1 AND list_distinct(${collectors("exported")}) = ${collectors("legacy")})) THEN 'collector_list_form'
  WHEN "column" IN (${list(COLLECTOR_COLUMNS)})
       AND len(${collectors("exported")}) > len(${collectors("legacy")})
       AND list_has_all(${collectors("exported")}, ${collectors("legacy")}) THEN 'collector_added'
  WHEN "column" IN (${list(COLLECTOR_COLUMNS)})
       AND regexp_replace(lower(exported), '[^a-z0-9|]', '', 'g') = regexp_replace(lower(legacy), '[^a-z0-9|]', '', 'g') THEN 'name_spelling'
  WHEN "column" IN (${list(NAME_COLUMNS)}) AND (
         (${withoutSubgenus("exported")} = ${withoutSubgenus("legacy")} AND ${withoutSubgenus("exported")} <> '')
      OR (${subgenusOf("exported")} <> '' AND ${subgenusOf("exported")} = legacy)
      OR (${subgenusOf("legacy")} <> '' AND ${subgenusOf("legacy")} = exported)) THEN 'subgenus_form'
  WHEN "column" = 'scientificName' AND regexp_full_match(legacy, '\\S+\\s+sp\\.\\s*\\d+')
       AND regexp_full_match(exported, concat(regexp_extract(legacy, '^[A-Za-z]+', 0), '( \\([A-Z][a-z]+\\))?')) THEN 'morphospecies'
  WHEN "column" = 'scientificName' AND starts_with(legacy, concat(exported, ' '))
       AND regexp_full_match(substr(legacy, length(exported) + 2), '\\(?[A-Z].*\\d{4}\\)?')
       -- An author, not a subgenus and the epithet it lost: Bombus is not the
       -- authorship of Bombus (Pyrobombus) mixtus Cresson, 1878.
       AND NOT regexp_matches(substr(legacy, length(exported) + 2), '^\\([A-Z][a-z]+\\)\\s+[a-z]') THEN 'authorship'
  ELSE 'changed'
END`;

const sqlString = (s: string) => `'${s.replaceAll("'", "''")}'`;

/**
 * Compare the export at `exportPath` against the store's staged
 * legacy_occurrence, and explain what `rulings` explain. Values that could
 * identify a person never appear in the examples for the columns that name
 * one; counts say enough there.
 */
export async function compareLegacyExport(
  conn: DuckDBConnection,
  exportPath: string,
  rulings: readonly Ruling[] = [],
  /** The sample change log, where the edits people made in Beeline are read from; none, and none are recognised. */
  sampleChangesPath: string | null = null,
): Promise<ExportComparison> {
  await conn.run(`
    CREATE OR REPLACE TEMP TABLE cmp_export AS
    SELECT * FROM read_csv(${sqlString(exportPath)}, header = true, all_varchar = true, quote = '"', escape = '"')`);
  // Staging keeps the columns load-legacy chose (STAGING_COLUMNS), which
  // predate coordinateSource; a column it lacks is compared as blank.
  const stagedColumns = new Set(
    ((await (await conn.run(`SELECT column_name FROM duckdb_columns() WHERE table_name = 'legacy_occurrence'`)).getRows()) as [string][]).map(
      ([c]) => c,
    ),
  );
  const legacyValue = (c: string) => (stagedColumns.has(c) ? `coalesce(l."${c}", '')` : "''");
  // The program of every staged record, and of every specimen by field number
  // (src/legacy-program.ts): a pair is in the program of its specimen, and a
  // pair no specimen has a field number for in that of its staged record.
  await conn.run(`
    CREATE OR REPLACE TEMP TABLE cmp_legacy_program AS
    WITH ${PROGRAM_CTES}
    SELECT * FROM legacy_program`);
  await conn.run(`
    CREATE OR REPLACE TEMP TABLE cmp_specimen_program AS
    WITH ${PROGRAM_CTES}
    ${SPECIMEN_PROGRAM_SELECT}`);
  await conn.run(`
    CREATE OR REPLACE TEMP TABLE cmp_pairs AS
    WITH e AS (SELECT * FROM cmp_export WHERE "fieldNumber" IN (
               SELECT "fieldNumber" FROM cmp_export GROUP BY 1 HAVING count(*) = 1)),
         l AS (SELECT * FROM legacy_occurrence WHERE "fieldNumber" IN (
               SELECT "fieldNumber" FROM legacy_occurrence WHERE nullif("fieldNumber", '') IS NOT NULL
               GROUP BY 1 HAVING count(*) = 1))
    SELECT ${COMPARED_COLUMNS.map((c) => `coalesce(e."${c}", '') AS "e_${c}", ${legacyValue(c)} AS "l_${c}"`).join(", ")},
           ${seasonDate("e")} >= (SELECT active_since FROM season) AS active_season,
           coalesce(sp.program, lp.program) AS program
    FROM e JOIN l ON l."fieldNumber" = e."fieldNumber"
    LEFT JOIN cmp_specimen_program sp ON sp.field_number = e."fieldNumber"
    LEFT JOIN cmp_legacy_program lp ON lp._id = l._id`);
  const one = async (sql: string) => Number(((await (await conn.run(sql)).getRows()) as [[bigint]])[0]![0]);
  const exported = await one("SELECT count(*) FROM cmp_export");
  const legacy = await one("SELECT count(*) FROM legacy_occurrence");
  const active = await one("SELECT count(*) FROM cmp_pairs WHERE active_season");
  const settled = await one("SELECT count(*) FROM cmp_pairs WHERE NOT coalesce(active_season, false)");
  const matchedByProgram = Object.fromEntries(
    ((await (await conn.run(`SELECT program, count(*) FROM cmp_pairs GROUP BY 1`)).getRows()) as [string, bigint][]).map(([p, n]) => [p, Number(n)]),
  );
  const onlyExported = await one(`SELECT count(*) FROM cmp_export e WHERE NOT EXISTS
                                    (SELECT 1 FROM legacy_occurrence l WHERE l."fieldNumber" = e."fieldNumber")`);
  const onlyLegacy = await one(`SELECT count(*) FROM legacy_occurrence l WHERE nullif(l."fieldNumber", '') IS NOT NULL
                                  AND NOT EXISTS (SELECT 1 FROM cmp_export e WHERE e."fieldNumber" = l."fieldNumber")`);
  const duplicated = await one(`SELECT count(*) FROM (
      SELECT "fieldNumber" FROM cmp_export GROUP BY 1 HAVING count(*) > 1
      UNION SELECT "fieldNumber" FROM legacy_occurrence WHERE nullif("fieldNumber", '') IS NOT NULL
      GROUP BY 1 HAVING count(*) > 1)`);
  const [[fingerprint]] = (await (await conn.run(
    `SELECT coalesce(md5(string_agg(md5(CAST(l AS VARCHAR)), '' ORDER BY l._id)), '') FROM legacy_occurrence l`,
  )).getRows()) as [[string]];

  await loadEdits(conn, sampleChangesPath);
  await buildDifferences(conn);
  await attribute(conn, rulings);

  const columns: ColumnDifference[] = [];
  for (const c of COMPARED_COLUMNS) {
    const [[o, s]] = (await (await conn.run(`
      SELECT count(*) FILTER (WHERE active_season), count(*) FILTER (WHERE NOT active_season)
      FROM cmp_attributed WHERE "column" = ${sqlString(c)}`)).getRows()) as [[bigint, bigint]];
    if (Number(o) + Number(s) === 0) continue;
    const where = `"column" = ${sqlString(c)}`;
    columns.push({ column: c, active: Number(o), settled: Number(s), examples: await examples(conn, where, c), fieldNumbers: await fieldNumbers(conn, where) });
  }
  columns.sort((a, b) => b.active + b.settled - (a.active + a.settled) || a.column.localeCompare(b.column));

  const groupRows = (await (await conn.run(`
    SELECT "column", kind, count(*) FILTER (WHERE active_season), count(*) FILTER (WHERE NOT active_season)
    FROM cmp_attributed WHERE ruling_id IS NULL GROUP BY 1, 2`)).getRows()) as [string, string, bigint, bigint][];
  const groups: UnexplainedGroup[] = [];
  for (const [column, kind, o, s] of groupRows) {
    const where = `ruling_id IS NULL AND "column" = ${sqlString(column)} AND kind = ${sqlString(kind)}`;
    groups.push({ column, kind, active: Number(o), settled: Number(s), examples: await examples(conn, where, column), fieldNumbers: await fieldNumbers(conn, where) });
  }
  groups.sort((a, b) => b.active - a.active || b.settled - a.settled || a.column.localeCompare(b.column) || a.kind.localeCompare(b.kind));

  // By kind and outcome, in records: the outcome is the ruling's, so it is
  // joined in from a table of the rulings rather than carried per difference.
  await conn.run(`CREATE OR REPLACE TEMP TABLE cmp_outcome (ruling_id INTEGER, outcome TEXT)`);
  if (rulings.length > 0) {
    await conn.run(`INSERT INTO cmp_outcome VALUES ${rulings.map((r, i) => `(${i}, ${sqlString(r.outcome)})`).join(", ")}`);
  }
  await conn.run(`
    CREATE OR REPLACE TEMP VIEW cmp_kinded AS
    SELECT a.*, coalesce(o.outcome, 'unexplained') AS outcome
    FROM cmp_attributed a LEFT JOIN cmp_outcome o ON o.ruling_id = a.ruling_id`);
  const kindRows = (await (await conn.run(`
    WITH per_column AS (SELECT kind, outcome, "column", count(*) AS n FROM cmp_kinded GROUP BY ALL)
    SELECT k.kind, k.outcome,
           count(DISTINCT k.field_number) FILTER (WHERE k.active_season), count(DISTINCT k.field_number) FILTER (WHERE NOT k.active_season),
           (SELECT string_agg(c."column", ',' ORDER BY c.n DESC, c."column") FROM per_column c WHERE c.kind = k.kind AND c.outcome = k.outcome)
    FROM cmp_kinded k GROUP BY 1, 2`)).getRows()) as [string, string, bigint, bigint, string][];
  const kinds: KindGroup[] = [];
  for (const [kind, outcome, o, s, colList] of kindRows) {
    const cols = colList.split(",");
    const where = `kind = ${sqlString(kind)} AND outcome = ${sqlString(outcome)}`;
    const quotable = cols.filter((c) => !IDENTIFYING.has(c) && c !== RECORD_COLUMN);
    const exampleRows = quotable.length === 0 ? [] : (await (await conn.run(`
      SELECT "column", exported, legacy, count(*), min(field_number) FROM cmp_kinded
      WHERE ${where} AND "column" IN (${list(quotable)})
      GROUP BY 1, 2, 3 ORDER BY 4 DESC, 1, 2, 3 LIMIT 3`)).getRows()) as [string, string, string, bigint, string][];
    kinds.push({
      kind, outcome, columns: cols, active: Number(o), settled: Number(s),
      examples: exampleRows.map(([column, exported, legacy, n, fieldNumber]) => ({ column, exported, legacy, n: Number(n), fieldNumber })),
      fieldNumbers: await fieldNumbers(conn, where, "cmp_kinded"),
    });
  }
  const outcomeOrder = (x: string) => (x === "unexplained" ? -1 : OUTCOMES.indexOf(x as (typeof OUTCOMES)[number]));
  kinds.sort((a, b) => outcomeOrder(a.outcome) - outcomeOrder(b.outcome) || b.active + b.settled - (a.active + a.settled) || a.kind.localeCompare(b.kind));

  const perRuling = new Map(
    ((await (await conn.run(`
      SELECT ruling_id, count(*) FILTER (WHERE active_season), count(*) FILTER (WHERE NOT active_season)
      FROM cmp_attributed WHERE ruling_id IS NOT NULL GROUP BY 1`)).getRows()) as [number, bigint, bigint][]).map(
      ([id, o, s]) => [Number(id), { active: Number(o), settled: Number(s) }],
    ),
  );
  const results: RulingResult[] = rulings.map((ruling, i) => {
    const n = perRuling.get(i) ?? { active: 0, settled: 0 };
    const status = n.active + n.settled > 0 ? "explains" : ruling.outcome === "beeline-wrong" ? "retired" : "matches-nothing";
    return { ruling, ...n, status };
  });
  const explained = OUTCOMES.map((outcome) => {
    const mine = results.filter((r) => r.ruling.outcome === outcome);
    return { outcome, active: mine.reduce((t, r) => t + r.active, 0), settled: mine.reduce((t, r) => t + r.settled, 0) };
  }).filter((x) => x.active + x.settled > 0);

  return {
    exported,
    legacy,
    reference: { rows: legacy, fingerprint },
    matched: { active, settled },
    matchedByProgram,
    onlyExported,
    onlyLegacy,
    duplicated,
    columns,
    kinds,
    unexplained: {
      active: groups.reduce((t, g) => t + g.active, 0),
      settled: groups.reduce((t, g) => t + g.settled, 0),
      groups,
    },
    explained,
    rulings: results,
  };
}

/**
 * cmp_difference: one row per difference — a matched record's column that
 * differs, or a record only one side holds — with its kind and season.
 */
/** The legacy place columns, as promotion names them in a within_sample_disagreement finding. */
const PLACE_FINDING_FIELD: Record<string, string> = {
  country: "country",
  stateProvince: "state_province",
  county: "county",
  locality: "locality",
  samplingProtocol: "protocol",
};

/**
 * What the store knows about a difference that its two values cannot say
 * (Peter, 2026-10-04), so one ruling covers the case for good rather than a
 * list of field numbers every new pull adds to:
 *   collector_alias      the legacy collector, spelled as ingest/collector-aliases.csv
 *                        corrects it, is who Beeline wrote — and the record's name
 *                        parts differ for the same reason
 *   taxon_alias          the legacy genus or epithet is a misspelling
 *                        ingest/taxon-aliases.csv corrects to what Beeline wrote
 *   subgenus_form        (also from the values alone) a genus column holding only
 *                        '(Peponapis)', exported as the genus the tree files it under
 *   staff_correction     the legacy row as staff corrected it says what Beeline wrote,
 *                        and the columns written from a date they corrected
 *   collector_order_contradicted  a record whose recordedBy and name columns
 *                        list its pair in opposite orders
 *   initial_from_surname an initial the legacy record took from the family name
 *   label_name           the initials a label name gives, or the derived one beside it
 *   newer_determination  the specimen's newest expert determination came from
 *                        Ecdysis or Beeline, so the legacy system never received it;
 *                        for sex and caste, the newest that states one
 *   newer_volunteer_determination  the same for the volunteer's identification:
 *                        from a worksheet or made in Beeline
 *   second_print         carried from the specimen's other old record, a second
 *                        print the one-time repair tied to it
 *   sex_caste_vocabulary sex and caste as promotion reads the legacy pair
 *   repair_placed        a record promotion held back, placed by the one-time repair
 *                        in its sample, whose values it takes
 *   reprinted            the label's print date is a later printing's
 *   unidentified_sex_dropped  the old record's sex or caste where no expert identified
 *                        it, an entry default from 2023, no longer carried
 *   subgenus_dropped     a subgenus lost when a newer expert identification replaced
 *                        the old record's
 *   subgenus_discoverlife the subgenus Discover Life files the newer expert
 *                        identification's species under, written in place of the
 *                        old record's blank or different one (beeline-2zst)
 *   coarser_determination the newest expert identification names less than the old
 *   one_day_range        an end the legacy record wrote on its start day, blank here
 *   standin_replaced     the legacy point was a stand-in for an obscured observation's
 *                        true point, which Beeline holds instead (beeline-b34)
 *   staff_point          staff set the sample's own point (sample_location_override), and
 *                        its place, accuracy and elevation went with it: the export writes
 *                        the sample's, not each old record's (beeline-kgyd.4.2)
 *   bc_district          a BC sample's county follows the regional district its point lies
 *                        in (sample_county_follows_district), so the export writes the
 *                        sample's, not each old record's (beeline-glt4); only where the
 *                        file wrote the sample's county and the old records agree about
 *                        the point
 *   edited_in_beeline    a person set the sample's locality, state or county in new
 *                        Beeline, and the sample's history says so: the file writes the
 *                        value they set (beeline-rj2t)
 *   login_renamed        both sides carry the same iNaturalist user id
 *   sample_disagreement  promotion found the legacy rows of this specimen's sample
 *                        disagreeing about this field, and the sample keeps one value
 *                        (never the plant: a row of such a sample writes its own plant,
 *                        beeline-qpys)
 *   staff_host           staff set the sample's floral host, or said it has none
 *                        (sample_host_override), so the plant columns are theirs
 *   not_a_plant          the old record's plant is not a plant (its phylum is not
 *                        Tracheophyta), and the store holds no floral host
 *   host_follows_observation  the sample's floral host follows its iNaturalist
 *                        observation, which names a plant the old record does not
 *   plant_form           the same plant, written another way: a whole name in the
 *                        genus column, an epithet alone, a rank left blank
 *   taxonomy_moved       the same plant, in another family, order or phylum than
 *                        the old record gave: the taxon cache's lineage differs
 *   claim_without_plant  the old record claimed a visit to a plant, or one near the trap,
 *                        and the sample has no floral host
 *   visit_stated         the old record gave no relationship to the plant and the
 *                        sample has a floral host, so the file says "visits flowers of"
 */
async function kindFromStore(conn: DuckDBConnection): Promise<void> {
  const fold = (x: string) => `regexp_replace(lower(${x}), '[^a-z0-9]', '', 'g')`;
  if ((await one(conn, `SELECT count(*) FROM duckdb_tables() WHERE table_name = 'legacy_collector_alias'`)) > 0) {
    await conn.run(`
      UPDATE cmp_value_difference d SET kind = 'collector_alias'
      FROM (
        SELECT p.field_number, string_agg(coalesce(a.person, p.part), ' | ' ORDER BY p.idx) AS corrected
        FROM (SELECT field_number, unnest(string_split(legacy, ' | ')) AS part, generate_subscripts(string_split(legacy, ' | '), 1) AS idx
              FROM cmp_value_difference WHERE "column" = 'recordedBy') p
        LEFT JOIN legacy_collector_alias a ON ${fold("a.alias")} = ${fold("p.part")}
        GROUP BY p.field_number
      ) m
      WHERE d.field_number = m.field_number AND d."column" = 'recordedBy' AND m.corrected = d.exported`);
    // A record's name parts differ for the alias's reason only where they
    // spell the very name the alias corrects — 'Brendon' and 'McGarry' of
    // 'Brendon McGarry' — and its initials follow from those first names.
    // A part that is wrong some other way stays what it is (CodeRabbit on #130).
    await conn.run(`
      CREATE OR REPLACE TEMP TABLE cmp_name_parts AS
      SELECT field_number,
             ${fold("string_agg(concat(f, l), '' ORDER BY i)")} = ${fold("any_value(recorded_by)")} AS spelled,
             string_agg(concat(upper(left(f, 1)), '.'), ' | ' ORDER BY i) = any_value(initials) AS initials_follow
      FROM (
        SELECT p."e_fieldNumber" AS field_number, p."l_recordedBy" AS recorded_by, p."l_firstNameInitial" AS initials,
               unnest(string_split(p."l_firstName", ' | ')) AS f, unnest(string_split(p."l_lastName", ' | ')) AS l,
               generate_subscripts(string_split(p."l_firstName", ' | '), 1) AS i
        FROM cmp_pairs p
        WHERE p."e_fieldNumber" IN (SELECT field_number FROM cmp_value_difference WHERE "column" = 'recordedBy' AND kind = 'collector_alias'))
      GROUP BY field_number`);
    await conn.run(`
      UPDATE cmp_value_difference d SET kind = 'collector_alias'
      FROM cmp_name_parts n
      WHERE n.field_number = d.field_number AND n.spelled
        AND (d."column" IN ('firstName', 'lastName') OR (d."column" = 'firstNameInitial' AND n.initials_follow))`);
  }
  // A genus spelled as an alias's written form and exported as its name; an
  // epithet the same, read with the record's genus beside it, since a species
  // alias names both (ingest/parse-names.sql).
  if ((await one(conn, `SELECT count(*) FROM duckdb_tables() WHERE table_name = 'legacy_taxon_alias'`)) > 0) {
    await conn.run(`
      UPDATE cmp_value_difference d SET kind = 'taxon_alias'
      WHERE d.kind = 'changed' AND d."column" IN ('genus', 'genusVolDet')
        AND EXISTS (SELECT 1 FROM legacy_taxon_alias a
                    WHERE a.rank = 'genus' AND a.alias = trim(d.legacy) AND a.name = d.exported)`);
    await conn.run(`
      UPDATE cmp_value_difference d SET kind = 'taxon_alias'
      FROM cmp_pairs p, legacy_taxon_alias a
      WHERE d.kind = 'changed' AND d."column" IN ('specificEpithet', 'speciesVolDet')
        AND p."e_fieldNumber" = d.field_number AND a.rank = 'species'
        AND a.alias = concat_ws(' ', trim(CASE d."column" WHEN 'specificEpithet' THEN p."l_genus" ELSE p."l_genusVolDet" END), trim(d.legacy))
        AND a.name = concat_ws(' ', CASE d."column" WHEN 'specificEpithet' THEN p."e_genus" ELSE p."e_genusVolDet" END, d.exported)`);
  }
  // A genus column holding only a bracketed subgenus, '(Peponapis)', which
  // promotion files under the genus the tree holds it in: the same form as
  // 'Xenoglossa (Peponapis)', missing the half the values alone would show.
  await conn.run(`
    UPDATE cmp_value_difference d SET kind = 'subgenus_form'
    WHERE d.kind = 'changed' AND d."column" IN ('genus', 'genusVolDet')
      AND regexp_full_match(trim(d.legacy), '\\([A-Z][a-z]+\\)')
      AND EXISTS (SELECT 1 FROM animal a
                  WHERE a.rank = 'subgenus' AND a.scientific_name = concat(d.exported, ' ', trim(d.legacy)))`);
  // An end the legacy record wrote on the day it started, which Beeline,
  // writing an end only for a range, leaves blank with its day of the year.
  await conn.run(`
    UPDATE cmp_value_difference d SET kind = 'one_day_range'
    WHERE d.kind = 'blanked' AND d."column" IN ('day2', 'month2', 'year2', 'startDayofYear', 'endDayofYear')
      AND EXISTS (SELECT 1 FROM cmp_pairs p
                  WHERE p."e_fieldNumber" = d.field_number AND p."l_year2" = p."l_year"
                    AND p."l_month2" = p."l_month" AND p."l_day2" = p."l_day")`);
  // A staff correction (ADR 0004): the legacy row as corrected says what
  // Beeline wrote, and the row as staged does not.
  if ((await one(conn, `SELECT count(*) FROM duckdb_views() WHERE view_name = 'legacy_occurrence_corrected'`)) > 0) {
    await conn.run(`
      UPDATE cmp_value_difference d SET kind = 'staff_correction'
      WHERE d."column" IN (${list(CORRECTABLE_COLUMNS)})
        AND EXISTS (
          SELECT 1 FROM legacy_occurrence o JOIN legacy_occurrence_corrected c ON c._id = o._id
          WHERE o."fieldNumber" = d.field_number
            AND (${CORRECTABLE_COLUMNS.map((c) => `(d."column" = ${sqlString(c)} AND c."${c}" = d.exported AND c."${c}" IS DISTINCT FROM o."${c}")`).join("\n              OR ")}))`);
    // And the columns written from the collectors where staff corrected a
    // record's collectors and the export wrote them as corrected: the name
    // columns and the initials; and the first collector's login and id where
    // staff put someone else first, decided by person as the export decides
    // it (the sample's first collector is not whom promotion read the record's
    // names as), so a login renamed under an unchanged first collector stays
    // login_renamed.
    await conn.run(`
      UPDATE cmp_value_difference d SET kind = 'staff_correction'
      WHERE (d."column" IN (${list(COLLECTOR_DERIVED_COLUMNS)})
             OR (d."column" IN (${list(FIRST_COLLECTOR_COLUMNS)})
                 AND EXISTS (SELECT 1 FROM legacy_occurrence o JOIN legacy_occurrence_corrected c ON c._id = o._id
                             JOIN legacy_specimen_number n ON n._id = o._id
                             JOIN sample_primary_collector pc ON pc.sample_id = n.sample_id
                             LEFT JOIN legacy_person_map pm ON pm.fn IS NOT DISTINCT FROM nullif(trim(c."firstName"), '')
                                                           AND pm.ln IS NOT DISTINCT FROM nullif(trim(c."lastName"), '')
                             WHERE o."fieldNumber" = d.field_number
                               AND pm.person_id IS DISTINCT FROM pc.person_id)))
        AND EXISTS (
          SELECT 1 FROM legacy_occurrence o JOIN legacy_occurrence_corrected c ON c._id = o._id
          JOIN cmp_pairs p ON p."e_fieldNumber" = o."fieldNumber"
          WHERE o."fieldNumber" = d.field_number
            AND c."recordedBy" IS DISTINCT FROM o."recordedBy"
            AND c."recordedBy" = p."e_recordedBy")`);
    // And the columns written from a date a correction changed, where the
    // date the export wrote is the corrected one: then they follow from it,
    // and any other value of theirs is something else (CodeRabbit on #352).
    // Each written as the export writes it (src/legacy-export.ts): the range
    // or the one day, and the days of the year only for a range.
    const start = `try_cast(concat(c."year", '-', ${monthNumber('c."month"')}, '-', c."day") AS DATE)`;
    const end = `coalesce(try_cast(concat(c."year2", '-', ${monthNumber('c."month2"')}, '-', c."day2") AS DATE), ${start})`;
    // The date the export wrote: its start, and its end where it wrote one,
    // which it does only for a range, so a corrected one-day sample is blank there.
    const exportedStart = `try_cast(concat(p."e_year", '-', p."e_month", '-', p."e_day") AS DATE)`;
    const exportedEnd = `try_cast(concat(p."e_year2", '-', p."e_month2", '-', p."e_day2") AS DATE)`;
    const datesAgree = `${exportedStart} = ${start}
            AND (CASE WHEN ${end} > ${start} THEN ${exportedEnd} = ${end} ELSE ${exportedEnd} IS NULL END)`;
    const derived = `CASE d."column"
        WHEN 'verbatimEventDate' THEN CASE WHEN ${end} > ${start}
          THEN concat(strftime(${start}, '%Y-%-m-%-d'), '/', strftime(${end}, '%Y-%-m-%-d'))
          ELSE strftime(${start}, '%-m/%-d/%Y') END
        WHEN 'startDayofYear' THEN CASE WHEN ${end} > ${start} THEN CAST(dayofyear(${start}) AS VARCHAR) ELSE '' END
        WHEN 'endDayofYear' THEN CASE WHEN ${end} > ${start} THEN CAST(dayofyear(${end}) AS VARCHAR) ELSE '' END
      END`;
    await conn.run(`
      UPDATE cmp_value_difference d SET kind = 'staff_correction'
      WHERE d."column" IN (${list(DATE_DERIVED_COLUMNS)}) AND d.kind IN ('changed', 'filled', 'blanked')
        AND EXISTS (
          SELECT 1 FROM legacy_occurrence o JOIN legacy_occurrence_corrected c ON c._id = o._id
          JOIN cmp_pairs p ON p."e_fieldNumber" = o."fieldNumber"
          WHERE o."fieldNumber" = d.field_number
            AND (${DATE_FIELDS.map((c) => `c."${c}" IS DISTINCT FROM o."${c}"`).join(" OR ")})
            AND ${datesAgree}
            AND ${derived} = d.exported)`);
  }
  // A legacy record that contradicts itself about its pair's order: its name
  // columns list them in the order Beeline wrote and its recordedBy in the
  // other ("B | A" beside "A | B"), so no order matches it.
  await conn.run(`
    UPDATE cmp_value_difference d SET kind = 'collector_order_contradicted'
    WHERE d.kind = 'changed' AND d."column" = 'recordedBy'
      AND list_sort(${collectors("d.exported")}) = list_sort(${collectors("d.legacy")})
      AND EXISTS (SELECT 1 FROM cmp_pairs p
                  WHERE p."e_fieldNumber" = d.field_number AND len(${collectors('p."e_firstName"')}) > 1
                    AND ${collectors('p."l_firstName"')} = ${collectors('p."e_firstName"')}
                    -- and the family names agree, written once for both where they share it
                    AND (${collectors('p."l_lastName"')} = ${collectors('p."e_lastName"')}
                         OR (len(${collectors('p."l_lastName"')}) = 1
                             AND list_distinct(${collectors('p."e_lastName"')}) = ${collectors('p."l_lastName"')})))`);
  // An initial the legacy record took from the family name: T. for an A.
  await conn.run(`
    UPDATE cmp_value_difference d SET kind = 'initial_from_surname'
    WHERE d.kind = 'changed' AND d."column" = 'firstNameInitial'
      AND EXISTS (SELECT 1 FROM cmp_pairs p
                  WHERE p."e_fieldNumber" = d.field_number
                    AND p."l_firstNameInitial" = concat(upper(left(trim(p."l_lastName"), 1)), '.')
                    AND p."l_firstNameInitial" <> concat(upper(left(trim(p."l_firstName"), 1)), '.')
                    AND d.exported = concat(upper(left(trim(p."e_firstName"), 1)), '.'))`);
  // The initials a person's label name gives (J.M. of a label name in that
  // form), or the derived one beside a label name printed as written (AC).
  await conn.run(`
    UPDATE cmp_value_difference d SET kind = 'label_name'
    WHERE d.kind IN ('changed', 'collector_alias') AND d."column" = 'firstNameInitial'
      AND EXISTS (SELECT 1 FROM specimen sp
                  JOIN sample_primary_collector pc ON pc.sample_id = sp.sample_id
                  JOIN person p ON p.entity_id = pc.person_id
                  WHERE sp.field_number = d.field_number AND nullif(trim(p.label_name), '') IS NOT NULL
                    AND (
                      -- The initials the label name gives: J.M. of 'J.M. Family'.
                      (nullif(regexp_extract(trim(p.label_name), '^((?:\\p{Lu}\\.)+) ', 1), '') = d.exported)
                      -- Or a label name printed as written, whose initials the legacy
                      -- record kept whole (AC of 'AC Family') beside the derived one.
                      OR (d.exported = concat(upper(left(trim(p.given_name), 1)), '.')
                          AND d.legacy = split_part(trim(p.label_name), ' ', 1))))`);
  // An identification the legacy system never received: the specimen's
  // newest expert determination came from Ecdysis or an expert's sheet, or
  // was made in Beeline.
  // Only where the values alone said nothing more particular: a genus written
  // with its subgenus, an authorship or a capital is that, newer or not
  // (the audit of 2026-11-15, beeline-eznn).
  await conn.run(`
    UPDATE cmp_value_difference d SET kind = 'newer_determination'
    WHERE d."column" IN (${list(IDENTIFICATION_COLUMNS)}) AND d.kind IN ('changed', 'filled', 'blanked')
      AND EXISTS (
        SELECT 1 FROM specimen sp
        JOIN (SELECT specimen_id, arg_max(channel, (recorded_at, entity_id)) AS channel
              FROM determination WHERE is_expert GROUP BY specimen_id) e ON e.specimen_id = sp.entity_id
        WHERE sp.field_number = d.field_number AND e.channel <> 'legacy_import')`);
  // A record promotion held back and the one-time repair placed in the one
  // sample it led to (beeline-iuva, GitHub #303): its point, dates and sample
  // number are its sample's, since the record's own were what held it back
  // or disagreed. Read off the blocking finding promotion still gives it, and
  // only for those columns: a later identification of the specimen keeps a
  // kind of its own (CodeRabbit on #352).
  if ((await one(conn, `SELECT count(*) FROM duckdb_views() WHERE view_name = 'legacy_promotion_finding'`)) > 0) {
    await conn.run(`
      UPDATE cmp_value_difference d SET kind = 'repair_placed'
      WHERE d.kind IN ('changed', 'filled', 'blanked') AND d."column" IN (${list(SAMPLE_COLUMNS)})
        AND EXISTS (
          SELECT 1 FROM legacy_occurrence o
          JOIN legacy_specimen_number n ON n._id = o._id
          JOIN legacy_promotion_finding f ON f._id = o._id AND f.severity = 'blocking'
          WHERE o."fieldNumber" = d.field_number)`);
  }
  // A label printed again (gh-218): the print date is the newest printing's,
  // whether the first printing was new Beeline's or the old Beeline's, and
  // only where it is that date as the export writes it (src/legacy-export.ts,
  // printed; CodeRabbit on #352).
  await conn.run(`
    UPDATE cmp_value_difference d SET kind = 'reprinted'
    WHERE d."column" = 'dateLabelPrint' AND d.kind = 'changed'
      AND EXISTS (SELECT 1 FROM specimen sp
                  JOIN printed_label_reprint pr ON pr.specimen_id = sp.entity_id
                  JOIN print_run r ON r.entity_id = pr.print_run_id AND r.printed_at IS NOT NULL AND r.canceled_at IS NULL
                  WHERE sp.field_number = d.field_number)
      AND d.exported = (SELECT strftime(timezone('America/Los_Angeles', max(r.printed_at)), '%-d-%b-%y')
                        FROM specimen sp
                        JOIN printed_label pl ON pl.specimen_id = sp.entity_id
                        JOIN print_run r ON r.entity_id = pl.print_run_id AND r.printed_at IS NOT NULL AND r.canceled_at IS NULL
                        WHERE sp.field_number = d.field_number)`);
  // Sex and caste from an expert determination the legacy system never
  // received: the newest expert determination stating one came from Ecdysis
  // or was made in Beeline, as the export reads them (src/legacy-export.ts,
  // stated). An Ecdysis identification often states a sex the legacy record
  // had otherwise: 7,270 records of the 2026-11-15 store went from male to
  // female this way, which the sex-vocabulary ruling had been taking for its
  // own (beeline-eznn).
  for (const col of ["sex", "caste"]) {
    await conn.run(`
      UPDATE cmp_value_difference d SET kind = 'newer_determination'
      WHERE d."column" = ${sqlString(col)} AND d.kind IN ('changed', 'filled', 'blanked')
        AND EXISTS (
          SELECT 1 FROM specimen sp
          JOIN (SELECT specimen_id, arg_max(channel, (recorded_at, entity_id)) AS channel
                FROM determination WHERE is_expert AND nullif(${col}, '') IS NOT NULL GROUP BY specimen_id) e
            ON e.specimen_id = sp.entity_id
          WHERE sp.field_number = d.field_number AND e.channel <> 'legacy_import')`);
  }
  // What a newer expert identification lost: the subgenus the old record
  // gave (now only where Discover Life gives the species none), and the species where the newest names only a genus. The newest
  // stands, so these are for the taxonomists to see, not to hide among the
  // newer identifications (the audit of 2026-11-15, beeline-eznn).
  // A record whose newest identification lost a rank the old one gave, a
  // species or a genus (Cicindela on 25020928, re-identified above genus):
  // coarser, in each column that names the bee.
  await conn.run(`
    CREATE OR REPLACE TEMP TABLE cmp_coarser AS
    SELECT DISTINCT p."e_fieldNumber" AS field_number FROM cmp_pairs p
    WHERE (${namesSpecies('p."l_specificEpithet"', 'p."l_scientificName"')} AND NOT ${namesSpecies('p."e_specificEpithet"', 'p."e_scientificName"')})
       OR (${withoutSubgenus('trim(p."l_genus")')} <> '' AND trim(p."e_genus") = '')`);
  // Only the columns that name the bee: a newer sex, caste or determiner on
  // such a record is an ordinary newer identification.
  await conn.run(`
    UPDATE cmp_value_difference d SET kind = 'coarser_determination'
    WHERE d.kind = 'newer_determination' AND d.field_number IN (SELECT field_number FROM cmp_coarser)
      AND d."column" IN ('family', 'genus', 'subgenus', 'specificEpithet', 'scientificName', 'taxonRank')`);
  // The subgenus a newer identification of the same genus does not give.
  await conn.run(`
    UPDATE cmp_value_difference d SET kind = 'subgenus_dropped'
    WHERE d."column" = 'subgenus' AND d.kind = 'newer_determination' AND d.exported = ''
      AND EXISTS (SELECT 1 FROM cmp_pairs p
                  WHERE p."e_fieldNumber" = d.field_number
                    AND lower(${withoutSubgenus('trim(p."l_genus")')}) = lower(${withoutSubgenus('trim(p."e_genus")')})
                    AND trim(p."e_genus") <> '')`);
  // The subgenus the newer identification's species is filed under (Discover
  // Life, beeline-2zst), written where the old record gave none or another, for an
  // identification to a species or finer.
  await conn.run(`
    UPDATE cmp_value_difference d SET kind = 'subgenus_discoverlife'
    WHERE d."column" = 'subgenus' AND d.kind = 'newer_determination' AND d.exported <> ''
      -- Only an identification to a species or finer: one made to the subgenus itself is the taxonomist's own word.
      AND EXISTS (SELECT 1 FROM cmp_pairs p WHERE p."e_fieldNumber" = d.field_number AND lower(trim(p."e_taxonRank")) IN ('species', 'subspecies'))`);
  // A volunteer's identification the legacy system never received: from a
  // worksheet (beeline-pbk) or made in Beeline. Never a value taken away: the
  // export writes the newest volunteer identification's sex even where it
  // states none, so a blank here is something else (the audit, beeline-eznn).
  await conn.run(`
    UPDATE cmp_value_difference d SET kind = 'newer_volunteer_determination'
    WHERE d."column" IN (${list(VOLUNTEER_COLUMNS)}) AND d.kind IN ('changed', 'filled') AND d.exported <> ''
      AND EXISTS (
        SELECT 1 FROM specimen sp
        JOIN (SELECT specimen_id, arg_max(channel, (recorded_at, entity_id)) AS channel
              FROM determination WHERE NOT is_expert GROUP BY specimen_id) v ON v.specimen_id = sp.entity_id
        WHERE sp.field_number = d.field_number AND v.channel <> 'legacy_import')`);
  // An identification carried from the specimen's other old record: a second
  // print that the one-time repair tied to it (beeline-iuva), where the
  // identification had been entered. Only where that record supplies the
  // value (CodeRabbit on #352): a name as it wrote it (a genus written with
  // its subgenus, Lasioglossum (Dialictus), is the genus), a sex or caste as
  // promotion reads its pair, and the columns the model writes from a name
  // (family, rank, the name in full, who determined it) only beside a genus
  // that qualifies.
  if ((await one(conn, `SELECT count(*) FROM duckdb_tables() WHERE table_name = 'legacy_duplicate_record'`)) > 0) {
    const tied = (cond: string) => `EXISTS (
            SELECT 1 FROM specimen sp
            JOIN legacy_duplicate_record r ON r.specimen_id = sp.entity_id
            JOIN legacy_occurrence o ON o._id = r._id
            WHERE sp.field_number = d.field_number AND (${cond}))`;
    const hasMacros = (await one(conn, `SELECT count(*) FROM duckdb_functions() WHERE function_name = 'legacy_sex_of'`)) > 0;
    for (const col of ["genus", "specificEpithet", "familyVolDet", "genusVolDet", "speciesVolDet"]) {
      await conn.run(`
        UPDATE cmp_value_difference d SET kind = 'second_print'
        WHERE d."column" = ${sqlString(col)} AND d.kind IN ('changed', 'filled')
          AND ${tied(`lower(${withoutSubgenus(`trim(o."${col}")`)}) = lower(${withoutSubgenus("trim(d.exported)")}) AND d.exported <> ''`)}`);
    }
    if (hasMacros) {
      for (const { column, macro, with: other } of SEX_CASTE) {
        await conn.run(`
          UPDATE cmp_value_difference d SET kind = 'second_print'
          WHERE d."column" = ${sqlString(column)} AND d.kind IN ('changed', 'filled')
            AND ${tied(`coalesce(${macro}(o."${column}", o."${other}"), '') = d.exported AND d.exported <> ''`)}`);
      }
    }
    // Beside a genus that qualifies, the columns written from the name: the
    // full name as the tied record wrote it or as its genus and epithet make
    // it, and the family, rank, subgenus and determiner as it wrote them, or
    // left blank there for the model's tree to fill (CodeRabbit on #352).
    await conn.run(`
      UPDATE cmp_value_difference d SET kind = 'second_print'
      WHERE d."column" IN ('family', 'taxonRank', 'scientificName', 'subgenus', 'identifiedBy') AND d.kind IN ('changed', 'filled')
        AND EXISTS (SELECT 1 FROM cmp_value_difference g
                    WHERE g.field_number = d.field_number AND g."column" = 'genus' AND g.kind = 'second_print')
        AND ${tied(`CASE d."column"
              WHEN 'scientificName' THEN lower(trim(o."scientificName")) = lower(trim(d.exported))
                OR lower(concat_ws(' ', ${withoutSubgenus('trim(o.genus)')}, nullif(trim(o."specificEpithet"), ''))) = lower(${withoutSubgenus("trim(d.exported)")})
              WHEN 'family' THEN trim(o.family) = '' OR lower(trim(o.family)) = lower(trim(d.exported))
              WHEN 'taxonRank' THEN trim(o."taxonRank") = '' OR lower(trim(o."taxonRank")) = lower(trim(d.exported))
              WHEN 'subgenus' THEN trim(o.subgenus) = '' OR lower(trim(o.subgenus)) = lower(trim(d.exported))
              ELSE lower(trim(o."identifiedBy")) = lower(trim(d.exported)) END`)}`);
  }
  // Sex and caste the old record gave where no expert identified it: from
  // 2023 an entry default (male), which the export no longer carries
  // (src/legacy-export.ts, expertNamed; Peter, 2026-11-15, beeline-eznn).
  await conn.run(`
    UPDATE cmp_value_difference d SET kind = 'unidentified_sex_dropped'
    WHERE d."column" IN ('sex', 'caste') AND d.kind = 'blanked'
      AND EXISTS (SELECT 1 FROM cmp_pairs p
                  WHERE p."e_fieldNumber" = d.field_number
                    AND concat(trim(p."l_family"), trim(p."l_genus"), trim(p."l_specificEpithet"), trim(p."l_scientificName")) = '')`);
  // Sex and caste in the model's vocabulary, by promotion's own reading of
  // the legacy pair (ingest/promote-determinations.sql): an abbreviation
  // spelled out, a caste in the sex column deciding it (a worker is female),
  // the old Beeline's Queen a gyne, a value outside the vocabulary dropped.
  // Only where that reading is what Beeline wrote, so any other change of
  // sex or caste is left for a ruling of its own.
  if ((await one(conn, `SELECT count(*) FROM duckdb_functions() WHERE function_name = 'legacy_sex_of'`)) > 0) {
    for (const { column, macro, with: other } of SEX_CASTE) {
      await conn.run(`
        UPDATE cmp_value_difference d SET kind = 'sex_caste_vocabulary'
        WHERE d."column" = ${sqlString(column)} AND d.kind IN ('changed', 'blanked', 'case', 'filled')
          AND EXISTS (SELECT 1 FROM cmp_pairs p
                      WHERE p."e_fieldNumber" = d.field_number
                        AND coalesce(${macro}(p."l_${column}", p."l_${other}"), '') = d.exported)`);
    }
  }
  // A stand-in point the legacy record printed, which promotion replaced with
  // the observation's true point (sample_location_standin, beeline-b34): the
  // point, its uncertainty and source, and the elevation read at the
  // stand-in, which is blank until derived again at the true point and
  // different after. A row's point counts as a stand-in where it is 100 m or
  // more from the sample's, as the view's own test is; the elevation goes for
  // every row of a sample that had one, since a corrected sample's rows that
  // already held the true point lost the elevation with the rest.
  await conn.run(`
    CREATE OR REPLACE TEMP TABLE cmp_standin_row AS
    SELECT p."e_fieldNumber" AS field_number, s.entity_id AS sample_id
    FROM cmp_pairs p
    JOIN specimen sp ON sp.field_number = p."e_fieldNumber"
    JOIN sample s ON s.entity_id = sp.sample_id
    JOIN sample_location l ON l.sample_id = s.entity_id
    JOIN observation_field f ON f.inat_id = s.inat_observation_id
    WHERE l.source = 'inat_trusted'
      AND (nullif(f.geoprivacy, 'open') IS NOT NULL OR nullif(f.taxon_geoprivacy, 'open') IS NOT NULL)
      AND 111195 * sqrt(power(try_cast(p."l_decimalLatitude" AS DOUBLE) - l.latitude, 2)
          + power((try_cast(p."l_decimalLongitude" AS DOUBLE) - l.longitude) * cos(radians(l.latitude)), 2)) >= 100`);
  await conn.run(`
    UPDATE cmp_value_difference d SET kind = 'standin_replaced'
    WHERE (d."column" IN ('decimalLatitude', 'decimalLongitude', 'coordinateUncertaintyInMeters', 'coordinateSource')
           AND d.field_number IN (SELECT field_number FROM cmp_standin_row))
       OR (d."column" = 'verbatimElevation'
           AND EXISTS (SELECT 1 FROM specimen sp JOIN cmp_standin_row r ON r.sample_id = sp.sample_id
                       WHERE sp.field_number = d.field_number))`);
  // A point staff set on the sample, which the export writes in place of
  // each old record's own: the point, its accuracy and source, the elevation
  // read at the old one, and the country, state and county that followed the
  // new one. Only a difference left unexplained, so a stand-in or a staff
  // correction of the record keeps the reason it already has.
  await conn.run(`
    UPDATE cmp_value_difference d SET kind = 'staff_point'
    WHERE d.kind IN ('changed', 'filled', 'blanked')
      AND d."column" IN ('decimalLatitude', 'decimalLongitude', 'coordinateUncertaintyInMeters', 'coordinateSource',
                         'verbatimElevation', 'country', 'stateProvince', 'county')
      AND EXISTS (SELECT 1 FROM specimen sp JOIN sample_location_override o ON o.sample_id = sp.sample_id
                  WHERE sp.field_number = d.field_number)`);
  // A BC sample's county, which follows the regional district its point lies
  // in: only a difference still unexplained, and only the county, so a US
  // county difference is never taken for it.
  await conn.run(`
    UPDATE cmp_value_difference d SET kind = 'bc_district'
    WHERE d.kind IN ('changed', 'filled', 'blanked')
      AND d."column" = 'county'
      -- Only where the file wrote the sample's county: not an old record's own, where the sample's old records
      -- disagree about the point, and not some third value.
      AND EXISTS (SELECT 1 FROM specimen sp
                  JOIN sample_county_follows_district b ON b.sample_id = sp.sample_id
                  JOIN sample s ON s.entity_id = sp.sample_id
                  WHERE sp.field_number = d.field_number AND d.exported IS NOT DISTINCT FROM s.county
                    AND (SELECT count(DISTINCT concat_ws(',', coalesce(CAST(try_cast(q."l_decimalLatitude" AS DOUBLE) AS VARCHAR), coalesce(q."l_decimalLatitude", '')),
                                                       coalesce(CAST(try_cast(q."l_decimalLongitude" AS DOUBLE) AS VARCHAR), coalesce(q."l_decimalLongitude", ''))))
                         FROM cmp_pairs q JOIN specimen sq ON sq.field_number = q."e_fieldNumber"
                         WHERE sq.sample_id = sp.sample_id) <= 1
                         -- The rows keep their own point only where the sample's point is an imported old one.
                         OR NOT EXISTS (SELECT 1 FROM sample_location l WHERE l.sample_id = sp.sample_id AND l.source = 'legacy_import'))`);
  await conn.run(`
    UPDATE cmp_value_difference d SET kind = 'login_renamed'
    WHERE d."column" = 'userLogin' AND d.kind = 'changed'
      AND EXISTS (SELECT 1 FROM cmp_pairs p
                  WHERE p."e_fieldNumber" = d.field_number AND p."e_userId" <> '' AND p."e_userId" = p."l_userId")`);
  await plantKinds(conn);
  // Only where Beeline wrote one of the values the merged rows disagreed
  // between: a value from anywhere else, a staff correction say, is not the
  // merge's doing (CodeRabbit on #130). promote-legacy.sql writes the finding
  // as '<field>: <value> | <value>', values sorted and blanks left out.
  const field = `CASE d."column" ${Object.entries(PLACE_FINDING_FIELD)
    .map(([c, f]) => `WHEN ${sqlString(c)} THEN ${sqlString(f)}`)
    .join(" ")} END`;
  await conn.run(`
    UPDATE cmp_value_difference d SET kind = 'sample_disagreement'
    WHERE d.kind IN ('changed', 'filled', 'blanked')
      AND d."column" IN (${Object.keys(PLACE_FINDING_FIELD).map(sqlString).join(", ")})
      AND EXISTS (
        SELECT 1 FROM specimen sp JOIN sample_promotion_finding f ON f.sample_id = sp.sample_id
        WHERE sp.field_number = d.field_number AND f.rule_name = 'within_sample_disagreement'
          AND starts_with(f.details, concat(${field}, ': '))
          AND list_contains(string_split(substr(f.details, length(${field}) + 3), ' | '), d.exported))`);
  // A place a person set in new Beeline: the sample's history says its newest change to the field was theirs, and the
  // file writes that value, which is the sample's now. Last, and only for a difference nothing above explained, so
  // a staff correction, a staff point or a disagreement between the old rows keeps its own reason.
  const historyField = `CASE d."column" ${Object.entries(EDITABLE_COLUMNS).map(([c, e]) => `WHEN ${sqlString(c)} THEN ${sqlString(e.field)}`).join(" ")} END`;
  const sampleValue = `CASE d."column" ${Object.entries(EDITABLE_COLUMNS).map(([c, e]) => `WHEN ${sqlString(c)} THEN coalesce(s.${e.sample}, '')`).join(" ")} END`;
  await conn.run(`
    UPDATE cmp_value_difference d SET kind = 'edited_in_beeline'
    WHERE d.kind IN ('changed', 'filled', 'blanked')
      AND d."column" IN (${Object.keys(EDITABLE_COLUMNS).map(sqlString).join(", ")})
      AND EXISTS (SELECT 1 FROM specimen sp
                  JOIN sample s ON s.entity_id = sp.sample_id
                  JOIN cmp_edit h ON h.sample_id = sp.sample_id AND h.field = ${historyField}
                  WHERE sp.field_number = d.field_number AND h.new_value = d.exported AND ${sampleValue} = d.exported)`);
}

/**
 * The sources of a sample's history that mean a person decided the value: an edit in the app, a correction made
 * through the API, and a samples file staff applied. The others are a pass of the system itself (promotion of the
 * old records or of observations, the reconcile, the coordinates job), whose values nobody chose.
 */
const PERSON_SOURCES: readonly SampleChangeSource[] = ["app", "api", "upload"];

/** The export columns whose value is the sample's own, by the history field that records a change to it. */
const EDITABLE_COLUMNS: Readonly<Record<string, { field: string; sample: string }>> = {
  locality: { field: "locality", sample: "locality" },
  stateProvince: { field: "state_province", sample: "state_province" },
  county: { field: "county", sample: "county" },
};

/**
 * cmp_edit: for each sample and each field above, the value its newest history entry set, where a person set it.
 * A field whose newest entry came from the system is not listed, so a person's edit that a later nightly pass
 * replaced explains nothing. Empty where there is no log.
 */
async function loadEdits(conn: DuckDBConnection, sampleChangesPath: string | null): Promise<void> {
  await conn.run(`CREATE OR REPLACE TEMP TABLE cmp_edit (sample_id INTEGER, field VARCHAR, new_value VARCHAR)`);
  if (sampleChangesPath === null) return;
  const read = duckdbReader(conn);
  const parts = await readSampleHistoryParts(read, sampleChangesPath);
  if (historyIsEmpty(parts)) return;
  const store = String((await read(STORE_IDENTITY_SQL))[0]?.identity ?? "");
  // As the export reads the history (src/legacy-export-history.ts): a sample is shown the entries filed under its id,
  // and, for older ones, under its reference, unless another sample stands on that reference.
  const states = await read(`
    SELECT sample_id, collector, sample_number, date_start,
           CASE WHEN collector IS NULL THEN 1 ELSE count(*) OVER (PARTITION BY collector, sample_number, date_start) END AS stands
    FROM (${SAMPLE_STATE_SQL}) t`);
  const fields = new Set(Object.values(EDITABLE_COLUMNS).map((c) => c.field));
  const appender = await conn.createAppender("cmp_edit", "main", "temp");
  try {
    for (const st of states) {
      const history = sampleHistory(
        parts.log,
        { store, id: String(st.sample_id), collector: st.collector == null ? null : String(st.collector), sample_number: String(st.sample_number), date_start: String(st.date_start) },
        Number(st.stands) > 1,
        parts.fresh,
      );
      // The history is newest first, so the first entry seen for a field is its newest change.
      const newest = new Map<string, (typeof history)[number]>();
      for (const c of history) if (fields.has(c.field) && c.old_value !== c.new_value && !newest.has(c.field)) newest.set(c.field, c);
      for (const [field, c] of newest) {
        if (!PERSON_SOURCES.includes(c.source)) continue;
        appender.appendInteger(Number(st.sample_id));
        appender.appendVarchar(field);
        appender.appendVarchar(c.new_value);
        appender.endRow();
      }
    }
  } finally {
    appender.closeSync();
  }
}

/**
 * Why the plant columns differ from the old record's (beeline-qpys). The file
 * writes the sample's floral host as the store holds it, so a difference has
 * one of a few causes, tried in this order: staff set the host; the old
 * record's plant is not a plant and the store holds none; the same plant is
 * written another way, or sits in another family now; the host follows its
 * observation, which names another plant. The two cases where the old record's
 * plant stands against the sample's (its rows name different plants, or the store
 * holds the same plant at a coarser rank) are written as the old record has them,
 * so no difference is left to explain (src/legacy-export.ts). A difference none of
 * these explains stays `changed`, `filled` or `blanked`, and is reported.
 */
async function plantKinds(conn: DuckDBConnection): Promise<void> {
  const plain = (x: string) => `lower(${squash(x)})`;
  const hasOverride = (await one(conn, `SELECT count(*) FROM duckdb_tables() WHERE table_name = 'sample_host_override'`)) > 0;
  // The plant an old record names, by the lowest rank it gives, written as old Beeline wrote it.
  const oldPlant = (col: (c: string) => string) => `CASE WHEN trim(${col("speciesPlant")}) LIKE '% %' THEN trim(${col("speciesPlant")})
                          WHEN trim(${col("genusPlant")}) LIKE '% %' THEN trim(${col("genusPlant")})
                          WHEN trim(${col("speciesPlant")}) <> '' THEN concat_ws(' ', nullif(trim(${col("genusPlant")}), ''), trim(${col("speciesPlant")}))
                          ELSE coalesce(nullif(trim(${col("genusPlant")}), ''), nullif(trim(${col("familyPlant")}), ''), nullif(trim(${col("orderPlant")}), ''),
                                        nullif(trim(${col("phylumPlant")}), ''), '') END`;
  // The plant as each side names it: the lowest rank it gives, written as old
  // Beeline wrote it. A whole name in the genus column, or an epithet alone
  // beside a genus, is the name it spells (src/legacy-export.ts, samePlant).
  await conn.run(`
    CREATE OR REPLACE TEMP TABLE cmp_plant_pair AS
    SELECT p."e_fieldNumber" AS field_number,
           p."l_phylumPlant" AS l_phylum, p."l_taxonRankPlant" AS l_rank, p."e_genusPlant" AS e_genus, p."e_speciesPlant" AS e_species, p."e_taxonRankPlant" AS e_rank,
           ${plain(oldPlant((c) => `p."l_${c}"`))} AS old_plant,
           ${plain(`coalesce(nullif(p."e_speciesPlant", ''), nullif(p."e_genusPlant", ''), nullif(p."e_familyPlant", ''),
                             nullif(p."e_orderPlant", ''), nullif(p."e_phylumPlant", ''), '')`)} AS new_plant
    FROM cmp_pairs p
    WHERE p."e_fieldNumber" IN (SELECT field_number FROM cmp_value_difference WHERE "column" IN (${list(PLANT_COLUMNS)}))`);
  await conn.run(`
    CREATE OR REPLACE TEMP TABLE cmp_plant_context AS
    SELECT sp.field_number,
           ${hasOverride ? "EXISTS (SELECT 1 FROM sample_host_override o WHERE o.sample_id = s.entity_id)" : "false"} AS staff_host,
           -- The sample holds the very taxon its observation names, so the host is the observation's.
           EXISTS (SELECT 1 FROM observation_host f WHERE f.inat_id = s.inat_observation_id
                     AND f.host_taxon_id IS NOT NULL AND f.host_taxon_id = s.host_inat_taxon_id) AS follows
    FROM specimen sp JOIN sample s ON s.entity_id = sp.sample_id
    WHERE sp.field_number IN (SELECT field_number FROM cmp_plant_pair)`);
  const unsettled = `d."column" IN (${list(PLANT_COLUMNS)}) AND d.kind IN ('changed', 'filled', 'blanked')`;
  const ctx = (cond: string) => `EXISTS (SELECT 1 FROM cmp_plant_context c WHERE c.field_number = d.field_number AND (${cond}))`;
  const pair = (cond: string) => `EXISTS (SELECT 1 FROM cmp_plant_pair q WHERE q.field_number = d.field_number AND (${cond}))`;
  const sameName = `q.old_plant <> '' AND q.old_plant = q.new_plant`;
  // A family, order or phylum that went blank where the plant's rank is at or below that level
  // is a lineage the cache could not give, nobody's doing but the cache's. Blank above that level
  // is right: a class has no family, and an epifamily no genus.
  const FAMILY_RANKS = ["supertribe", "tribe", "subtribe", "subfamily", "family", "genus", "subgenus", "section", "subsection", "complex",
    "species", "subspecies", "variety", "form", "hybrid", "infrahybrid"];
  const ORDER_RANKS = [...FAMILY_RANKS, "epifamily", "superfamily", "infraorder", "suborder", "order"];
  const PHYLUM_RANKS = [...ORDER_RANKS, "class", "subclass", "subphylum", "phylum"];
  const ranksIn = (rs: string[]) => `q.e_rank IN (${list(rs)})`;
  const lineageLost = `d.kind = 'blanked' AND ${pair(
    `(d."column" = 'familyPlant' AND ${ranksIn(FAMILY_RANKS)}) OR (d."column" = 'orderPlant' AND ${ranksIn(ORDER_RANKS)})
     OR (d."column" = 'phylumPlant' AND ${ranksIn(PHYLUM_RANKS)})`,
  )}`;
  const set = async (kind: string, where: string) =>
    conn.run(`UPDATE cmp_value_difference d SET kind = ${sqlString(kind)} WHERE ${where}`);
  await set("staff_host", `${unsettled} AND ${ctx("c.staff_host")}`);
  await set(
    "not_a_plant",
    `${unsettled} AND ${pair(`q.l_phylum NOT IN ('', 'Tracheophyta') AND q.e_genus = '' AND q.e_species = '' AND q.e_rank = ''`)}`,
  );
  await set(
    "taxonomy_moved",
    `d."column" IN (${list(PLANT_HIGHER_COLUMNS)}) AND d.kind = 'changed' AND ${pair(sameName)}`,
  );
  // A plant column of the same plant, written another way. The rank only where the
  // old record left it blank: a coarser rank than it gave is written as the old record has it
  // (src/legacy-export.ts), and any other rank that differs stays unexplained.
  await set(
    "plant_form",
    `d."column" IN (${list(PLANT_COLUMNS)}) AND d.kind IN ('changed', 'filled') AND ${pair(
      `${sameName} AND (d."column" <> 'taxonRankPlant' OR q.l_rank = '')`,
    )}`,
  );
  // The host follows an observation the store holds the taxon of, and writes a
  // plant. A plant that is gone, or a family, order or phylum that went blank,
  // is not the observation's doing and stays unexplained.
  await set(
    "host_follows_observation",
    `${unsettled} AND ${ctx("c.follows")} AND ${pair(`NOT (q.e_genus = '' AND q.e_species = '' AND q.e_rank = '')`)}
     AND NOT (${lineageLost})`,
  );
  // The old record said nothing of how the bees came to the plant and the
  // sample has a host: the file says what it says for every specimen.
  await set(
    "visit_stated",
    `d."column" = 'relationshipOfResource' AND d.kind = 'filled' AND d.exported = 'visits flowers of'`,
  );
  // The old record claimed a visit, or a plant near the trap, and named no plant that
  // the store holds as the sample's host; the file writes no relationship.
  await set(
    "claim_without_plant",
    `d."column" = 'relationshipOfResource' AND d.kind = 'blanked' AND trim(d.legacy) IN ('visits flowers of', 'near')`,
  );
}

async function buildDifferences(conn: DuckDBConnection): Promise<void> {
  const perColumn = COMPARED_COLUMNS.map(
    (c) => `SELECT "e_fieldNumber" AS field_number, ${sqlString(c)} AS "column", "e_${c}" AS exported, "l_${c}" AS legacy,
                   coalesce(active_season, false) AS active_season, program
            FROM cmp_pairs WHERE "e_${c}" <> "l_${c}"`,
  ).join("\nUNION ALL\n");
  await conn.run(`
    CREATE OR REPLACE TEMP TABLE cmp_value_difference AS
    SELECT field_number, "column", exported, legacy, active_season, program, ${DIFFERENCE_KIND_SQL} AS kind
    FROM (${perColumn})`);
  await kindFromStore(conn);

  // Why a staged record has no exported counterpart: a second print the
  // one-time repair tied to a specimen, so carried over and not a specimen
  // of its own (235 on the backup of 15 November 2026, which the blocking
  // finding promotion still gives them had been calling held back); else the
  // blocking finding that kept it from promotion, where the store has
  // promoted at all.
  const promoted = await one(conn, `SELECT count(*) FROM duckdb_views() WHERE view_name = 'legacy_promotion_finding'`);
  const activeSince = `(SELECT active_since FROM season)`;
  await conn.run(`
    CREATE OR REPLACE TEMP TABLE cmp_only_legacy AS
    SELECT l._id, l."fieldNumber" AS field_number, coalesce(${seasonDate("l")} >= ${activeSince}, false) AS active_season,
           lp.program
    FROM legacy_occurrence l
    JOIN cmp_legacy_program lp ON lp._id = l._id
    WHERE nullif(l."fieldNumber", '') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM cmp_export e WHERE e."fieldNumber" = l."fieldNumber")`);
  const finding = promoted > 0
    ? `coalesce((SELECT min(f.rule) FROM legacy_promotion_finding f
                 WHERE f._id = o._id AND f.severity = 'blocking'), 'not_exported')`
    : `'not_exported'`;
  const why = `CASE WHEN EXISTS (SELECT 1 FROM legacy_duplicate_record r WHERE r._id = o._id) THEN 'tied_second_record' ELSE ${finding} END`;
  const minted = await one(conn, `SELECT count(*) FROM duckdb_tables() WHERE table_name = 'minted_field_number'`);
  const mintedKind = minted > 0
    ? `CASE WHEN EXISTS (SELECT 1 FROM minted_field_number m WHERE m.field_number = e."fieldNumber")
            THEN 'minted_by_beeline' ELSE 'not_in_legacy' END`
    : `'not_in_legacy'`;
  await conn.run(`
    CREATE OR REPLACE TEMP TABLE cmp_difference AS
    SELECT row_number() OVER (ORDER BY field_number, "column") AS difference_id, * FROM (
      SELECT field_number, "column", exported, legacy, active_season, program, kind FROM cmp_value_difference
      UNION ALL
      SELECT o.field_number, '${RECORD_COLUMN}', '', 'present', o.active_season, o.program, ${why}
      FROM cmp_only_legacy o
      UNION ALL
      SELECT e."fieldNumber", '${RECORD_COLUMN}', 'present', '',
             coalesce(${seasonDate("e")} >= ${activeSince}, false),
             -- A specimen new Beeline made has its sample; a row in a hand-made file, only the state it writes.
             coalesce((SELECT sp.program FROM cmp_specimen_program sp WHERE sp.field_number = e."fieldNumber"),
                      ${regionProgramSql('e."stateProvince"')}),
             ${mintedKind}
      FROM cmp_export e
      WHERE nullif(e."fieldNumber", '') IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM legacy_occurrence l WHERE l."fieldNumber" = e."fieldNumber"))`);
}

/**
 * cmp_attributed: each difference with the ruling that explains it, or NULL.
 * The most specific matching ruling wins — a field number over a whole
 * column, a column over every column, a kind over every kind — and since a
 * ruling's (field number, column, kind) is unique, at most one ruling is that
 * specific.
 */
async function attribute(conn: DuckDBConnection, rulings: readonly Ruling[]): Promise<void> {
  await conn.run(`CREATE OR REPLACE TEMP TABLE cmp_ruling (ruling_id INTEGER, field_number TEXT, "column" TEXT, kind TEXT)`);
  if (rulings.length > 0) {
    await conn.run(`INSERT INTO cmp_ruling VALUES ${rulings
      .map((r, i) => `(${i}, ${sqlString(r.field_number)}, ${sqlString(r.column)}, ${sqlString(r.kind)})`)
      .join(", ")}`);
  }
  await conn.run(`
    CREATE OR REPLACE TEMP TABLE cmp_attributed AS
    SELECT * EXCLUDE (pick) FROM (
      SELECT d.*, r.ruling_id,
             row_number() OVER (PARTITION BY d.difference_id
                                ORDER BY (r.field_number <> '') DESC, (r."column" <> '') DESC, (r.kind <> '') DESC) AS pick
      FROM cmp_difference d
      LEFT JOIN cmp_ruling r
        ON (r."column" = d."column" OR r."column" = '')
       AND (r.kind = '' OR r.kind = d.kind)
       AND (r.field_number = '' OR r.field_number = d.field_number))
    WHERE pick = 1`);
}

/**
 * Drop every temporary table and view the comparison made (`cmp_`), and the
 * changes page's own (`chg_`, src/legacy-changes.ts): a job runs them on
 * the app's shared connection, where a temporary table outlives the job and
 * holds its memory.
 */
export async function dropComparisonTables(conn: DuckDBConnection): Promise<void> {
  const ours = (name: string) => `temporary AND (starts_with(${name}, 'cmp_') OR starts_with(${name}, 'chg_'))`;
  const views = (await (await conn.run(`SELECT view_name FROM duckdb_views() WHERE ${ours("view_name")}`)).getRows()) as [string][];
  for (const [v] of views) await conn.run(`DROP VIEW IF EXISTS temp."${v}"`);
  const tables = (await (await conn.run(`SELECT table_name FROM duckdb_tables() WHERE ${ours("table_name")}`)).getRows()) as [string][];
  for (const [t] of tables) await conn.run(`DROP TABLE IF EXISTS temp."${t}"`);
}

async function one(conn: DuckDBConnection, sql: string): Promise<number> {
  return Number(((await (await conn.run(sql)).getRows()) as [[bigint]])[0]![0]);
}

/** The commonest (exported, legacy) pairs among differences `where` selects, unless the column names a person or a place. */
async function examples(conn: DuckDBConnection, where: string, column: string): Promise<Example[]> {
  if (IDENTIFYING.has(column)) return [];
  const rows = (await (await conn.run(`
    SELECT exported, legacy, count(*), min(field_number) FROM cmp_attributed WHERE ${where}
    GROUP BY 1, 2 ORDER BY 3 DESC, 1, 2 LIMIT 3`)).getRows()) as [string, string, bigint, string][];
  return rows.map(([exported, legacy, n, fieldNumber]) => ({ exported, legacy, n: Number(n), fieldNumber }));
}

/** The lowest three field numbers among differences `where` selects: records to look at where no value may be quoted. */
async function fieldNumbers(conn: DuckDBConnection, where: string, from = "cmp_attributed"): Promise<string[]> {
  const rows = (await (await conn.run(`
    SELECT DISTINCT field_number FROM ${from} WHERE ${where} ORDER BY 1 LIMIT 3`)).getRows()) as [string][];
  return rows.map(([n]) => n);
}

/**
 * Every difference, one row each, with the ruling that explains it where
 * one does: the file to audit the comparison from. It names people and
 * places, so it belongs under data/, which git ignores.
 */
export async function writeDifferences(conn: DuckDBConnection, rulings: readonly Ruling[], path: string): Promise<number> {
  await mkdir(dirname(path), { recursive: true });
  await conn.run(`CREATE OR REPLACE TEMP TABLE cmp_ruling_text (ruling_id INTEGER, outcome TEXT, reason TEXT, source TEXT)`);
  if (rulings.length > 0) {
    await conn.run(`INSERT INTO cmp_ruling_text VALUES ${rulings
      .map((r, i) => `(${i}, ${sqlString(r.outcome)}, ${sqlString(r.reason)}, ${sqlString(r.source)})`)
      .join(", ")}`);
  }
  await conn.run(`
    COPY (
      SELECT a.field_number, a."column", a.kind,
             CASE WHEN a.active_season THEN 'active' ELSE 'settled' END AS season,
             a.exported, a.legacy,
             coalesce(t.outcome, '') AS outcome, coalesce(t.reason, '') AS reason, coalesce(t.source, '') AS source
      FROM cmp_attributed a LEFT JOIN cmp_ruling_text t ON t.ruling_id = a.ruling_id
      ORDER BY a.field_number, a."column"
    ) TO ${sqlString(path)} (HEADER, DELIMITER ',')`);
  return one(conn, "SELECT count(*) FROM cmp_attributed");
}

export const DEFAULT_RULINGS = "ingest/legacy-export-rulings.csv";
export const DEFAULT_DIFFERENCES = "data/exports/legacy-export-differences.csv";

// CLI: pnpm legacy:compare-export [db] [export.csv] [--rulings path] [--differences path]
// With no export path, writes a fresh export to data/exports/ first.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const flag = (name: string, fallback: string) => {
    const i = args.indexOf(name);
    if (i === -1) return fallback;
    const v = args[i + 1];
    if (v === undefined) throw new Error(`${name} needs a path`);
    args.splice(i, 2);
    return v;
  };
  const rulingsPath = flag("--rulings", DEFAULT_RULINGS);
  const differencesPath = flag("--differences", DEFAULT_DIFFERENCES);
  const dbPath = args[0] ?? process.env.BEELINE_DB ?? "beeline.duckdb";
  const rulings = await readRulings(rulingsPath);
  const instance = await openDuckDb(dbPath);
  const conn = await instance.connect();
  let exportPath = args[1];
  if (exportPath === undefined) {
    // Inside data/, which git ignores: the file is every collector's name and
    // true coordinates, and the repository is public (Fable's review of #110).
    exportPath = "data/exports/compare-legacy-export.csv";
    // No sample change log: the comparison leaves beelineModified out (COMPARED_COLUMNS), so its times are not read.
    const { rows } = await writeLegacyExport(conn, exportPath);
    console.error(`wrote ${rows} rows to ${exportPath}`);
  }
  const r = await compareLegacyExport(conn, exportPath, rulings, sampleLogFor(dbPath, process.env)?.log ?? null);
  const written = await writeDifferences(conn, rulings, differencesPath);
  conn.closeSync();
  const pair = (o: number, s: number) => `${String(o).padStart(7)} / ${String(s).padStart(7)}`;
  // Examples as exported ← legacy, each with a record it occurs on; where no
  // value may be quoted, a few records to look at instead.
  const eg = (d: { examples: Example[]; fieldNumbers: string[] }) =>
    d.examples.length > 0
      ? d.examples.map((e) => `'${e.exported}' ← '${e.legacy}' ×${e.n} (e.g. ${e.fieldNumber})`).join("; ")
      : `e.g. ${d.fieldNumbers.join(", ")}`;
  const egKind = (k: KindGroup) =>
    k.examples.length > 0
      ? k.examples.map((e) => `${e.column}: '${e.exported}' ← '${e.legacy}' ×${e.n} (e.g. ${e.fieldNumber})`).join("; ")
      : `e.g. ${k.fieldNumbers.join(", ")}`;
  const cols = (k: KindGroup) => (k.columns.length > 4 ? `${k.columns.slice(0, 4).join(", ")} +${k.columns.length - 4} more` : k.columns.join(", "));

  console.log(`legacy staging compared against: ${r.reference.rows} rows, fingerprint ${r.reference.fingerprint}`);
  console.log(`exported ${r.exported} rows; matched on fieldNumber: ${r.matched.active} active, ${r.matched.settled} settled`);
  console.log(`only in the export: ${r.onlyExported}; only in legacy: ${r.onlyLegacy}; numbers held twice, left out: ${r.duplicated}`);

  console.log(`\nunexplained (active / settled): ${pair(r.unexplained.active, r.unexplained.settled)}`);
  for (const g of r.unexplained.groups) {
    console.log(`  ${g.column.padEnd(30)} ${g.kind.padEnd(20)} ${pair(g.active, g.settled)}  ${eg(g)}`);
  }

  console.log("\nevery kind of difference, in records (active / settled), the columns it touches, and examples as column: exported ← legacy:");
  for (const k of r.kinds) {
    console.log(`  ${k.kind.padEnd(30)} ${k.outcome.padEnd(16)} ${pair(k.active, k.settled)}  ${cols(k)}`);
    console.log(`  ${"".padEnd(30)} ${"".padEnd(16)} ${"".padEnd(17)}  ${egKind(k)}`);
  }

  const bugs = r.rulings.filter((x) => x.ruling.outcome === "beeline-wrong" && x.status === "explains");
  if (bugs.length > 0) {
    console.log("\nknown Beeline defects, still present (active / settled):");
    for (const b of bugs) console.log(`  ${describe(b.ruling).padEnd(52)} ${pair(b.active, b.settled)}  ${b.ruling.source}`);
  }
  const idle = r.rulings.filter((x) => x.status !== "explains");
  if (idle.length > 0) {
    console.log("\nrulings that match nothing now:");
    for (const x of idle) console.log(`  ${describe(x.ruling).padEnd(52)} ${x.status === "retired" ? "retired: the defect is gone" : "matches nothing"}`);
  }
  console.log("\nexplained, by outcome (active / settled):");
  for (const x of r.explained) console.log(`  ${x.outcome.padEnd(30)} ${pair(x.active, x.settled)}`);

  console.log("\nevery difference by column, explained or not (active / settled), commonest pairs as exported ← legacy:");
  for (const c of r.columns) console.log(`  ${c.column.padEnd(30)} ${pair(c.active, c.settled)}  ${eg(c)}`);
  console.error(`\n${written} differences, with the rulings that explain them, written to ${differencesPath}`);
}

function describe(r: Ruling): string {
  return [r.column, r.kind || "any kind", r.field_number ? `#${r.field_number}` : ""].filter(Boolean).join(" ");
}
