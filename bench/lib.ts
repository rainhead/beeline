import { execSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { cpus, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import type { Kysely } from "kysely";
import { createApp } from "../src/app/server.js";
import { SESSION_COOKIE } from "../src/app/cookies.js";
import { cookieSessionResolver, createSession } from "../src/app/session.js";
import { createKysely, duckDbConfig, openDuckDb } from "../src/db.js";
import { migrate, refreshStoredDerivations } from "../src/migrate.js";
import type { Database } from "../src/model.js";
import { duckdbReader } from "../src/person-change.js";
import { bootSampleHistory, type SampleLogPaths } from "../src/sample-change.js";

/**
 * What both benchmarks share: a store to abuse, an app to ask, and a way to
 * say how long things took.
 *
 * The store is always a COPY. The benchmarks write — sessions slide, samples
 * are edited, promotion runs — and exactly one process may hold a store
 * (ADR 0005), so pointing this at the file an app has open would fail at best.
 * The copy is taken file-then-WAL without the owner's cooperation, so on a
 * busy store it can be torn; it opens or it does not, and a store that does
 * not open is copied again.
 *
 * The app is the real one, asked through `app.request`: every route, its
 * session gate, its SSR. What is measured is therefore what a person waits
 * for minus the network, which is the part of it a change to this repository
 * can move. Sessions are real rows behind the real resolver rather than a
 * stub, because the resolver writes on every request (`last_seen_at` slides)
 * and a benchmark that skipped the one write every page makes would be
 * measuring a read-only app that does not exist.
 */

export interface Subject {
  personId: number;
  inatUserId: number;
  cookie: string;
}

export interface Bench {
  dir: string;
  instance: DuckDBInstance;
  db: Kysely<Database>;
  app: ReturnType<typeof createApp>;
  /** The connection the nightly would run on. */
  jobConn: DuckDBConnection;
  /** Its most prolific collector who holds no admin row: the worst case for `mine`. */
  volunteer: Subject;
  /** Somebody with a person_admin row — granted on the copy if the store has none. */
  staff: Subject;
  paths: { corrections: string; sampleLog: string; sampleJournal: string; sampleState: string; personChanges: string; sampleOverlay: string };
  /** The sample history's paths as the app has them: the snapshot is in the store, the file only what was imported. */
  samplePaths: SampleLogPaths;
  close(): Promise<void>;
}

export const ORIGIN = "http://bench.invalid";

export async function rows<T = Record<string, unknown>>(conn: DuckDBConnection, sql: string): Promise<T[]> {
  return (await (await conn.run(sql)).getRowObjectsJson()) as T[];
}

/** The authored files a backup carries under `authored/`, by the name each has there and the path key the bench gives it. */
const AUTHORED_FILES = {
  "corrections.csv": "corrections",
  "sample-change.csv": "sampleLog",
  "sample-state.csv": "sampleState",
  "person-change.csv": "personChanges",
  "sample-overlay.csv": "sampleOverlay",
} as const;

export interface OpenOptions {
  /**
   * A folder of authored files, as a backup holds them (`authored/`): the snapshot, the change log and the overlays
   * are copied into the bench's scratch folder in place of the empty files the benches otherwise start from, so
   * that the work done to record a change is the real size. The person overlay is copied too. Absent: no files.
   */
  authored?: string;
}

/** Every file `authored` must hold, checked before anything is copied so a missing one is reported first. */
// The snapshot file is not required: a backup taken after the snapshot moved into the store carries it as
// `sample-state.csv.imported`, and its store already holds the rows.
const AUTHORED_REQUIRED = [...Object.keys(AUTHORED_FILES).filter((n) => n !== "sample-state.csv"), "person-overlay.csv"];

export async function openBench(sourcePath: string, opts: OpenOptions = {}): Promise<Bench> {
  if (opts.authored !== undefined) {
    for (const name of AUTHORED_REQUIRED) {
      try {
        await stat(join(opts.authored, name));
      } catch {
        throw new Error(`${opts.authored} has no ${name}`);
      }
    }
  }
  const base = process.env.BENCH_TMP ?? tmpdir();
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, "beeline-bench-"));
  const opened: { instance?: DuckDBInstance; db?: Kysely<Database>; jobConn?: DuckDBConnection; conns?: DuckDBConnection[] } = {};
  try {
    return await build(sourcePath, opts, dir, opened);
  } catch (err) {
    // The caller never got a Bench to close: release what was opened and remove the scratch folder.
    try {
      opened.jobConn?.closeSync();
      for (const c of opened.conns ?? []) c.closeSync();
      await opened.db?.destroy();
      opened.instance?.closeSync();
    } catch {
      // Closing is best effort; the original error is the one to report.
    }
    if (process.env.BENCH_KEEP !== "1") await rm(dir, { recursive: true, force: true });
    throw err;
  }
}

async function build(
  sourcePath: string,
  opts: OpenOptions,
  dir: string,
  opened: { instance?: DuckDBInstance; db?: Kysely<Database>; jobConn?: DuckDBConnection; conns?: DuckDBConnection[] },
): Promise<Bench> {
  const dbPath = join(dir, "beeline.duckdb");
  await copyFile(sourcePath, dbPath);
  await copyFile(`${sourcePath}.wal`, `${dbPath}.wal`).catch(() => undefined);

  const instance = await openDuckDb(dbPath);
  opened.instance = instance;
  const db = createKysely(instance);
  opened.db = db;
  const jobConn = await instance.connect();
  opened.jobConn = jobConn;
  // A copy of an older store is brought forward the way a deploy would bring
  // the real one (ADR 0006), so a stale local file benchmarks today's code
  // rather than failing on a table it predates.
  const applied = await migrate(jobConn);
  if (applied.length > 0) {
    console.error(`migrated the copy forward: ${applied.join(", ")}`);
    // As `pnpm db:migrate` does after a migration: a table a migration creates is filled by this, not by the migration.
    await refreshStoredDerivations(jobConn);
  }

  const pick = async (sql: string): Promise<{ person_id: number; inat_user_id: number } | undefined> =>
    (await rows<{ person_id: number; inat_user_id: number }>(jobConn, sql))[0];
  const byVolume = (admin: "IS NULL" | "IS NOT NULL") => `
    SELECT a.person_id, a.inat_user_id
      FROM inat_account a
      JOIN sample_collector sc ON sc.person_id = a.person_id
      LEFT JOIN person_admin pa ON pa.person_id = a.person_id
     WHERE pa.person_id ${admin}
     GROUP BY ALL ORDER BY count(*) DESC, a.person_id LIMIT 1`;
  const volunteerRow = await pick(byVolume("IS NULL"));
  if (volunteerRow === undefined) throw new Error("no collector with an iNat account in this store");
  let staffRow = await pick(byVolume("IS NOT NULL"));
  if (staffRow === undefined) {
    staffRow = await pick(
      `SELECT person_id, inat_user_id FROM inat_account WHERE person_id <> ${volunteerRow.person_id} ORDER BY person_id LIMIT 1`,
    );
    if (staffRow === undefined) throw new Error("no second account to make staff of");
    await jobConn.run(`INSERT INTO person_admin (person_id, granted_by) VALUES (${staffRow.person_id}, 'bench')`);
  }
  const subject = async (r: { person_id: number; inat_user_id: number }): Promise<Subject> => ({
    personId: Number(r.person_id),
    inatUserId: Number(r.inat_user_id),
    cookie: `${SESSION_COOKIE}=${await createSession(db, Number(r.inat_user_id))}`,
  });

  const paths = {
    corrections: join(dir, "corrections.csv"),
    sampleLog: join(dir, "sample-change.csv"),
    sampleJournal: join(dir, "sample-journal.csv"),
    sampleState: join(dir, "sample-state.csv"),
    personChanges: join(dir, "person-change.csv"),
    sampleOverlay: join(dir, "sample-overlay.csv"),
  };
  if (opts.authored !== undefined) {
    for (const [name, key] of Object.entries(AUTHORED_FILES)) {
      await copyFile(join(opts.authored, name), paths[key]).catch((err: NodeJS.ErrnoException) => {
        if (name !== "sample-state.csv" || err.code !== "ENOENT") throw err;
      });
    }
    await copyFile(join(opts.authored, "person-overlay.csv"), join(dir, "person-overlay.csv"));
  }
  // Recorded as each is made, so a failure further on closes them too.
  const extra = (opened.conns ??= []);
  const appConn = await instance.connect();
  extra.push(appConn);
  const printConn = await instance.connect();
  extra.push(printConn);
  const mintConn = await instance.connect();
  extra.push(mintConn);
  const app = createApp({
    db,
    config: { environment: "sandbox", origin: ORIGIN },
    inat: undefined as never,
    resolveSession: cookieSessionResolver(db, ORIGIN),
    correctionsPath: paths.corrections,
    personOverlayPath: join(dir, "person-overlay.csv"),
    sampleOverlayPath: paths.sampleOverlay,
    personChangesPath: paths.personChanges,
    sampleChangesPath: paths.sampleLog,
    sampleJournalPath: paths.sampleJournal,
    sampleStatePath: paths.sampleState,
    // As production wires them (src/app/main.ts): the app's own writes, the print runs' and the place derivation's
    // each on a connection of their own, so a transaction on one does not take the others' statements.
    conn: appConn,
    printConn,
    mintConn,
    // Elevation and areas are derived only where the app is given the files; BENCH_DEM_DIR / BENCH_GAZETTEER name them.
    derivePaths:
      process.env.BENCH_GAZETTEER === undefined && process.env.BENCH_DEM_DIR === undefined
        ? undefined
        : { demDir: process.env.BENCH_DEM_DIR, gazetteerPath: process.env.BENCH_GAZETTEER },
    printRunsDir: join(dir, "print-runs"),
    uploadsDir: join(dir, "uploads"),
  });

  const samplePaths: SampleLogPaths = { log: paths.sampleLog, journal: paths.sampleJournal, state: paths.sampleState };
  // Open it as boot does: the snapshot file is taken into the copy's table before anything is measured, or the
  // benches would measure an empty table and a first pass that baselines.
  if (opts.authored !== undefined) {
    const started = performance.now();
    const boot = await bootSampleHistory(duckdbReader(jobConn), samplePaths, { source: "reconcile" });
    console.error(
      `opened as boot does: ${boot.imported.imported ? `${boot.imported.rows} snapshot rows imported, ${boot.imported.appended} entries written` : "no snapshot file to import"}; ` +
        `the pass wrote ${boot.pass.appended}; ${Math.round(performance.now() - started)} ms`,
    );
    // Every timing after a refusal would be of a pass that does nothing: stop before measuring, with the reason.
    const reason = boot.imported.refused ?? boot.pass.refused;
    if (reason !== null) throw new Error(`the copy's sample history is held, so nothing here would measure a recording: ${reason}`);
  }
  return {
    dir,
    instance,
    db,
    app,
    samplePaths,
    jobConn,
    volunteer: await subject(volunteerRow),
    staff: await subject(staffRow),
    paths,
    async close() {
      for (const c of [jobConn, appConn, printConn, mintConn]) c.closeSync();
      await db.destroy();
      instance.closeSync();
      if (process.env.BENCH_KEEP !== "1") await rm(dir, { recursive: true, force: true });
    },
  };
}

/** A fresh session for somebody: its own row in the session table, so its own row to slide. */
export async function sessionFor(bench: Bench, who: Pick<Subject, "personId" | "inatUserId">): Promise<Subject> {
  return { ...who, cookie: `${SESSION_COOKIE}=${await createSession(bench.db, who.inatUserId)}` };
}

export interface Timing {
  ms: number;
  status: number;
  bytes: number;
  error?: string;
}

/** One request, body read to the end: a streamed CSV is not done when its headers are. */
export async function timed(bench: Bench, who: Subject, path: string, init: RequestInit = {}): Promise<Timing> {
  const started = performance.now();
  try {
    const res = await bench.app.request(path, {
      ...init,
      headers: { cookie: who.cookie, origin: ORIGIN, ...(init.headers as Record<string, string> | undefined) },
    });
    const body = await res.arrayBuffer();
    const t: Timing = { ms: performance.now() - started, status: res.status, bytes: body.byteLength };
    if (res.status >= 500) t.error = new TextDecoder().decode(body).slice(0, 300);
    return t;
  } catch (err) {
    return { ms: performance.now() - started, status: 0, bytes: 0, error: (err as Error).message.slice(0, 300) };
  }
}

export interface Summary {
  n: number;
  p50: number;
  p95: number;
  max: number;
  mean: number;
}

export function summarize(ms: number[]): Summary {
  if (ms.length === 0) return { n: 0, p50: 0, p95: 0, max: 0, mean: 0 };
  const sorted = [...ms].sort((a, b) => a - b);
  // Nearest-rank: with a few dozen samples an interpolated p95 invents a
  // number nobody measured.
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
  const round = (x: number) => Math.round(x * 10) / 10;
  return {
    n: sorted.length,
    p50: round(at(0.5)),
    p95: round(at(0.95)),
    max: round(sorted[sorted.length - 1]!),
    mean: round(sorted.reduce((a, b) => a + b, 0) / sorted.length),
  };
}

/**
 * An error message fit to commit to a public repository: its first line, with
 * everything quoted taken out. DuckDB quotes the offending value in a
 * constraint error — `duplicate key "display_name: …"` — and the store under
 * test is real people's records. What is left is the class of failure, which
 * is what the result is for.
 */
export function publishable(message: string): string {
  return (message.split("\n")[0] ?? "")
    .replace(/"[^"]*"|'[^']*'|`[^`]*`/g, "<…>")
    .replace(/\d{3,}/g, "<n>")
    .slice(0, 160);
}

/** Timings as they were taken, to a tenth of a millisecond: a later reader can compute the statistic we did not. */
export const samples = (ms: number[]) => ms.map((x) => Math.round(x * 10) / 10);

/** How many requests answered with each status. */
export function statusCounts(timings: Timing[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const t of timings) counts[t.status] = (counts[t.status] ?? 0) + 1;
  return counts;
}

/** DuckDB says a write-write collision in several voices; all of them say "conflict". */
export const isConflict = (message: string | undefined) => message !== undefined && /conflict/i.test(message);

/** Everything a later reader needs to decide whether two result files are comparable. */
export async function environment(bench: Bench, sourcePath: string) {
  const one = async (sql: string) => Object.values((await rows(bench.jobConn, sql))[0] ?? {})[0];
  const git = (cmd: string) => {
    try {
      return execSync(cmd, { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    } catch {
      return null;
    }
  };
  const counts: Record<string, number> = {};
  for (const table of ["sample", "specimen", "determination", "observation_field", "person", "animal", "printed_label"]) {
    counts[table] = Number(await one(`SELECT count(*) FROM ${table}`));
  }
  return {
    at: new Date().toISOString(),
    // Which KIND of machine, never its name: a hostname is usually somebody's
    // (CodeRabbit on PR #84). BENCH_HOST names one where "workstation" is too vague.
    host: process.env.FLY_MACHINE_ID
      ? `fly:${process.env.FLY_APP_NAME}:${process.env.FLY_REGION}`
      : (process.env.BENCH_HOST ?? "workstation"),
    // The flags as given, their values only where they are numbers: every
    // other value is a path (`--compare`, `--out`), and a path names a home
    // directory (CodeRabbit on PR #84).
    argv: process.argv.slice(2).map((a) =>
      a.startsWith("--") ? a.replace(/=(?!\d+(\.\d+)?$).*$/, "=<path>") : "<store>",
    ),
    // The image has no .git; a Fly machine says which image it is running instead.
    commit: git("git rev-parse --short HEAD") ?? process.env.FLY_IMAGE_REF?.split(":").pop() ?? null,
    dirty: git("git status --porcelain") === null ? null : git("git status --porcelain") !== "",
    node: process.version,
    duckdb: String(await one("SELECT version()")),
    duckdbThreads: Number(await one("SELECT current_setting('threads')")),
    duckdbMemoryLimit: String(await one("SELECT current_setting('memory_limit')")),
    duckdbConfig: duckDbConfig(),
    cpu: `${cpus()[0]?.model ?? "unknown"} x${cpus().length}`,
    memoryMb: Math.round(totalmem() / 2 ** 20),
    storeMb: Math.round((await stat(sourcePath)).size / 2 ** 20),
    rows: counts,
  };
}

export function table(headers: string[], body: (string | number)[][]): string {
  const cells = [headers, ...body.map((r) => r.map(String))];
  const widths = headers.map((_, i) => Math.max(...cells.map((r) => r[i]!.length)));
  const line = (r: string[]) => r.map((c, i) => (i === 0 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join("  ");
  return [line(cells[0]!), widths.map((w) => "-".repeat(w)).join("  "), ...cells.slice(1).map(line)].join("\n");
}

export async function writeResult(name: string, result: unknown, out: string | undefined): Promise<string> {
  const path = out ?? join("bench", "results", `${name}-${new Date().toISOString().slice(0, 10)}.json`);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, `${JSON.stringify(result, null, 2)}\n`);
  return path;
}

export function args(argv: string[]): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (const a of argv) {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
    if (m) flags[m[1]!] = m[2] ?? "1";
    else positional.push(a);
  }
  return { positional, flags };
}
