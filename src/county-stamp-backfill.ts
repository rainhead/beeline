import type { DuckDBConnection } from "@duckdb/node-api";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseCsv } from "./corrections.js";
import { loadSpatial } from "./db.js";
import {
  appendSampleChanges,
  readSampleLog,
  SAMPLE_STATE_SQL,
  STORE_IDENTITY_SQL,
  type SampleChange,
  type SampleLog,
} from "./sample-change.js";

/**
 * Files, afterwards, the county changes that a nightly stamp wrote and the
 * sample change log did not record (beeline-vdd3).
 *
 * Until the release that records samples sharing a collector, number and
 * start date by their ids, a pass recorded nothing for such a sample. On
 * 2 December 2026 the first county stamp for British Columbia wrote 4,078
 * counties and the log recorded 3,880; the other 198 belonged to samples of
 * that kind. The release's first pass gives each such sample a row from the
 * store as it stands, so those changes are not in the log, and nothing else
 * will put them there.
 *
 * It is two administrator's jobs and never runs on its own (no schedule, no
 * waiting work, not part of a deploy): a dry run, which writes a file for a
 * person to read, and an apply, which files the entries. Both run in the app
 * process, because the app is the log's one writer (a second process would
 * race the repair of an unterminated last line, `appendLines`). Neither
 * knows the production values: they come in a file Peter or the agent
 * supplies, and in the log.
 *
 * The input is a CSV, `sample_id,old_county`, from the backup the stamp ran
 * after, with `#` lines before the header that say what the file must hold,
 * so that the run is the one the file was made for:
 *
 *   # reason=Filed afterwards for the county stamp of 2 December 2026 (beeline-vdd3)
 *   # expect at=2026-12-02T22:58:03.412Z rows=198 active=32 settled=166
 *
 * `at` is required: the instant the stamp's own entries carry in the log,
 * which the file's maker reads from the log. Each entry is credited to that
 * pass and filed at that instant, so the history sorts where the change
 * happened; the job refuses if the log holds no county entry from the
 * `coordinates` at that instant. The reason is optional; without one the
 * entry says the stamp of the instant did not record the sample. The other
 * `expect` numbers are checked against the store.
 *
 * Whoever makes the file checks, against the backup it is made from, that
 * nothing but the county changed on these samples between the backup and the
 * stamp: the jobs cannot see a staff edit in that window.
 */

/** Where the files of the backfill are kept, beside the app's other data. */
export const BACKFILL_DIR = "data/county-stamp-backfill";
export const BACKFILL_INPUT = `${BACKFILL_DIR}/input.csv`;
const DRY_RUN_FILE = "dry-run.csv";
const LOG_COPY_FILE = "sample-change.before-apply.csv";

export interface BackfillPaths {
  /** The input file (see above). */
  input: string;
  /** Where the dry run's file and the copy of the log made before applying are written. */
  dir: string;
  /** The sample change log. */
  log: string;
  /** The gazetteer the nightly's county stamp read. */
  gazetteer: string;
}

export const backfillPaths = (log: string, gazetteer: string, input: string = BACKFILL_INPUT): BackfillPaths => ({
  input,
  dir: dirname(input),
  log,
  gazetteer,
});

export interface BackfillInput {
  rows: { sample_id: string; old_county: string }[];
  reason: string | null;
  expect: { at?: string; rows?: number; active?: number; settled?: number };
}

/** Read the input file. Anything that is not exactly what it says it is throws. */
export function parseBackfillInput(text: string): BackfillInput {
  let reason: string | null = null;
  const expect: BackfillInput["expect"] = {};
  // Metadata lines come before the CSV header; from the header on, the text goes to the CSV parser as it is, so a
  // quoted value that holds a newline and a line beginning `#` is kept whole.
  const lines = text.split(/\r?\n/);
  let header = 0;
  while (header < lines.length && (lines[header]!.startsWith("#") || lines[header]!.trim() === "")) header++;
  const body = lines.slice(header);
  for (const line of lines.slice(0, header)) {
    if (!line.startsWith("#")) continue;
    const reasoned = /^#\s*reason=(.*)$/.exec(line);
    if (reasoned !== null) {
      reason = reasoned[1]!.trim();
      continue;
    }
    const expected = /^#\s*expect\s+(.*)$/.exec(line);
    if (expected === null) throw new Error(`input: a line that starts with # must say reason=... or expect at=<instant> rows=N active=N settled=N: ${line}`);
    for (const part of expected[1]!.trim().split(/\s+/)) {
      const when = /^at=(\d{4}-\d\d-\d\dT[\d:.]+Z)$/.exec(part);
      if (when !== null) {
        expect.at = when[1]!;
        continue;
      }
      const m = /^(rows|active|settled)=(\d+)$/.exec(part);
      if (m === null) throw new Error(`input: cannot read "${part}" in ${line}`);
      expect[m[1] as "rows" | "active" | "settled"] = Number(m[2]);
    }
  }
  const records = parseCsv(body.join("\n"), { strict: true }).filter((r) => !(r.length === 1 && r[0] === ""));
  if (records[0]?.join(",") !== "sample_id,old_county") throw new Error("input: the header must be sample_id,old_county");
  const seen = new Set<string>();
  const rows: BackfillInput["rows"] = [];
  for (const r of records.slice(1)) {
    if (r.length !== 2 || !/^[1-9]\d*$/.test(r[0]!)) throw new Error(`input: cannot read the row ${JSON.stringify(r)}`);
    if (seen.has(r[0]!)) throw new Error(`input: sample ${r[0]} is listed twice`);
    seen.add(r[0]!);
    rows.push({ sample_id: r[0]!, old_county: r[1]! });
  }
  if (rows.length === 0) throw new Error("input: no rows");
  if (expect.at === undefined) throw new Error("input: a line `# expect at=<instant of the stamp's entries in the log>` is required");
  return { rows, reason, expect };
}

export type BackfillStatus = "to_file" | "already_filed" | "problem";

export interface BackfillRow {
  sample_id: string;
  program: string;
  /** Against the store's own line (`settled_sample`), as every count is reported. */
  season: "active" | "settled" | "";
  reference: string;
  /** Whether another sample stands on the reference now: informational, for the reader. */
  colliding_now: boolean;
  old_county: string;
  /** The store's county now. */
  new_county: string;
  /** The county the gazetteer gives for the sample's point now. */
  gazetteer_county: string;
  point: string;
  location_source: string;
  status: BackfillStatus;
  problem: string;
  /** The reference the entry is filed under: the sample's own, now. */
  collector: string;
  sample_number: string;
  date_start: string;
}

export interface BackfillPlan {
  /** The instant the entries carry: the one most `coordinates` county entries of the log carry. */
  at: string;
  /** How many county entries of the `coordinates` source carry that instant. */
  stamped: number;
  store: string;
  reason: string;
  rows: BackfillRow[];
  /** What is wrong with the file as a whole, apart from its rows. */
  problems: string[];
}

let attachments = 0;

const text = (v: unknown) => (v == null ? "" : String(v));

/**
 * Work out what each sample of the input would be filed as, and whether
 * anything is wrong. Reads the store and the log; writes nothing.
 */
export async function planBackfill(conn: DuckDBConnection, paths: BackfillPaths): Promise<BackfillPlan> {
  const input = parseBackfillInput(await readFile(paths.input, "utf8"));
  const log = await readSampleLog(paths.log);
  const at = input.expect.at!;
  const stamped = log.changes.filter((c) => c.field === "county" && c.source === "coordinates" && c.at === at).length;
  if (stamped === 0) throw new Error(`the log holds no county entry from the coordinates at ${at}: the input names an instant that is not the stamp's`);
  const rows = async (sql: string) => (await conn.runAndReadAll(sql)).getRowObjectsJS() as Record<string, unknown>[];
  const store = text((await rows(STORE_IDENTITY_SQL))[0]?.identity);
  if (store === "") throw new Error("this store has no identity, so the entries could not be read as its own");
  const ids = input.rows.map((r) => Number(r.sample_id));
  const list = ids.join(", ");

  // The sample as the recorder names it, and whether another stands on its reference now.
  const found = new Map<string, Record<string, unknown>>();
  for (const r of await rows(`
    SELECT * FROM (
      SELECT t.*, count(*) OVER (PARTITION BY t.collector, t.sample_number, t.date_start) AS stands
      FROM (${SAMPLE_STATE_SQL}) t) u
    WHERE CAST(u.sample_id AS INTEGER) IN (${list})`)) {
    found.set(text(r.sample_id), r);
  }
  const extra = new Map<string, Record<string, unknown>>();
  for (const r of await rows(`
    SELECT s.entity_id AS sample_id,
           coalesce((SELECT p.code FROM sample_atlas sa JOIN program p ON p.entity_id = sa.atlas_id WHERE sa.sample_id = s.entity_id), 'none') AS program,
           EXISTS (SELECT 1 FROM settled_sample st WHERE st.sample_id = s.entity_id) AS settled,
           EXISTS (SELECT 1 FROM sample_county_follows_district d WHERE d.sample_id = s.entity_id) AS follows,
           EXISTS (SELECT 1 FROM sample_follows_point fp WHERE fp.sample_id = s.entity_id) AS follows_point
    FROM sample s WHERE s.entity_id IN (${list})`)) {
    extra.set(text(r.sample_id), r);
  }

  // The county the gazetteer gives each point, as the nightly stamp reads it (stampCounties in src/derive-area.ts):
  // the sample's one county area, by its keys, from the gazetteer.
  const gazetteerCounty = new Map<string, string>();
  const G = `gazetteer_backfill_${++attachments}`;
  await loadSpatial(conn);
  await conn.run(`ATTACH '${paths.gazetteer.replaceAll("'", "''")}' AS ${G} (READ_ONLY)`);
  try {
    for (const r of await rows(`
      SELECT a.sample_id, any_value(r.county) AS county
      FROM sample_area_current a
      JOIN (SELECT source, source_id, county FROM ${G}.region) r ON r.source = a.source AND r.source_id = a.source_id
      WHERE a.kind = 'county' AND a.sample_id IN (${list})
      GROUP BY a.sample_id HAVING count(*) = 1`)) {
      gazetteerCounty.set(text(r.sample_id), text(r.county));
    }
  } finally {
    await conn.run(`DETACH ${G}`);
  }

  const countyEntries = new Map<string, SampleChange[]>();
  for (const c of log.changes) {
    if (c.store !== store || c.field !== "county") continue;
    const entries = countyEntries.get(c.sample_id);
    if (entries === undefined) countyEntries.set(c.sample_id, [c]);
    else entries.push(c);
  }

  const out: BackfillRow[] = [];
  for (const { sample_id, old_county } of input.rows) {
    const s = found.get(sample_id);
    const x = extra.get(sample_id);
    const row: BackfillRow = {
      sample_id,
      program: text(x?.program),
      season: x === undefined ? "" : x.settled === true ? "settled" : "active",
      reference: s === undefined ? "" : `${text(s.collector)} ${text(s.sample_number)} ${text(s.date_start)}`,
      colliding_now: s !== undefined && Number(s.stands) > 1,
      old_county,
      new_county: text(s?.county),
      gazetteer_county: gazetteerCounty.get(sample_id) ?? "",
      point: s === undefined ? "" : text(s.location),
      location_source: text(s?.location_source),
      status: "to_file",
      problem: "",
      collector: text(s?.collector),
      sample_number: text(s?.sample_number),
      date_start: text(s?.date_start),
    };
    const problems: string[] = [];
    if (s === undefined) problems.push("the store has no such sample with a collector reference");
    if (x?.follows !== true) problems.push("not in sample_county_follows_district");
    if (x?.follows_point === true) problems.push("also follows its point (sample_follows_point): the stamp wrote its state and country too");
    if (row.gazetteer_county === "") problems.push("the gazetteer gives no single county for its point");
    else if (row.gazetteer_county !== row.new_county) problems.push(`the store's county is not the gazetteer's (${row.gazetteer_county})`);
    if (old_county === row.new_county) problems.push("the old county equals the county now");
    const entries = countyEntries.get(sample_id) ?? [];
    // Filed already, whatever instant it was filed at: a rerun can never file twice.
    const filed = entries.some((c) => c.source === "coordinates" && c.old_value === old_county && c.new_value === row.new_county);
    const later = entries.filter((c) => c.at > at);
    if (later.length > 0) problems.push(`the log has a later county entry (${later[0]!.at})`);
    if (problems.length > 0) {
      row.status = "problem";
      row.problem = problems.join("; ");
    } else if (filed) row.status = "already_filed";
    out.push(row);
  }

  const wrong: string[] = [];
  const count = (season: "active" | "settled") => out.filter((r) => r.season === season).length;
  const expected: [string, number | undefined, number][] = [
    ["rows", input.expect.rows, out.length],
    ["active", input.expect.active, count("active")],
    ["settled", input.expect.settled, count("settled")],
  ];
  for (const [what, want, got] of expected) if (want !== undefined && want !== got) wrong.push(`the input expects ${want} ${what} and the store gives ${got}`);

  return {
    at,
    stamped,
    store,
    reason: input.reason ?? `Filed afterwards: the county stamp of ${at} did not record this sample (beeline-vdd3)`,
    rows: out,
    problems: wrong,
  };
}

const quote = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);

const DRY_RUN_COLUMNS = [
  "sample_id",
  "program",
  "season",
  "reference",
  "colliding_now",
  "old_county",
  "new_county",
  "gazetteer_county",
  "point",
  "location_source",
  "at",
  "store",
  "reason",
  "status",
  "problem",
] as const;

/** The file a person reads before the apply. */
export function formatDryRun(plan: BackfillPlan): string {
  const lines = [DRY_RUN_COLUMNS.join(",")];
  for (const r of plan.rows) {
    const cells: Record<(typeof DRY_RUN_COLUMNS)[number], string> = {
      sample_id: r.sample_id,
      program: r.program,
      season: r.season,
      reference: r.reference,
      colliding_now: String(r.colliding_now),
      old_county: r.old_county,
      new_county: r.new_county,
      gazetteer_county: r.gazetteer_county,
      point: r.point,
      location_source: r.location_source,
      at: plan.at,
      store: plan.store,
      reason: plan.reason,
      status: r.status,
      problem: r.problem,
    };
    lines.push(DRY_RUN_COLUMNS.map((c) => quote(cells[c])).join(","));
  }
  return `${lines.join("\n")}\n`;
}

/** What a plan comes to, in the words of the run's detail. */
export function describeBackfillPlan(plan: BackfillPlan): string {
  const by = (status: BackfillStatus) => plan.rows.filter((r) => r.status === status).length;
  const season = (s: "active" | "settled") => plan.rows.filter((r) => r.season === s).length;
  const programs = new Map<string, number>();
  for (const r of plan.rows) programs.set(r.program, (programs.get(r.program) ?? 0) + 1);
  return (
    `${plan.rows.length} samples (${season("active")} active, ${season("settled")} settled; ` +
    `${[...programs].map(([p, n]) => `${p} ${n}`).join(", ")}), the stamp of ${plan.at} filed ${plan.stamped} county entries; ` +
    `${by("to_file")} to file, ${by("already_filed")} already filed, ${by("problem")} with a problem` +
    (by("problem") > 0 ? ` (${[...new Set(plan.rows.filter((r) => r.problem !== "").flatMap((r) => r.problem.split("; ")))].slice(0, 4).join("; ")})` : "") +
    (plan.problems.length > 0 ? `; ${plan.problems.join("; ")}` : "")
  );
}

const hasProblems = (plan: BackfillPlan) => plan.problems.length > 0 || plan.rows.some((r) => r.status === "problem");

/**
 * The dry run: write the file for review, beside the input, and fail the run
 * where anything is wrong, so a green run is a clean one.
 */
export async function dryRunBackfill(conn: DuckDBConnection, paths: BackfillPaths): Promise<string> {
  const plan = await planBackfill(conn, paths);
  await mkdir(paths.dir, { recursive: true });
  const file = join(paths.dir, DRY_RUN_FILE);
  await writeFile(file, formatDryRun(plan));
  const said = `${describeBackfillPlan(plan)}; written to ${file}`;
  if (hasProblems(plan)) throw new Error(`${said}. Nothing can be applied until each problem is looked at.`);
  return said;
}

const logLines = async (path: string): Promise<number> => (await readFile(path, "utf8")).split("\n").filter((l) => l !== "").length;

/**
 * The apply: file an entry for each row the dry run listed to be filed, once.
 * It plans again and refuses if anything is wrong or if the file the person
 * read does not say what is about to be filed, so the entries are the ones
 * that were reviewed. A row already in the log (the same store, sample, field,
 * instant and new value) is skipped, so a second run files nothing.
 */
export async function applyBackfill(conn: DuckDBConnection, paths: BackfillPaths): Promise<string> {
  const plan = await planBackfill(conn, paths);
  if (hasProblems(plan)) throw new Error(`nothing was filed: ${describeBackfillPlan(plan)}. Run the dry run and look at each problem.`);
  let reviewed: string;
  try {
    reviewed = await readFile(join(paths.dir, DRY_RUN_FILE), "utf8");
  } catch {
    throw new Error(`nothing was filed: there is no ${DRY_RUN_FILE} in ${paths.dir}. Run the dry run, and read its file, first.`);
  }
  // What the dry run said to file, as sample, old and new county and instant.
  const key = (cells: string[]) => cells.join("\u001f");
  const asked = (r: BackfillRow) => key([r.sample_id, r.old_county, r.new_county, plan.at]);
  const [head, ...records] = parseCsv(reviewed);
  const column = (name: string) => head!.indexOf(name);
  // The file was made for this store and says this reason: what was read is what is filed.
  for (const r of records) {
    if (r[column("store")] !== plan.store) throw new Error(`nothing was filed: ${DRY_RUN_FILE} was written for another store. Run the dry run again.`);
    if (r[column("reason")] !== plan.reason) throw new Error(`nothing was filed: ${DRY_RUN_FILE} states another reason than the input now does. Run the dry run again.`);
  }
  const listed = new Set(
    records
      .filter((r) => r[column("status")] === "to_file")
      .map((r) => key([r[column("sample_id")]!, r[column("old_county")]!, r[column("new_county")]!, r[column("at")]!])),
  );
  const toFile = plan.rows.filter((r) => r.status === "to_file");
  if (toFile.length === 0) return `0 county entries filed at ${plan.at} (${plan.rows.length} already in the log)`;
  if (toFile.length !== listed.size || toFile.some((r) => !listed.has(asked(r)))) {
    throw new Error(`nothing was filed: ${DRY_RUN_FILE} does not list what would be filed now. Run the dry run again and read it.`);
  }
  const before = await logLines(paths.log);
  await copyFile(paths.log, join(paths.dir, LOG_COPY_FILE));
  const entries: SampleChange[] = toFile.map((r) => ({
    at: plan.at,
    collector: r.collector,
    sample_number: r.sample_number,
    date_start: r.date_start,
    field: "county",
    old_value: r.old_county,
    new_value: r.new_county,
    author: "",
    source: "coordinates",
    reason: plan.reason,
    store: plan.store,
    sample_id: r.sample_id,
  }));
  await appendSampleChanges(paths.log, entries);
  const after = await logLines(paths.log);
  const skipped = plan.rows.length - toFile.length;
  return `${entries.length} county entries filed at ${plan.at} (${skipped} already in the log); the log had ${before} lines and has ${after}; a copy of it as it was is ${join(paths.dir, LOG_COPY_FILE)}`;
}
