import { DuckDBConnection } from "@duckdb/node-api";
import { openDuckDb } from "./db.js";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createMemoryDb, SCHEMA_DIR } from "./schema.js";
import { refreshObservationDerivations } from "./refresh-observation-fields.js";

/**
 * Migrations, for databases that outlive a rebuild.
 *
 * `schema/*.sql` remains the schema (ADR 0006): a database built by
 * `db:build` is current by construction, so building stamps every migration
 * as applied and none of them ever runs there. A migration exists for one
 * reason — a *deployed* store, which cannot be blown away, has to catch up.
 * Write the change into `schema/` first, then copy the delta into
 * `migrations/NNNN-slug.sql`.
 *
 * Each migration runs in its own transaction and the run ends with an
 * explicit CHECKPOINT, so the migrated store is one file with nothing left in
 * its WAL. It was first written because DuckDB ≤ 1.5.5 could fail WAL replay
 * after DDL and leave the file unopenable (beeline-vyi); 2.0 replays it
 * (verified 2026-11-07, beeline-c1b).
 */

export const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));

/** The ledger's own DDL — applied to stores that predate it. */
const LEDGER_SCHEMA_FILE = "000_schema_migration.sql";

export interface MigrateOptions {
  /** Directory of migration files; overridden by tests. */
  dir?: string;
  /** Record migrations as applied without running them (see baseline()). */
  baseline?: boolean;
}

const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;

async function scalar(conn: DuckDBConnection, sql: string): Promise<bigint> {
  const [[v]] = (await (await conn.run(sql)).getRows()) as [[bigint]];
  return v;
}

/**
 * What a migration needs to exist before it can run, from a first line
 * `-- needs: a, b`: tables or views that the schema does not make, such as
 * the views legacy promotion leaves behind (ingest/promote-legacy.sql). A
 * store without them has nothing for the migration to change, so it is
 * recorded as applied without running, as a fresh build records every
 * migration; a later promotion into that store makes the objects as they are
 * now. Empty for a migration that names nothing.
 */
export function migrationNeeds(text: string): string[] {
  const first = /^-- needs:(.*)$/m.exec(text.split("\n", 1)[0] ?? "");
  if (first === null) return [];
  return first[1]!
    .split(",")
    .map((n) => n.trim())
    .filter((n) => n !== "");
}

async function hasAll(conn: DuckDBConnection, names: string[]): Promise<boolean> {
  if (names.length === 0) return true;
  const present = await scalar(
    conn,
    `SELECT count(DISTINCT table_name) FROM information_schema.tables
     WHERE table_schema = 'main' AND table_name IN (${names.map(quote).join(", ")})`,
  );
  return Number(present) === new Set(names).size;
}

/** Every migration file, in apply order (filename order). */
export async function migrationFiles(dir = MIGRATIONS_DIR): Promise<string[]> {
  return (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
}

async function hasLedger(conn: DuckDBConnection): Promise<boolean> {
  const present = await scalar(
    conn,
    `SELECT count(*) FROM information_schema.tables
     WHERE table_schema = 'main' AND table_name = 'schema_migration'`,
  );
  return present > 0n;
}

/**
 * Create the ledger if this database predates it. Stores built from the
 * schema already have it; the sandbox, built before migrations existed,
 * does not. Only migrating creates it — asking about state never writes.
 */
async function ensureLedger(conn: DuckDBConnection): Promise<void> {
  if (!(await hasLedger(conn))) {
    await conn.run(await readFile(join(SCHEMA_DIR, LEDGER_SCHEMA_FILE), "utf8"));
  }
}

/** Names already recorded against this database; none if it has no ledger. */
export async function appliedMigrations(conn: DuckDBConnection): Promise<Set<string>> {
  if (!(await hasLedger(conn))) return new Set();
  const rows = await (await conn.run("SELECT name FROM schema_migration ORDER BY name")).getRows();
  return new Set(rows.map(([name]) => String(name)));
}

/** Files this database has not seen, in apply order. */
export async function pendingMigrations(conn: DuckDBConnection, dir = MIGRATIONS_DIR): Promise<string[]> {
  const applied = await appliedMigrations(conn);
  return (await migrationFiles(dir)).filter((f) => !applied.has(f));
}

/**
 * Bring a database forward. Returns the names applied (or stamped), in
 * order; an empty array means it was already current.
 *
 * A failing migration rolls back and is not recorded, so a fixed migration
 * re-runs cleanly. Later migrations do not run: the run stops at the failure.
 */
export async function migrate(conn: DuckDBConnection, opts: MigrateOptions = {}): Promise<string[]> {
  const dir = opts.dir ?? MIGRATIONS_DIR;
  await ensureLedger(conn);
  const pending = await pendingMigrations(conn, dir);
  for (const name of pending) {
    await conn.run("BEGIN TRANSACTION");
    try {
      if (opts.baseline !== true) {
        const text = await readFile(join(dir, name), "utf8");
        // A migration that needs what this store lacks has nothing to change in it.
        if (await hasAll(conn, migrationNeeds(text))) await conn.run(text);
      }
      await conn.run(`INSERT INTO schema_migration (name) VALUES (${quote(name)})`);
      await conn.run("COMMIT");
    } catch (err) {
      await conn.run("ROLLBACK");
      throw new Error(`migration ${name}: ${(err as Error).message}`, { cause: err });
    }
  }
  // Outside any transaction, and only when something changed: see the WAL
  // note above.
  if (pending.length > 0) await conn.run("CHECKPOINT");
  return pending;
}

/**
 * Refresh what is stored from the observation loads: observation_field,
 * observation_place and observation_locality (beeline-amdt.8). A migration
 * can change what they are derived from without changing them: the
 * derivation's own text (0022, 0028, 0032 did) and `atlas_region`, which the
 * place reads. So `pnpm db:migrate` refreshes on every run that applies
 * migrations (including one with nothing pending, which retries a refresh that
 * failed earlier), and no migration has to remember to. Migration 0135 fills
 * the two new tables itself, so this is never what first fills them. A store
 * with none of the tables (a test of the runner on a bare database) has
 * nothing to refresh.
 */
export async function refreshStoredDerivations(conn: DuckDBConnection): Promise<void> {
  if (!(await hasAll(conn, ["observation_field", "observation_place", "observation_locality"]))) return;
  await conn.run("BEGIN TRANSACTION");
  try {
    await refreshObservationDerivations(conn);
    await conn.run("COMMIT");
  } catch (err) {
    await conn.run("ROLLBACK");
    throw err;
  }
  // Outside the transaction, as migrate() does, so the file is left with an empty WAL.
  await conn.run("CHECKPOINT");
}

/**
 * Record every pending migration as applied without running it — for a
 * database that already carries the changes: a fresh build from the schema,
 * or a store someone patched by hand.
 */
export async function baseline(conn: DuckDBConnection, dir = MIGRATIONS_DIR): Promise<string[]> {
  return migrate(conn, { dir, baseline: true });
}

/**
 * Where a database's shape differs from `schema/*.sql` — the answer to "did
 * I forget to write a migration?". Compares the tables and views the schema
 * declares, their columns, and the COMMENT on each of them, against a
 * database freshly built from it. A view's definition is left out (see
 * `comments` below).
 *
 * Tables the schema does not declare are ignored on purpose: a real store
 * also holds the ingestion pipeline's staging tables (`ingest/*.sql`), which
 * are nobody's schema drift.
 */
export async function schemaDrift(conn: DuckDBConnection): Promise<string[]> {
  const shape = async (c: DuckDBConnection): Promise<Map<string, Set<string>>> => {
    const rows = await (
      await c.run(
        `SELECT table_name, column_name FROM information_schema.columns
         WHERE table_schema = 'main' ORDER BY table_name, column_name`,
      )
    ).getRows();
    const byTable = new Map<string, Set<string>>();
    for (const [t, col] of rows) {
      const name = String(t);
      if (!byTable.has(name)) byTable.set(name, new Set());
      byTable.get(name)!.add(String(col));
    }
    return byTable;
  };

  // Comments, as the stored text of the thing they describe: one per view,
  // table and column, keyed the way the drift line names it. A view's
  // definition is NOT compared here: DuckDB stores it re-serialised by the
  // version that wrote it, so a store migrated under 1.x differs in text
  // from a fresh 2.0 build with no difference in meaning (85 of 134 views on
  // the backup of 2026-11-22). Definitions are compared in the test suite,
  // where both sides come from one DuckDB (ADR 0006).
  const comments = async (c: DuckDBConnection): Promise<Map<string, string | null>> => {
    const rows = await (
      await c.run(
        `SELECT view_name, NULL, comment FROM duckdb_views() WHERE NOT internal AND schema_name = 'main' AND database_name = current_database()
         UNION ALL SELECT table_name, NULL, comment FROM duckdb_tables() WHERE schema_name = 'main' AND database_name = current_database()
         UNION ALL SELECT table_name, column_name, comment FROM duckdb_columns() WHERE schema_name = 'main' AND NOT internal AND database_name = current_database()`,
      )
    ).getRows();
    return new Map(rows.map(([t, col, cm]) => [col === null ? String(t) : `${String(t)}.${String(col)}`, cm === null ? null : String(cm)]));
  };

  const { instance, conn: fresh } = await createMemoryDb();
  try {
    const expected = await shape(fresh);
    const expectedComments = await comments(fresh);
    const actualComments = await comments(conn);
    const actual = await shape(conn);
    const drift: string[] = [];
    for (const [table, columns] of expected) {
      const here = actual.get(table);
      if (here === undefined) {
        drift.push(`missing: ${table}`);
        continue;
      }
      for (const col of columns) if (!here.has(col)) drift.push(`missing: ${table}.${col}`);
      for (const col of here) if (!columns.has(col)) drift.push(`not in the schema: ${table}.${col}`);
    }
    // Only objects both sides have: a missing one is already named above.
    for (const [name, comment] of expectedComments) {
      if (actualComments.has(name) && actualComments.get(name) !== comment) drift.push(`comment differs: ${name}`);
    }
    return drift.sort();
  } finally {
    fresh.closeSync();
    instance.closeSync();
  }
}

export interface CliIo {
  log: (line: string) => void;
  warn: (line: string) => void;
}

/**
 * What the CLI does once it has a connection, so it can be tested as the
 * CLI runs it. Returns the process exit code.
 *
 * Two of the three flags are READ-ONLY and stay that way: `--status` says
 * what is applied and what is pending, and `--check` says that and then
 * where the store's shape differs from `schema/*.sql`. Neither applies a
 * migration, creates the ledger, or checkpoints. It was not always so:
 * `--check` used to migrate first and diff after, which read as a diff and
 * wrote like a deploy — run on the local dev store to decide whether
 * migrating was safe, it applied two migrations and stopped at a third
 * (beeline-736). A flag that answers a question must not change the answer.
 *
 * Migrating (no flag, or `--baseline`) still reports drift afterwards,
 * because that is the moment the answer to "did I forget a migration" is
 * worth having.
 */
export async function runCli(
  conn: DuckDBConnection,
  flags: ReadonlySet<string>,
  target: string,
  io: CliIo,
  dir = MIGRATIONS_DIR,
): Promise<number> {
  const unknown = [...flags].filter((f) => !["--status", "--baseline", "--check"].includes(f));
  if (unknown.length > 0) {
    io.warn(`unknown flag(s): ${unknown.join(", ")}`);
    return 2;
  }
  const readOnly = flags.has("--status") || flags.has("--check");
  if (readOnly && flags.has("--baseline")) {
    io.warn("--baseline writes the ledger; it cannot be combined with --status or --check");
    return 2;
  }

  if (readOnly) {
    const applied = await appliedMigrations(conn);
    for (const name of await migrationFiles(dir)) {
      io.log(`${applied.has(name) ? "applied" : "PENDING"}  ${name}`);
    }
  } else {
    const done = await migrate(conn, { dir, baseline: flags.has("--baseline") });
    // Not for --baseline, which runs nothing and so changes nothing they read.
    // On every other run, even with nothing pending, so that a refresh that
    // failed after an earlier run is retried by the next one. A refresh that
    // changes nothing writes nothing.
    if (!flags.has("--baseline")) await refreshStoredDerivations(conn);
    const verb = flags.has("--baseline") ? "stamped" : "applied";
    if (done.length === 0) io.log(`${target} is up to date`);
    for (const name of done) io.log(`${verb} ${name}`);
  }

  // Only a bare --status stops short of the drift report: --check asked for
  // it, and --status beside it must not take it away (CodeRabbit on PR #56).
  if (flags.has("--check") || !flags.has("--status")) {
    const drift = await schemaDrift(conn);
    if (drift.length > 0) {
      // Not always a missing migration: DuckDB cannot DROP COLUMN on a
      // table anything depends on (ADR 0001, "Evidence since"), so a column
      // the schema has dropped leaves a deployed store only at a reseed.
      io.warn(`\n${target} differs from schema/*.sql — a migration or a reseed may be needed:`);
      for (const line of drift) io.warn(`  ${line}`);
    } else if (flags.has("--check")) {
      io.log(`${target} matches schema/*.sql`);
    }
  }
  return 0;
}

// CLI: pnpm db:migrate [--status|--baseline|--check] [target.duckdb]
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const flags = new Set(args.filter((a) => a.startsWith("--")));
  // BEELINE_DB before the bare default, as promotion already reads it. A
  // deployment that names its store somewhere other than the working
  // directory — the Fly machine keeps it on the mounted volume — would
  // otherwise have `pnpm db:migrate` silently CREATE an empty database beside
  // the app and migrate that one, reporting success while the real store
  // stayed untouched. An explicit argument still wins over both.
  const target = args.find((a) => !a.startsWith("--")) ?? process.env.BEELINE_DB ?? "beeline.duckdb";

  // Nothing else may hold the database open (ADR 0005): stop the app first.
  const instance = await openDuckDb(target);
  const conn = await instance.connect();
  try {
    process.exitCode = await runCli(conn, flags, target, { log: console.log, warn: console.warn });
  } finally {
    conn.closeSync();
    instance.closeSync();
  }
}
