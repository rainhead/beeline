import { rm } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { InatClient } from "../src/app/auth.js";
import { en } from "../src/app/messages/en.js";
import { createApp } from "../src/app/server.js";
import { createKysely } from "../src/db.js";
import { duckdbReader } from "../src/person-change.js";
import { bootSampleHistory, readSampleLog, recordSampleChanges, sampleHistoryHold } from "../src/sample-change.js";
import { createMemoryDb, insertCleanSample, rows, scratchPaths } from "./helpers.js";

/**
 * While the app cannot record sample history (a hold: a log that is not the table's, a restore too large to apply, a check
 * that failed), a route that records it answers 503 before it saves anything.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};
const ORIGIN = "http://localhost:3054";

async function heldApp() {
  const { instance, conn } = await createMemoryDb();
  const staff = ((await rows(conn, "INSERT INTO person (display_name) VALUES ('Sam Staff') RETURNING entity_id"))[0]![0] as number);
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${staff})`);
  await conn.run("INSERT INTO schema_migration (name) VALUES ('0001-a-store-that-was-built.sql')");
  const id = await insertCleanSample(conn, { sample_number: "'OBAS-00657'", collector_id: String(staff) }, null);
  const paths = await scratchPaths();
  const samplePaths = { log: paths.sampleChangesPath, state: paths.sampleStatePath, table: true as const };
  const read = duckdbReader(conn);
  await bootSampleHistory(read, samplePaths, { source: "reconcile" });
  const app = createApp({
    ...paths,
    db: createKysely(instance),
    config: { environment: "sandbox" as const, origin: ORIGIN },
    inat: unusedInat,
    resolveSession: async () => ({ personId: staff, login: "sam", iconUrl: null }),
    conn,
    printConn: conn,
  });
  const post = (path: string, fields: Record<string, string>) =>
    app.request(path, { method: "POST", headers: { origin: ORIGIN }, body: new URLSearchParams(fields) });
  return { conn, id, read, samplePaths, app, post };
}

describe("a hold on sample history", () => {
  it("refuses the routes that record it with 503 and the catalog's sentence, saves nothing, and lets reads through", async () => {
    const { conn, id, read, samplePaths, app, post } = await heldApp();
    // The log goes missing while the table records a position in it: the next boot holds.
    await rm(samplePaths.log);
    const boot = await bootSampleHistory(read, samplePaths, { source: "reconcile" });
    expect(boot.pass.refused).toMatch(/missing/);
    expect(sampleHistoryHold(samplePaths)).not.toBeNull();

    const before = await rows(conn, `SELECT locality FROM sample WHERE entity_id = ${id}`);
    for (const [path, fields] of [
      [`/samples/${id}/edit`, { locality: "Somewhere else" }],
      [`/samples/${id}/trap-count`, { trap_count: "9" }],
      [`/samples/${id}/place`, { county: "Benton" }],
      [`/trap-samples/new`, { sample_number: "OBAS-00999" }],
    ] as const) {
      const res = await post(path, { ...fields });
      expect(res.status, path).toBe(503);
      expect(await res.text(), path).toBe(en.errors.sampleHistoryHeld);
    }
    // The API answers in its own shape.
    const api = await app.request(`/api/v1/samples/${id}/locality`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: "{}" });
    expect(api.status).toBe(503);
    expect(await rows(conn, `SELECT locality FROM sample WHERE entity_id = ${id}`)).toEqual(before);
    expect(await rows(conn, "SELECT count(*) FROM sample")).toEqual([[1n]]);
    // Reading still works.
    expect((await app.request(`/samples/${id}`)).status).toBe(200);
  });

  it("ends when the process is booted again with the log put right", async () => {
    const { read, samplePaths } = await heldApp();
    await rm(samplePaths.log);
    await bootSampleHistory(read, samplePaths, { source: "reconcile" });
    expect(sampleHistoryHold(samplePaths)).not.toBeNull();
    await read("DELETE FROM sample_state_position");
    await bootSampleHistory(read, samplePaths, { source: "reconcile" });
    expect(sampleHistoryHold(samplePaths)).toBeNull();
    expect((await recordSampleChanges(read, samplePaths, { source: "reconcile" })).refused).toBeNull();
    expect((await readSampleLog(samplePaths.log)).restores).toEqual([]);
  });
});
