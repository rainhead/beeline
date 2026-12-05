import { copyFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { migrate, MIGRATIONS_DIR, schemaDrift } from "../src/migrate.js";
import { createMemoryDb, rows } from "./helpers.js";

/**
 * Migration 0138 brings a deployed store to the schema's newsletter tables (beeline-2zej.7), checked by making the
 * store as it was, without them, and migrating it.
 */

const FILE = "0138-newsletters.sql";
const TABLES = ["newsletter", "newsletter_sender", "newsletter_issue", "newsletter_issue_image", "newsletter_issue_withdrawal"];
// Children first, so each drop finds nothing that refers to it.
const DROP_ORDER = ["newsletter_issue_withdrawal", "newsletter_issue_image", "newsletter_issue", "newsletter_sender", "newsletter"];

async function onlyThisMigration(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "migration-0138-"));
  await copyFile(join(MIGRATIONS_DIR, FILE), join(dir, "9999-under-test.sql"));
  return dir;
}

const list = TABLES.map((n) => `'${n}'`).join(", ");
const columns = (conn: DuckDBConnection) =>
  rows(
    conn,
    `SELECT c.table_name, c.column_name, c.data_type, c.is_nullable, c.column_default, d.comment
     FROM information_schema.columns c
     LEFT JOIN duckdb_columns() d ON d.table_name = c.table_name AND d.column_name = c.column_name
     WHERE c.table_name IN (${list}) ORDER BY c.table_name, c.ordinal_position`,
  );
const comments = (conn: DuckDBConnection) => rows(conn, `SELECT table_name, comment FROM duckdb_tables() WHERE table_name IN (${list}) ORDER BY 1`);
const constraints = (conn: DuckDBConnection) =>
  rows(
    conn,
    `SELECT table_name, constraint_type, constraint_text FROM duckdb_constraints()
     WHERE table_name IN (${list}) AND constraint_type IN ('CHECK', 'PRIMARY KEY', 'FOREIGN KEY', 'UNIQUE') ORDER BY 1, 2, 3`,
  );
const seed = (conn: DuckDBConnection) =>
  rows(conn, "SELECT n.slug, p.code, n.name, n.list_id, n.readers FROM newsletter n JOIN program p ON p.entity_id = n.program_id ORDER BY 1");

describe("migration 0138: the newsletter tables", () => {
  it("leaves a deployed store as the schema makes it, comments, constraints and the one seeded row included", async () => {
    const { conn } = await createMemoryDb();
    const built = { columns: await columns(conn), comments: await comments(conn), constraints: await constraints(conn), seed: await seed(conn) };
    expect(built.columns.length).toBeGreaterThan(20);
    expect(built.seed).toEqual([["communique", "MM", "Weekly communique", null, "signed_in"]]);
    // Personal contact details are never seeded into a public repository.
    expect(await rows(conn, "SELECT count(*) FROM newsletter_sender")).toEqual([[0n]]);

    for (const table of DROP_ORDER) await conn.run(`DROP TABLE ${table}`);
    expect(await columns(conn)).toEqual([]);

    expect(await migrate(conn, { dir: await onlyThisMigration() })).toEqual(["9999-under-test.sql"]);
    expect(await columns(conn)).toEqual(built.columns);
    expect(await comments(conn)).toEqual(built.comments);
    expect(await constraints(conn)).toEqual(built.constraints);
    expect(await seed(conn)).toEqual(built.seed);
    expect(await schemaDrift(conn)).toEqual([]);
  });
});
