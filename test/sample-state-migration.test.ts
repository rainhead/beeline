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
const constraints = (conn: DuckDBConnection) =>
  rows(
    conn,
    `SELECT constraint_type, constraint_text FROM duckdb_constraints()
     WHERE table_name = 'sample_state' AND constraint_type IN ('CHECK', 'PRIMARY KEY', 'FOREIGN KEY', 'UNIQUE') ORDER BY 1, 2`,
  );
const tableComment = (conn: DuckDBConnection) => rows(conn, "SELECT comment FROM duckdb_tables() WHERE table_name = 'sample_state'");

describe("sample_state", () => {
  it("has sample_id and one text column for each column of the snapshot, each with a comment", async () => {
    const { conn } = await createMemoryDb();
    const built = await columns(conn);
    // The set of names, not their order: a later ADD COLUMN on a deployed store appends.
    expect(built.map((c) => c[0]).sort()).toEqual(["sample_id", ...STATE_COLUMNS].sort());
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
    const built = { columns: await columns(conn), comment: await tableComment(conn), constraints: await constraints(conn) };
    expect(built.constraints).toEqual([["PRIMARY KEY", expect.any(String)]]);
    await conn.run("DROP TABLE sample_state");
    expect(await columns(conn)).toEqual([]);

    const dir = await mkdtemp(join(tmpdir(), "migration-0139-"));
    await copyFile(join(MIGRATIONS_DIR, FILE), join(dir, "9999-under-test.sql"));
    expect(await migrate(conn, { dir })).toEqual(["9999-under-test.sql"]);
    expect(await columns(conn)).toEqual(built.columns);
    expect(await tableComment(conn)).toEqual(built.comment);
    expect(await constraints(conn)).toEqual(built.constraints);
    expect(await schemaDrift(conn)).toEqual([]);
  });

  it("has a position table of one row, brought to a deployed store by migration 0142", async () => {
    const { conn } = await createMemoryDb();
    const position = () =>
      rows(
        conn,
        `SELECT c.column_name, c.data_type, c.is_nullable, d.comment FROM information_schema.columns c
         LEFT JOIN duckdb_columns() d ON d.table_name = c.table_name AND d.column_name = c.column_name
         WHERE c.table_name = 'sample_state_position' ORDER BY c.ordinal_position`,
      );
    const built = await position();
    expect(built.map((c) => [c[0], c[1], c[2]])).toEqual([["id", "INTEGER", "NO"], ["log_bytes", "BIGINT", "NO"], ["log_fingerprint", "VARCHAR", "NO"]]);
    for (const c of built) expect(typeof c[3]).toBe("string");
    expect(await rows(conn, "SELECT comment FROM duckdb_tables() WHERE table_name = 'sample_state_position'")).toEqual([[expect.any(String)]]);
    // One row at most, and no negative position.
    await conn.run("INSERT INTO sample_state_position (id, log_bytes, log_fingerprint) VALUES (1, 10, 'x')");
    await expect(conn.run("INSERT INTO sample_state_position (id, log_bytes, log_fingerprint) VALUES (2, 10, 'x')")).rejects.toThrow();
    await expect(conn.run("UPDATE sample_state_position SET log_bytes = -1")).rejects.toThrow();
    await conn.run("DROP TABLE sample_state_position");

    const dir = await mkdtemp(join(tmpdir(), "migration-0142-"));
    await copyFile(join(MIGRATIONS_DIR, "0142-sample-state-position.sql"), join(dir, "9999-under-test.sql"));
    expect(await migrate(conn, { dir })).toEqual(["9999-under-test.sql"]);
    expect(await position()).toEqual(built);
    expect(await schemaDrift(conn)).toEqual([]);
  });
});
