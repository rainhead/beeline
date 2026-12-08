import { beforeEach, describe, expect, it } from "vitest";
import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { copyFile, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryDb, insertCleanSample, rows } from "./helpers.js";
import { duckdbReader, kyselyReader, type StateReader } from "../src/person-change.js";
import { createKysely } from "../src/db.js";
import {
  bootSampleHistory,
  checkStoreRestored,
  formatSampleChanges,
  highestFiledId,
  parseSampleChanges,
  readSampleLog,
  readStoreOrigin,
  recordSampleChanges,
  type SampleChange,
  type SampleLogPaths,
} from "../src/sample-change.js";

// The snapshot as the sample_state table (ADR 0009, beeline-j5bd): the same passes as the file, found by the same
// tests of equivalence, and the three things the table adds — import of the file, the guard for a store that was
// put back, and a pass that touches one row.

let conn: DuckDBConnection;
let instance: DuckDBInstance;
let dir: string;
let file: SampleLogPaths;
let table: SampleLogPaths;
const AT = "2026-12-07T10:00:00.000Z";

beforeEach(async () => {
  ({ conn, instance } = await createMemoryDb());
  await conn.run("INSERT INTO person (display_name) VALUES ('Ada Collector')");
  await conn.run("INSERT INTO schema_migration (name) VALUES ('0001-a-store-that-was-built.sql')");
  dir = await mkdtemp(join(tmpdir(), "sample-state-table-"));
  file = { log: join(dir, "file-change.csv"), state: join(dir, "file-state.csv") };
  table = { log: join(dir, "table-change.csv"), state: join(dir, "table-state.csv"), table: true };
});

const read = (): StateReader => duckdbReader(conn);
const sample = (n: string, more: Record<string, string> = {}) => insertCleanSample(conn, { sample_number: `'${n}'`, ...more }, null);
const stateRows = async () => (await rows(conn, "SELECT count(*) FROM sample_state"))[0]![0] as bigint;
const exists = (path: string) => stat(path).then(() => true, () => false);
const logText = async (path: string) => (await readFile(path, "utf8").catch(() => "")).split("\n").filter((l) => l !== "").slice(1).join("\n");
const entries = async (path: string) => parseSampleChanges(await readFile(path, "utf8")).changes;
/** Every row that refers to the sample goes, then the sample. */
const deleteSample = async (id: number) => {
  for (const [t] of (await rows(conn, "SELECT table_name FROM information_schema.columns WHERE column_name = 'sample_id' AND table_name <> 'sample_state' AND table_name IN (SELECT table_name FROM information_schema.tables WHERE table_type = 'BASE TABLE')")) as [string][]) {
    await conn.run(`DELETE FROM ${t} WHERE sample_id = ${id}`);
  }
  await conn.run(`DELETE FROM sample WHERE entity_id = ${id}`);
};
const setLocality = (id: number, v: string) => conn.run(`UPDATE sample SET locality = '${v}' WHERE entity_id = ${id}`);

/** A reader that remembers every statement it ran. */
const spy = () => {
  const ran: string[] = [];
  const reader: StateReader = async (sql) => {
    ran.push(sql);
    return read()(sql);
  };
  return { ran, reader };
};
const touchesSnapshot = (sql: string) => /(^|;\n)\s*(MERGE INTO|INSERT INTO|UPDATE|DELETE FROM)\s+sample_state\b/.test(sql);

describe("the table gives the same history as the file", () => {
  it("the same changes and passes file the same entries", async () => {
    const a = await sample("1");
    const b = await sample("2");
    const pass = async (where: string | undefined, source: "reconcile" | "app", extra: { created?: boolean; author?: string } = {}) => {
      await recordSampleChanges(read(), file, { source, at: AT, where, ...extra });
      await recordSampleChanges(read(), table, { source, at: AT, where, ...extra });
    };
    await pass(undefined, "reconcile");
    await setLocality(a, "Alsea");
    await pass(`s.entity_id = ${a}`, "app", { author: "ada" });
    await conn.run(`UPDATE sample SET sample_number = '9' WHERE entity_id = ${b}`);
    await pass(undefined, "reconcile");
    const c = await sample("3");
    await pass(`s.entity_id = ${c}`, "app", { author: "ada", created: true });
    // Two samples on one reference, then one of them leaves it.
    const d = await sample("3");
    await pass(undefined, "reconcile");
    await conn.run(`UPDATE sample SET sample_number = '4', specimen_count = 7 WHERE entity_id = ${d}`);
    await pass(`s.entity_id = ${d}`, "app", { author: "ada" });
    await setLocality(c, "Adair");
    await pass(undefined, "reconcile");
    await pass(undefined, "reconcile");
    const was = await logText(file.log);
    expect(was.split("\n").length).toBeGreaterThan(20);
    expect(await logText(table.log)).toEqual(was);
    // And both end by saying the same of every sample.
    expect(await stateRows()).toBe(4n);
  });
});

describe("a pass narrowed to one sample touches one row", () => {
  it("never reads the table whole, and writes by id", async () => {
    const a = await sample("1");
    await sample("2");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    await setLocality(a, "Alsea");
    const { ran, reader } = spy();
    const result = await recordSampleChanges(reader, table, { source: "app", author: "ada", where: `s.entity_id = ${a}`, at: AT });
    expect(result.appended).toBe(1);
    // Every statement that names the table is bounded: by id, by LIMIT 1, or it is the one-row write.
    for (const sql of ran.filter((s) => /FROM sample_state\b/.test(s))) expect(sql).toMatch(/WHERE sample_id IN \(\d+\)|LIMIT 1/);
    expect(ran.some((s) => /ON CONFLICT \(sample_id\) DO UPDATE/.test(s))).toBe(true);
    expect(ran.filter(touchesSnapshot)).toHaveLength(1);
    expect((await rows(conn, `SELECT locality FROM sample_state WHERE sample_id = ${a}`))[0]![0]).toBe("Alsea");
  });

  it("still enters a sample its caller has just made, with nothing else read", async () => {
    await sample("1");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    const made = await sample("2");
    const { ran, reader } = spy();
    const result = await recordSampleChanges(reader, table, { source: "app", author: "ada", where: `s.entity_id = ${made}`, created: true, at: AT });
    expect(result.appended).toBeGreaterThan(5);
    for (const sql of ran.filter((s) => /FROM sample_state\b/.test(s))) expect(sql).toMatch(/WHERE sample_id IN \(\d+\)|LIMIT 1/);
  });
});

describe("a full pass writes the difference only", () => {
  it("after no change it updates no row and appends nothing", async () => {
    await sample("1");
    await sample("2");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    const { ran, reader } = spy();
    const result = await recordSampleChanges(reader, table, { source: "reconcile", at: AT });
    expect(result).toMatchObject({ appended: 0, baselined: false });
    expect(ran.filter(touchesSnapshot)).toEqual([]);
    expect(await entries(table.log).catch(() => [])).toEqual([]);
  });

  it("writes the row that changed with a MERGE, and deletes a sample that is gone, by id", async () => {
    const a = await sample("1");
    const b = await sample("2");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    await setLocality(a, "Alsea");
    for (const [t] of (await rows(conn, "SELECT table_name FROM information_schema.columns WHERE column_name = 'sample_id' AND table_name NOT IN ('sample_state') AND table_name IN (SELECT table_name FROM information_schema.tables WHERE table_type = 'BASE TABLE')")) as [string][]) {
      await conn.run(`DELETE FROM ${t} WHERE sample_id = ${b}`);
    }
    await conn.run(`DELETE FROM sample WHERE entity_id = ${b}`);
    const { ran, reader } = spy();
    await recordSampleChanges(reader, table, { source: "reconcile", at: AT });
    const writes = ran.filter(touchesSnapshot);
    expect(writes.some((s) => s.includes("MERGE INTO sample_state"))).toBe(true);
    expect(writes.some((s) => new RegExp(`DELETE FROM sample_state WHERE sample_id IN \\(${b}\\)`).test(s))).toBe(true);
    expect(await stateRows()).toBe(1n);
  });

  it("fills a cell the log has never stated without an entry", async () => {
    const a = await sample("1");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    await conn.run(`UPDATE sample_state SET waivers = NULL, atlas = NULL WHERE sample_id = ${a}`);
    const result = await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    expect(result.appended).toBe(0);
    expect(await rows(conn, `SELECT waivers, atlas FROM sample_state WHERE sample_id = ${a}`)).toEqual([["", ""]]);
  });
});

describe("importing the snapshot file", () => {
  const believedFile = async () => {
    await sample("1");
    await sample("2");
    await recordSampleChanges(read(), file, { source: "reconcile", at: AT });
  };

  it("takes a believed file into the table, appends nothing for a store that has not moved, and renames the file", async () => {
    await believedFile();
    const boot = await bootSampleHistory(read(), { ...table, state: file.state, log: file.log }, { source: "reconcile", at: AT });
    expect(boot.imported).toMatchObject({ imported: true, rows: 2, appended: 0, dropped: 0, tableWasFilled: false });
    expect(await stateRows()).toBe(2n);
    expect(await exists(file.state)).toBe(false);
    expect(await exists(`${file.state}.imported`)).toBe(true);
    expect(boot.pass.appended).toBe(0);
    expect(boot.restore.behind).toBe(0);
  });

  it("records what changed while the file was the snapshot, exactly as a pass over the file does", async () => {
    await believedFile();
    const [[id]] = (await rows(conn, "SELECT min(entity_id) FROM sample")) as [[number]];
    await setLocality(id, "Alsea");
    const boot = await bootSampleHistory(read(), { ...table, state: file.state, log: file.log }, { source: "reconcile", at: AT });
    expect(boot.imported.appended).toBe(1);
    expect((await entries(file.log)).at(-1)).toMatchObject({ field: "locality", new_value: "Alsea" });
    expect((await rows(conn, `SELECT locality FROM sample_state WHERE sample_id = ${id}`))[0]![0]).toBe("Alsea");
  });

  it("does not believe ids a file from another store holds, and still ends with a row for each sample", async () => {
    await believedFile();
    await conn.run("UPDATE schema_migration SET applied_at = applied_at + INTERVAL 1 DAY");
    const paths = { ...table, state: file.state, log: file.log };
    const boot = await bootSampleHistory(read(), paths, { source: "reconcile", at: AT });
    expect(boot.imported).toMatchObject({ imported: true, rows: 2, dropped: 0 });
    expect(boot.imported.appended).toBe(0);
    expect(await stateRows()).toBe(2n);
  });

  it("refuses a file that names samples this store does not hold: nothing imported, nothing renamed, no baseline", async () => {
    const other = await createMemoryDb();
    await other.conn.run("INSERT INTO person (display_name) VALUES ('Ada Collector')");
    await other.conn.run("INSERT INTO schema_migration (name) VALUES ('0001-a-store-that-was-built.sql')");
    for (const n of ["a", "b", "c"]) await insertCleanSample(other.conn, { sample_number: `'${n}'` }, null);
    await recordSampleChanges(duckdbReader(other.conn), file, { source: "reconcile", at: AT });
    await sample("1");
    const paths = { ...table, state: file.state, log: file.log };
    const boot = await bootSampleHistory(read(), paths, { source: "reconcile", at: AT });
    expect(boot.imported.refused).toMatch(/another store's snapshot/);
    expect(boot.pass.refused).toMatch(/another store's snapshot/);
    expect(await exists(file.state)).toBe(true);
    expect(await stateRows()).toBe(0n);
    // A later pass does not baseline the empty table behind the refusal's back.
    expect((await recordSampleChanges(read(), paths, { source: "reconcile", at: AT })).refused).toMatch(/another store's snapshot/);
    expect(await stateRows()).toBe(0n);
  });

  it("repeats harmlessly after a crash between the table's commit and the rename", async () => {
    await believedFile();
    const paths = { ...table, state: file.state, log: file.log };
    await bootSampleHistory(read(), paths, { source: "reconcile", at: AT });
    const before = await rows(conn, "SELECT * FROM sample_state ORDER BY sample_id");
    // The rename did not happen: the file is at the live path again beside a filled table.
    await copyFile(`${file.state}.imported`, file.state);
    const again = await bootSampleHistory(read(), paths, { source: "reconcile", at: AT });
    expect(again.imported).toMatchObject({ imported: true, tableWasFilled: true, appended: 0 });
    expect(await rows(conn, "SELECT * FROM sample_state ORDER BY sample_id")).toEqual(before);
    expect(await exists(file.state)).toBe(false);
  });

  it("lets a file that appears beside a filled table win, and says so", async () => {
    await believedFile();
    const paths = { ...table, state: file.state, log: file.log };
    await bootSampleHistory(read(), paths, { source: "reconcile", at: AT });
    // An older release ran, changed a sample's row in its own file, and left it.
    await copyFile(`${file.state}.imported`, file.state);
    await conn.run("DELETE FROM sample_state WHERE sample_id = (SELECT max(sample_id) FROM sample_state)");
    const again = await bootSampleHistory(read(), paths, { source: "reconcile", at: AT });
    expect(again.imported.tableWasFilled).toBe(true);
    expect(await stateRows()).toBe(2n);
  });

  it("is also made by the first pass of a process that did not boot (a command-line run)", async () => {
    await believedFile();
    const paths = { ...table, state: file.state, log: file.log };
    const result = await recordSampleChanges(read(), paths, { source: "legacy_promotion", at: AT });
    expect(result).toMatchObject({ baselined: false, appended: 0 });
    expect(await stateRows()).toBe(2n);
    expect(await exists(`${file.state}.imported`)).toBe(true);
  });
});

describe("the guard for a store that was put back", () => {
  const entry = (id: number, field: "locality", value: string, store: string): SampleChange => ({
    at: AT, collector: "name:Ada Collector", sample_number: "1", date_start: "2026-07-14", field, old_value: "", new_value: value,
    author: "", source: "reconcile", reason: "", store, sample_id: String(id),
  });
  const restarts = async () => (await readSampleLog(table.log)).restarts;

  it("files an ids_restart line when the log holds ids the store has not drawn", async () => {
    await sample("1");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    const store = await readStoreOrigin(read());
    // The log has an entry under an id above the store's last: the store has gone back.
    await writeFile(table.log, `at,collector,sample_number,date_start,field,old_value,new_value,author,source,reason,store,sample_id\n${formatSampleChanges([entry(store.highestId + 40, "locality", "x", store.identity)])}\n`);
    expect(await highestFiledId(table.log, store.identity)).toBe(store.highestId + 40);
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    expect(await restarts()).toEqual([expect.objectContaining({ store: store.identity, lastId: store.highestId })]);
    // Said once: the entries before the line no longer count, and the next pass is quiet.
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    expect(await restarts()).toHaveLength(1);
  });

  it("does not file one for ids a rolled-back transaction drew", async () => {
    await sample("1");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    for (let i = 0; i < 5; i++) {
      await conn.run("BEGIN");
      await conn.run("SELECT nextval('entity_id_seq')");
      await conn.run("ROLLBACK");
    }
    await setLocality((await rows(conn, "SELECT min(entity_id) FROM sample"))[0]![0] as number, "Alsea");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    expect(await restarts()).toEqual([]);
  });
});

describe("after a store is put back", () => {
  it("sets the rows to what the log last said, says so once, and records the reversals", async () => {
    const a = await sample("1");
    const b = await sample("2");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    await setLocality(a, "Alsea");
    await recordSampleChanges(read(), table, { source: "app", author: "ada", where: `s.entity_id = ${a}`, at: AT });
    // The store and its table go back to before the correction; the log keeps its entry.
    await setLocality(a, "Corvallis");
    await conn.run(`UPDATE sample_state SET locality = 'Corvallis' WHERE sample_id = ${a}`);
    const dry = await checkStoreRestored(read(), table, { source: "reconcile", apply: false });
    expect(dry).toEqual({ behind: 1, byField: { locality: 1 }, marked: false });
    expect(await logText(table.log)).not.toMatch(/restore_found/);

    const boot = await bootSampleHistory(read(), table, { source: "reconcile", at: AT });
    expect(boot.restore).toEqual({ behind: 1, byField: { locality: 1 }, marked: true });
    const log = await readSampleLog(table.log);
    expect(log.restores).toEqual([expect.objectContaining({ samples: 1 })]);
    // The marker is not an entry, and no reader counts it as unreadable.
    expect(parseSampleChanges(await readFile(table.log, "utf8")).malformed).toBe(0);
    const last = log.changes.at(-1)!;
    expect([last.field, last.old_value, last.new_value, last.sample_id]).toEqual(["locality", "Alsea", "Corvallis", String(a)]);
    expect(boot.pass.appended).toBe(1);
    // The other sample was never behind, and the next boot finds nothing.
    expect((await bootSampleHistory(read(), table, { source: "reconcile", at: AT })).restore.behind).toBe(0);
    void b;
  });

  it("finds a store that has moved on normally to be in step with its log", async () => {
    const a = await sample("1");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    await setLocality(a, "Alsea");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    await conn.run(`UPDATE sample SET sample_number = '8' WHERE entity_id = ${a}`);
    await recordSampleChanges(read(), table, { source: "app", where: `s.entity_id = ${a}`, at: AT });
    expect((await bootSampleHistory(read(), table, { source: "reconcile", at: AT })).restore.behind).toBe(0);
  });
});

describe("restart cutoffs", () => {
  it("counts what was filed under ids at or below a restart's last id, after the restart", async () => {
    await sample("1");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    const store = await readStoreOrigin(read());
    const h = store.highestId;
    const e = (id: number): SampleChange => ({
      at: AT, collector: "name:Ada Collector", sample_number: "1", date_start: "2026-07-14", field: "locality", old_value: "", new_value: "x",
      author: "", source: "reconcile", reason: "", store: store.identity, sample_id: String(id),
    });
    const restart = ["" + AT, "", "", "", "ids_restart", "", String(h + 10), "", "reconcile", "", store.identity, ""].join(",");
    const header = "at,collector,sample_number,date_start,field,old_value,new_value,author,source,reason,store,sample_id";
    await writeFile(table.log, `${header}\n${formatSampleChanges([e(h + 5), e(h + 15)])}\n${restart}\n`);
    // Id h+15 is hidden by the restart; h+5 stands, so a store put back to below it is behind the log.
    expect(await highestFiledId(table.log, store.identity)).toBe(h + 5);
    // And entries filed after a restart add to it.
    await writeFile(table.log, `${header}\n${formatSampleChanges([e(h + 5), e(h + 15)])}\n${restart}\n${formatSampleChanges([e(h + 12)])}\n`);
    expect(await highestFiledId(table.log, store.identity)).toBe(h + 12);
  });
});

describe("an import that does not go through", () => {
  const goodFile = async () => {
    const good = { log: join(dir, "good-change.csv"), state: join(dir, "good-state.csv") };
    await recordSampleChanges(read(), good, { source: "reconcile", at: AT });
    return good.state;
  };

  it("is tried again only when the file has changed", async () => {
    const other = await createMemoryDb();
    await other.conn.run("INSERT INTO person (display_name) VALUES ('Ada Collector')");
    await other.conn.run("INSERT INTO schema_migration (name) VALUES ('0001-a-store-that-was-built.sql')");
    for (const n of ["a", "b", "c"]) await insertCleanSample(other.conn, { sample_number: `'${n}'` }, null);
    await recordSampleChanges(duckdbReader(other.conn), file, { source: "reconcile", at: AT });
    await sample("1");
    const paths = { ...table, state: file.state, log: file.log };
    expect((await recordSampleChanges(read(), paths, { source: "reconcile", at: AT })).refused).toMatch(/another store's snapshot/);
    // Unchanged: still refused, and without reading it again.
    expect((await recordSampleChanges(read(), paths, { source: "reconcile", at: AT })).refused).toMatch(/another store's snapshot/);
    // Replaced by the right one: the next pass imports it.
    await copyFile(await goodFile(), file.state);
    const after = await recordSampleChanges(read(), paths, { source: "reconcile", at: AT });
    expect(after.refused).toBeNull();
    expect(await stateRows()).toBe(1n);
    expect(await exists(`${file.state}.imported`)).toBe(true);
  });

  it("is refused, and not tried again, when the table write fails after the pass appended entries", async () => {
    await sample("1");
    const id = (await rows(conn, "SELECT min(entity_id) FROM sample"))[0]![0] as number;
    await recordSampleChanges(read(), file, { source: "reconcile", at: AT });
    await setLocality(id, "Alsea");
    const failing: StateReader = async (sql) => {
      if (/MERGE INTO sample_state/.test(sql)) throw new Error("the disk is full");
      return read()(sql);
    };
    const paths = { ...table, state: file.state, log: file.log };
    const first = await recordSampleChanges(failing, paths, { source: "reconcile", at: AT });
    expect(first.refused).toMatch(/could not be imported.*the disk is full/);
    const appended = (await entries(file.log)).length;
    expect(appended).toBe(1);
    // The next passes, with a reader that works, stop and say so rather than append the same entry again.
    const second = await recordSampleChanges(read(), paths, { source: "reconcile", at: AT });
    expect(second.refused).toMatch(/could not be imported/);
    expect((await entries(file.log)).length).toBe(appended);
    expect(await exists(file.state)).toBe(true);
    expect(await stateRows()).toBe(0n);
  });
});

describe("several statements through the app's own reader", () => {
  it("roll back together: a failure in the second chunk leaves the table empty and the file where it was", async () => {
    for (let i = 0; i < 1000; i++) await sample(String(i + 1));
    await recordSampleChanges(read(), file, { source: "reconcile", at: AT });
    let merges = 0;
    const viaKysely = kyselyReader(createKysely(instance));
    const failing: StateReader = async (sql) => {
      if (!sql.startsWith("BEGIN TRANSACTION")) return viaKysely(sql);
      // The second chunk's statement names a table that is not there.
      const broken = sql.replace(/MERGE INTO sample_state/g, (m) => (++merges === 2 ? "MERGE INTO sample_state_missing" : m));
      return viaKysely(broken);
    };
    const paths = { ...table, state: file.state, log: file.log };
    const result = await recordSampleChanges(failing, paths, { source: "reconcile", at: AT });
    expect(merges).toBeGreaterThanOrEqual(3);
    expect(result.refused).toMatch(/could not be imported/);
    expect(await stateRows()).toBe(0n);
    expect(await exists(file.state)).toBe(true);
    expect(await exists(`${file.state}.imported`)).toBe(false);
    // And through the same reader without the fault, the whole file goes in.
    const fresh = { ...paths, state: join(dir, "second-state.csv") };
    await copyFile(file.state, fresh.state);
    expect((await bootSampleHistory(viaKysely, fresh, { source: "reconcile", at: AT })).imported).toMatchObject({ imported: true, rows: 1000 });
    expect(await stateRows()).toBe(1000n);
  }, 120_000);
});

describe("a cell the log has never stated", () => {
  it("is left alone for a live sample the pass has no state for", async () => {
    const a = await sample("1");
    await sample("2");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    // The sample loses its primary collector: it is in the store, and the pass cannot speak for it.
    await conn.run(`DELETE FROM sample_collector WHERE sample_id = ${a}`);
    await conn.run(`UPDATE sample_state SET waivers = NULL, hold = NULL WHERE sample_id = ${a}`);
    const result = await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    expect(result.refused).toBeNull();
    expect(await rows(conn, `SELECT waivers, hold FROM sample_state WHERE sample_id = ${a}`)).toEqual([[null, null]]);
  });
});

describe("what the file tests cover, with the table", () => {
  it("a sample just made on an id the table gives to another is entered as arriving, with a restart line", async () => {
    const gone = await sample("7");
    await sample("50");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    const made = await sample("50");
    await deleteSample(gone);
    // The table, put back to an earlier copy, gives the new sample's id to the sample that is gone.
    await conn.run(`UPDATE sample_state SET sample_id = ${made} WHERE sample_id = ${gone}`);
    const result = await recordSampleChanges(read(), table, { source: "app", author: "ada", where: `s.entity_id = ${made}`, created: true, at: AT });
    expect(result.appended).toBeGreaterThan(0);
    const log = await readSampleLog(table.log);
    expect(log.changes.every((c) => c.old_value === "" && c.sample_number === "50" && c.author === "ada")).toBe(true);
    expect(log.restarts).toEqual([expect.objectContaining({ lastId: made - 1 })]);
    expect(await rows(conn, `SELECT sample_number FROM sample_state WHERE sample_id = ${made}`)).toEqual([["50"]]);
  });

  it("a sample just made, in a store that went back before any full pass, files the restart line", async () => {
    await sample("1");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    const store = await readStoreOrigin(read());
    const entry: SampleChange = {
      at: AT, collector: "name:Ada Collector", sample_number: "9", date_start: "2026-07-14", field: "locality", old_value: "", new_value: "x",
      author: "", source: "reconcile", reason: "", store: store.identity, sample_id: String(store.highestId + 40),
    };
    await writeFile(table.log, `at,collector,sample_number,date_start,field,old_value,new_value,author,source,reason,store,sample_id\n${formatSampleChanges([entry])}\n`);
    const made = await sample("2");
    const result = await recordSampleChanges(read(), table, { source: "app", author: "ada", where: `s.entity_id = ${made}`, created: true, at: AT });
    expect(result.appended).toBeGreaterThan(0);
    expect((await readSampleLog(table.log)).restarts).toEqual([expect.objectContaining({ store: store.identity, lastId: made - 1 })]);
  });

  it("a one-sample pass for a sample it cannot match puts it off to the next full pass", async () => {
    await sample("1");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    const b = await sample("2");
    const narrowed = await recordSampleChanges(read(), table, { source: "app", author: "ada", where: `s.entity_id = ${b}`, at: AT });
    expect(narrowed.appended).toBe(0);
    expect(await stateRows()).toBe(1n);
    const full = await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    expect(full.appended).toBeGreaterThan(0);
    expect(await stateRows()).toBe(2n);
  });
});
