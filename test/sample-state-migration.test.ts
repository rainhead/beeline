import { copyFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { migrate, MIGRATIONS_DIR, schemaDrift } from "../src/migrate.js";
import { STATE_COLUMNS } from "../src/sample-change.js";
import { createMemoryDb, rows } from "./helpers.js";

/**
 * The sample_state table (beeline-j5bd) is created empty and unused, for the snapshot the change log compares the
 * store against. The migration is checked by making the store as it was, without the table, and migrating it.
 */

const FILE = "0139-sample-state.sql";

const columns = (conn: DuckDBConnection) =>
  rows(
    conn,
    `SELECT c.column_name, c.data_type, c.is_nullable, c.column_default, d.comment
     FROM information_schema.columns c
     LEFT JOIN duckdb_columns() d ON d.table_name = c.table_name AND d.column_name = c.column_name
     WHERE c.table_name = 'sample_state' ORDER BY c.ordinal_position`,
  );
const tableComment = (conn: DuckDBConnection) => rows(conn, "SELECT comment FROM duckdb_tables() WHERE table_name = 'sample_state'");

describe("sample_state", () => {
  it("has sample_id and then one text column for each column of the snapshot, in order, each with a comment", async () => {
    const { conn } = await createMemoryDb();
    const built = await columns(conn);
    expect(built.map((c) => c[0])).toEqual(["sample_id", ...STATE_COLUMNS]);
    for (const [name, type, nullable, , comment] of built) {
      expect(typeof comment, `comment on ${String(name)}`).toBe("string");
      if (name === "sample_id") continue;
      expect([name, type, nullable]).toEqual([name, "VARCHAR", "YES"]);
    }
    expect(await rows(conn, "SELECT count(*) FROM sample_state")).toEqual([[0n]]);
    // No foreign key: a row outlives a deleted sample.
    expect(await rows(conn, "SELECT count(*) FROM duckdb_constraints() WHERE table_name = 'sample_state' AND constraint_type = 'FOREIGN KEY'")).toEqual([[0n]]);
  });

  it("is brought to a deployed store by migration 0139, which leaves it as the schema makes it", async () => {
    const { conn } = await createMemoryDb();
    const built = { columns: await columns(conn), comment: await tableComment(conn) };
    await conn.run("DROP TABLE sample_state");
    expect(await columns(conn)).toEqual([]);

    const dir = await mkdtemp(join(tmpdir(), "migration-0139-"));
    await copyFile(join(MIGRATIONS_DIR, FILE), join(dir, "9999-under-test.sql"));
    expect(await migrate(conn, { dir })).toEqual(["9999-under-test.sql"]);
    expect(await columns(conn)).toEqual(built.columns);
    expect(await tableComment(conn)).toEqual(built.comment);
    expect(await schemaDrift(conn)).toEqual([]);
  });
});
