import { DuckDBConnection } from "@duckdb/node-api";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openDuckDb } from "./db.js";
import {
  DISCOVERLIFE_FILE,
  DISCOVERLIFE_MANIFEST,
  DISCOVERLIFE_MD5,
  DISCOVERLIFE_RELEASE,
  fetchDiscoverLife,
  LIVE_DISCOVERLIFE_DIR,
  md5OfFile,
  type FetchDiscoverLifeResult,
} from "./fetch-discoverlife.js";
import { describeSubgenera, NO_FILING, type FilingResult } from "./file-animals.js";
import { matchAndFileAnimals } from "./load-ecdysis-taxonomy.js";
import { DEFAULT_DB } from "./person-change.js";

/**
 * Load Discover Life's checklist of bees into discoverlife_name
 * (schema/026, beeline-pcno) and file the tree's bee species under its
 * subgenera (beeline-2zst, ADR 0010): the load runs matchAndFileAnimals in the
 * same transaction, which makes the subgenus nodes the species need and writes
 * animal_filing. The report reads the view animal_discoverlife_subgenus
 * (schema/119) and what the filing did.
 *
 * The file is read straight from disk by DuckDB. Each row's path (the
 * ranks from kingdom down, joined by " | ") is taken apart by looking up
 * where its list of rank names puts each rank, and the text None, which the
 * file writes where a rank is empty, becomes NULL. The subgenus is kept as
 * Discover Life writes it; the view cleans it.
 *
 * The table is replaced with MERGE, never DELETE and INSERT. A whole-table
 * rewrite while another connection holds a read transaction leaves file space
 * that no checkpoint frees (beeline-kh13, src/refresh-observation-fields.ts),
 * and the app's pages read while a job runs. The merge keys on the line
 * number and writes only the rows whose data differ (every column but
 * fetched_on, so the day of a fetch never rewrites a row), so loading the same
 * file again writes nothing. It runs in one transaction, and a file whose md5 is
 * not the pinned one, or that holds no accepted species, is refused before
 * the table is touched.
 */

export interface LoadDiscoverLifeOptions {
  /** The md5 the file must have; the pinned one unless a test supplies a fixture's. */
  expectedMd5?: string;
  release?: string;
  /** Load the table and leave the tree alone, so a test can read the view before anything is filed. Never set outside tests. */
  skipFiling?: boolean;
}

export interface DiscoverLifeReport {
  /** False while discoverlife_name is empty: every figure below is then zero because nothing is known, not because Discover Life has none. */
  loaded: boolean;
  /** Tree species Discover Life would put under a subgenus. */
  placed: number;
  nodes: {
    /** Subgenus nodes the tree already holds that placed species would use. */
    existing: number;
    /** Nodes to create, split by whether Ecdysis accepts the name. */
    toCreateAcceptedInEcdysis: number;
    toCreateNotAcceptedInEcdysis: number;
  };
  /** The tree's subgenus nodes, as 'Genus (Subgenus)', that no placed species would use. */
  unusedNodes: string[];
  /** Tree species Discover Life does not place, by reason. */
  notPlaced: { absent: number; other_genus: number; ambiguous: number; no_subgenus: number };
  /** Placed species whose Ecdysis parent is a subgenus other than Discover Life's: a count and the first few. */
  ecdysisDiffers: { count: number; examples: string[] };
  /** Subgenus nodes the Identify specimens picker leaves out: no Ecdysis id, no curation addition and no determination (nameOffered, src/app/name-offered.ts). */
  notOffered: number;
}

export interface LoadDiscoverLifeResult {
  rows: number;
  accepted: number;
  release: string;
  fetchedOn: string;
  report: DiscoverLifeReport;
  /** What filing by the new checklist did, from matchAndFileAnimals. */
  filing: FilingResult;
  /** Rows of animal_filing_stale and animal_ecdysis_stale after the filing: both are zero when it did its work. */
  filingStale: number;
  ecdysisStale: number;
}

/** Every column of discoverlife_name that says something about a name: all but the key and the day of the fetch. */
const DATA_COLUMNS = [
  "name", "authorship", "rank", "relation", "accepted_name", "accepted_authorship",
  "family", "subfamily", "tribe", "subtribe", "genus", "subgenus", "release",
];

const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** The day a fetch in `dir` was made, from its manifest. */
async function fetchedOn(dir: string): Promise<string> {
  const manifest = JSON.parse(await readFile(join(dir, DISCOVERLIFE_MANIFEST), "utf8")) as { fetchedAt?: unknown };
  const day = typeof manifest.fetchedAt === "string" ? manifest.fetchedAt.slice(0, 10) : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`${join(dir, DISCOVERLIFE_MANIFEST)} does not say when the fetch was made`);
  return day;
}

async function scalar(conn: DuckDBConnection, sql: string): Promise<unknown> {
  const [[value]] = (await (await conn.run(sql)).getRows()) as [[unknown]];
  return value;
}

export async function loadDiscoverLife(
  conn: DuckDBConnection,
  dir: string = LIVE_DISCOVERLIFE_DIR,
  options: LoadDiscoverLifeOptions = {},
): Promise<LoadDiscoverLifeResult> {
  const path = join(dir, DISCOVERLIFE_FILE);
  for (const p of [path, join(dir, DISCOVERLIFE_MANIFEST)]) {
    if (!existsSync(p)) throw new Error(`${p} is missing: run pnpm discoverlife:load to fetch the checklist`);
  }
  const expected = options.expectedMd5 ?? DISCOVERLIFE_MD5;
  const md5 = await md5OfFile(path);
  if (md5 !== expected) {
    throw new Error(`${path} has md5 ${md5}, not the pinned ${expected}: refusing to load it (src/fetch-discoverlife.ts)`);
  }
  const day = await fetchedOn(dir);
  const release = options.release ?? DISCOVERLIFE_RELEASE;

  // One rank's name from the path, NULL where the file says None or has no such rank.
  const at = (rank: string) => `nullif(nullif(path[list_position(ranks, '${rank}')], 'None'), '')`;
  let filing: FilingResult = NO_FILING;
  await conn.run("BEGIN TRANSACTION");
  try {
    await conn.run(
      `CREATE OR REPLACE TEMP TABLE dl_fetched AS
       WITH raw AS (
         SELECT row_number() OVER () AS line_number, *,
                string_split(coalesce(resolvedPath, ''), ' | ') AS path,
                string_split(coalesce(resolvedPathNames, ''), ' | ') AS ranks
         FROM read_csv(${literal(path)}, header = true, delim = '\t', quote = '', escape = '', all_varchar = true)
       )
       SELECT CAST(line_number AS INTEGER) AS line_number,
              providedName AS name,
              nullif(providedAuthorship, '') AS authorship,
              CASE WHEN relationName = 'HOMONYM_OF' THEN NULL ELSE nullif(resolvedRank, '') END AS rank,
              CASE relationName WHEN 'HAS_ACCEPTED_NAME' THEN 'accepted' WHEN 'SYNONYM_OF' THEN 'synonym' WHEN 'HOMONYM_OF' THEN 'homonym' END AS relation,
              CASE WHEN relationName = 'HOMONYM_OF' THEN NULL ELSE nullif(resolvedName, '') END AS accepted_name,
              CASE WHEN relationName = 'HOMONYM_OF' THEN NULL ELSE nullif(resolvedAuthorship, '') END AS accepted_authorship,
              ${at("family")} AS family, ${at("subfamily")} AS subfamily, ${at("tribe")} AS tribe, ${at("subtribe")} AS subtribe,
              ${at("genus")} AS genus, ${at("subgenus")} AS subgenus,
              ${literal(release)} AS release,
              CAST(${literal(day)} AS DATE) AS fetched_on
       FROM raw`,
    );
    const unknown = Number(await scalar(conn, "SELECT count(*) FROM dl_fetched WHERE relation IS NULL OR name IS NULL"));
    if (unknown > 0) throw new Error(`${path} has ${unknown} line(s) with no name or a relation this loader does not know`);
    const accepted = Number(await scalar(conn, "SELECT count(*) FROM dl_fetched WHERE relation = 'accepted' AND rank = 'species'"));
    if (accepted === 0) throw new Error(`${path} holds no accepted species: refusing to replace the loaded checklist with nothing`);
    await conn.run(
      `MERGE INTO discoverlife_name t USING dl_fetched s ON t.line_number = s.line_number
       WHEN MATCHED AND (${DATA_COLUMNS.map((c) => `t.${c}`).join(", ")}) IS DISTINCT FROM (${DATA_COLUMNS.map((c) => `s.${c}`).join(", ")})
         THEN UPDATE SET *
       WHEN NOT MATCHED THEN INSERT *
       WHEN NOT MATCHED BY SOURCE THEN DELETE`,
    );
    if (options.skipFiling !== true) filing = await matchAndFileAnimals(conn);
    await conn.run("COMMIT");
  } catch (err) {
    await conn.run("ROLLBACK");
    throw err;
  }
  const result = {
    rows: Number(await scalar(conn, "SELECT count(*) FROM discoverlife_name")),
    accepted: Number(await scalar(conn, "SELECT count(*) FROM discoverlife_name WHERE relation = 'accepted' AND rank = 'species'")),
    release,
    fetchedOn: day,
    report: await discoverLifeReport(conn),
    filing,
    filingStale: Number(await scalar(conn, "SELECT count(*) FROM animal_filing_stale")),
    ecdysisStale: Number(await scalar(conn, "SELECT count(*) FROM animal_ecdysis_stale")),
  };
  await conn.run("DROP TABLE IF EXISTS dl_fetched");
  return result;
}

/** What filing the tree's species by Discover Life's subgenera would do. Reads the view; writes nothing. */
export async function discoverLifeReport(conn: DuckDBConnection): Promise<DiscoverLifeReport> {
  const num = async (sql: string) => Number(await scalar(conn, sql));
  const loaded = (await num("SELECT count(*) FROM discoverlife_name")) > 0;
  if (!loaded) {
    return {
      loaded,
      placed: 0,
      nodes: { existing: 0, toCreateAcceptedInEcdysis: 0, toCreateNotAcceptedInEcdysis: 0 },
      unusedNodes: [],
      notPlaced: { absent: 0, other_genus: 0, ambiguous: 0, no_subgenus: 0 },
      ecdysisDiffers: { count: 0, examples: [] },
      notOffered: 0,
    };
  }
  const placed = await num("SELECT count(*) FROM animal_discoverlife_subgenus WHERE outcome = 'placed'");
  const existing = await num(
    "SELECT count(DISTINCT target_animal_id) FROM animal_discoverlife_subgenus WHERE outcome = 'placed' AND target_animal_id IS NOT NULL",
  );
  const toCreate = async (accepted: boolean) =>
    num(
      `SELECT count(DISTINCT target_name) FROM animal_discoverlife_subgenus
       WHERE outcome = 'placed' AND target_animal_id IS NULL AND (target_ecdysis_standing = 'accepted') = ${accepted}`,
    );
  const rowsOf = async (sql: string) => (await (await conn.run(sql)).getRows()) as unknown[][];
  const unusedNodes = (
    await rowsOf(
      `SELECT scientific_name FROM animal a WHERE rank = 'subgenus'
       AND NOT EXISTS (SELECT 1 FROM animal_discoverlife_subgenus v WHERE v.outcome = 'placed' AND v.target_animal_id = a.entity_id)
       ORDER BY scientific_name`,
    )
  ).map((r) => String(r[0]));
  const notPlaced = { absent: 0, other_genus: 0, ambiguous: 0, no_subgenus: 0 };
  for (const [outcome, n] of await rowsOf(
    "SELECT outcome, count(*) FROM animal_discoverlife_subgenus WHERE outcome <> 'placed' GROUP BY outcome",
  )) {
    notPlaced[outcome as keyof typeof notPlaced] = Number(n);
  }
  const differs = `outcome = 'placed' AND ecdysis_subgenus IS NOT NULL AND ecdysis_subgenus <> target_name`;
  const examples = (
    await rowsOf(
      `SELECT concat(species_name, ': Ecdysis ', ecdysis_subgenus, ', Discover Life ', target_name)
       FROM animal_discoverlife_subgenus WHERE ${differs} ORDER BY species_name LIMIT 10`,
    )
  ).map((r) => String(r[0]));
  return {
    loaded,
    placed,
    nodes: { existing, toCreateAcceptedInEcdysis: await toCreate(true), toCreateNotAcceptedInEcdysis: await toCreate(false) },
    unusedNodes,
    notPlaced,
    ecdysisDiffers: { count: await num(`SELECT count(*) FROM animal_discoverlife_subgenus WHERE ${differs}`), examples },
    notOffered: await num(
      `SELECT count(*) FROM animal a WHERE a.rank = 'subgenus' AND a.ecdysis_tid IS NULL
       AND NOT EXISTS (SELECT 1 FROM animal_curation cu WHERE cu.animal_id = a.entity_id AND cu.kind = 'addition')
       AND NOT EXISTS (SELECT 1 FROM determination d WHERE d.animal_id = a.entity_id)`,
    ),
  };
}

/** The load and its filing in one paragraph, for the job's detail on /jobs. */
export function describeDiscoverLife(r: LoadDiscoverLifeResult): string {
  const p = r.report;
  if (!p.loaded) return `${describeSubgenera(r.filing.subgenera)}`;
  const parts = [
    `${r.rows} names from Discover Life ${r.release} (fetched ${r.fetchedOn}), ${r.accepted} accepted species`,
    describeSubgenera(r.filing.subgenera),
    `${p.nodes.existing} subgenus nodes hold species`,
    p.unusedNodes.length === 0
      ? "every subgenus node in the tree is used"
      : `${p.unusedNodes.length} subgenus nodes hold no species and keep their determinations: ${p.unusedNodes.join(", ")}`,
    `${p.notOffered} subgenus nodes are left out of the Identify specimens picker until Ecdysis has the name, a curation decision adds it or a determination names it`,
    `${p.ecdysisDiffers.count} placed species have a different subgenus in Ecdysis` +
      (p.ecdysisDiffers.examples.length > 0 ? ` (${p.ecdysisDiffers.examples.slice(0, 5).join("; ")}${p.ecdysisDiffers.count > 5 ? "; ..." : ""})` : ""),
    r.filingStale === 0 && r.ecdysisStale === 0
      ? "no filing moves pending"
      : `${r.filingStale} node(s) the filing rule would file elsewhere (animal_filing_stale), ${r.ecdysisStale} Ecdysis id(s) out of date (animal_ecdysis_stale)`,
  ];
  return parts.join("; ");
}

/**
 * Fetch the checklist afresh and load it: the `discoverlife` job on
 * production, started by hand (POST /api/v1/jobs/discoverlife), since the
 * checklist changes with a new draft and not on a clock. The fetch happens
 * before the store is touched and keeps the previous file if it is refused.
 */
/** A 29 MB download and a two-second load take well under this; a stalled one must not hold the job slot all night. */
export const DISCOVERLIFE_DEADLINE_MS = 5 * 60_000;

export async function refreshDiscoverLife(
  conn: DuckDBConnection,
  options: {
    dir: string;
    signal?: AbortSignal;
    deadlineMs?: number;
    fetchChecklist?: typeof fetchDiscoverLife;
    step?: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
  },
): Promise<LoadDiscoverLifeResult> {
  const step = options.step ?? (<T>(_: string, fn: () => Promise<T>) => fn());
  // The run's own signal and a deadline of its own, as the plant-name and tile refreshes have.
  const deadline = AbortSignal.timeout(options.deadlineMs ?? DISCOVERLIFE_DEADLINE_MS);
  const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
  await step("fetch from Zenodo", (): Promise<FetchDiscoverLifeResult> =>
    (options.fetchChecklist ?? fetchDiscoverLife)({ dir: options.dir, signal }),
  );
  return step("load into the store", () => loadDiscoverLife(conn, options.dir));
}

// CLI: pnpm discoverlife:load [db] [--cached]
//   Fetch the checklist into data/discoverlife/, check its md5 and load it.
//   --cached loads the last fetch without asking Zenodo again.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const cached = args.includes("--cached");
  const unknown = args.filter((a) => a.startsWith("--") && a !== "--cached");
  if (unknown.length > 0) {
    console.error("usage: pnpm discoverlife:load [db] [--cached]");
    process.exit(2);
  }
  const dbPath = args.find((a) => !a.startsWith("--")) ?? process.env.BEELINE_DB ?? DEFAULT_DB;
  if (!cached) {
    const fetched = await fetchDiscoverLife();
    console.error(`fetched ${fetched.bytes} bytes to ${fetched.path} (md5 ${fetched.md5})`);
  }
  const instance = await openDuckDb(dbPath);
  const conn = await instance.connect();
  try {
    const result = await loadDiscoverLife(conn);
    await conn.run("CHECKPOINT");
    console.log(JSON.stringify(result, null, 2));
  } finally {
    conn.closeSync();
  }
}
