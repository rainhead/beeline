import { beforeEach, describe, expect, it } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { appendFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryDb, insertCleanSample, currentSeasonDate, rows } from "./helpers.js";
import { duckdbReader } from "../src/person-change.js";
import { createKysely } from "../src/db.js";
import { sampleChangeHistory, sampleReference } from "../src/app/record.js";
import { loadSampleHistory, SAMPLE_HISTORY_TABLE } from "../src/legacy-export-history.js";
import {
  foldSampleChanges,
  parseSampleChanges,
  readSampleChanges,
  readSampleLog,
  readSampleHistoryParts,
  readSnapshot,
  readSnapshotFile,
  readStoreOrigin,
  recordSampleChanges,
  sampleHistory,
  SAMPLE_STATE_SQL,
  tripleCountSql,
  type SampleLogPaths,
} from "../src/sample-change.js";

let conn: DuckDBConnection;
let paths: SampleLogPaths;

beforeEach(async () => {
  ({ conn } = await createMemoryDb());
  await conn.run("INSERT INTO person (display_name) VALUES ('Ada Collector')");
  const dir = await mkdtemp(join(tmpdir(), "sample-change-"));
  paths = { log: join(dir, "sample-change.csv"), state: join(dir, "sample-state.csv") };
});

const read = () => duckdbReader(conn);
/** What `pnpm db:build` does to a store it makes: the instant recorded here is the store's identity (STORE_ORIGIN_SQL), so its snapshot's ids are believed. */
const giveStoreAnIdentity = () => conn.run("INSERT INTO schema_migration (name) VALUES ('0001-a-store-that-was-built.sql')");
const record = (opts: Parameters<typeof recordSampleChanges>[2] = { source: "reconcile" }) =>
  recordSampleChanges(read(), paths, opts);

/**
 * The history the page would show for the sample standing on a reference
 * now: the page has the sample in hand, and asks with its id.
 */
const historyAt = async (sample_number: string, date_start: string, collector = "name:Ada Collector") => {
  const quoted = (v: string) => `'${v.replaceAll("'", "''")}'`;
  const standing = await read()(
    `SELECT t.sample_id FROM (${SAMPLE_STATE_SQL}) t
      WHERE t.collector = ${quoted(collector)} AND t.sample_number = ${quoted(sample_number)}
        AND t.date_start = ${quoted(date_start)} ORDER BY 1`,
  );
  return sampleHistory(
    await readSampleLog(paths.log),
    {
      store: (await readStoreOrigin(read())).identity,
      id: String(standing[0]?.sample_id ?? ""),
      collector,
      sample_number,
      date_start,
    },
    standing.length > 1,
  );
};

describe("the baseline lives in the snapshot, not the log", () => {
  it("first pass writes the whole corpus as a snapshot and records nothing", async () => {
    await insertCleanSample(conn);
    const result = await record();
    expect(result).toMatchObject({ appended: 0, baselined: true });
    expect(await readSampleChanges(paths.log)).toEqual([]);
    const snapshot = await readSnapshot(paths.state);
    expect(snapshot?.length).toBe(1);
    const [state] = [...snapshot!.values()];
    expect(state).toMatchObject({
      collector: "name:Ada Collector",
      sample_number: "1",
      date_start: currentSeasonDate(7, 14),
    });
    expect(state!.fields.locality).toBe("Corvallis");
  });

  it("a second pass appends nothing — idempotence is what covers a forgetful writer", async () => {
    await insertCleanSample(conn);
    await record();
    const again = await record();
    expect(again).toMatchObject({ appended: 0, baselined: false, contested: 0 });
  });

  it("a rebuilt store that derives the same state records nothing against the old snapshot", async () => {
    // The reseed case: the control experiment for beeline-6e9 showed
    // derivation is deterministic, so the snapshot carries across a rebuild
    // and the pass after it is silent.
    const id = await insertCleanSample(conn);
    await record();
    // Simulate the rebuild by re-running against the same (identical) store.
    void id;
    expect((await record()).appended).toBe(0);
  });
});

describe("what a pass records", () => {
  it("a changed field is one entry, old and new, attributed to the pass", async () => {
    const id = await insertCleanSample(conn);
    await record();
    await conn.run(`UPDATE sample SET locality = 'Alsea' WHERE entity_id = ${id}`);
    const result = await record({ source: "observation_promotion", at: "2026-08-30T12:00:00Z" });
    expect(result.appended).toBe(1);
    const [entry] = await readSampleChanges(paths.log);
    expect(entry).toMatchObject({
      collector: "name:Ada Collector",
      sample_number: "1",
      date_start: currentSeasonDate(7, 14),
      field: "locality",
      old_value: "Corvallis",
      new_value: "Alsea",
      author: "",
      source: "observation_promotion",
    });
    // And the snapshot moved with it, so the next pass is silent.
    expect((await record()).appended).toBe(0);
  });

  it("a sample arriving after the baseline records its non-empty fields", async () => {
    await insertCleanSample(conn);
    await record();
    await insertCleanSample(conn, { sample_number: "'2'" }, null);
    const result = await record();
    const entries = await readSampleChanges(paths.log);
    // Every entry an arrival: nothing → value, under the new triple.
    expect(result.appended).toBe(entries.length);
    expect(entries.every((e) => e.old_value === "" && e.sample_number === "2")).toBe(true);
    expect(entries.map((e) => e.field)).toContain("locality");
    // Empty fields are not "set to nothing".
    expect(entries.map((e) => e.field)).not.toContain("observation");
  });

  it("a coordinate move is one location entry, not three", async () => {
    const id = await insertCleanSample(conn);
    await record();
    await conn.run(
      `UPDATE sample_location SET latitude = 44.9, longitude = -123.9, elevation_m = NULL,
              elevation_source_id = NULL, elevation_latitude = NULL, elevation_longitude = NULL
        WHERE sample_id = ${id}`,
    );
    await record();
    const entries = await readSampleChanges(paths.log);
    expect(entries.map((e) => e.field)).toEqual(["location"]);
    expect(entries[0]!.old_value).toBe("44.5646,-123.262 ±30 m");
    expect(entries[0]!.new_value).toBe("44.9,-123.9 ±30 m");
  });

  it("a sample whose collector no reference names is counted, not guessed at", async () => {
    // A namesake with no account makes Ada's name ambiguous and neither holds
    // an account, so their samples cannot be referenced.
    await insertCleanSample(conn);
    await conn.run("INSERT INTO person (display_name) VALUES ('Ada Collector')");
    const result = await record();
    expect(result).toMatchObject({ baselined: true, unreferenceable: 1 });
  });
});

describe("a corrected reference moves, and the history follows", () => {
  it("a renumbered linked sample is recognised by its observation and not restarted", async () => {
    const id = await insertCleanSample(conn, { inat_observation_id: "77" });
    await record();
    await conn.run(`UPDATE sample SET locality = 'Alsea' WHERE entity_id = ${id}`);
    await conn.run(`UPDATE sample SET sample_number = '9' WHERE entity_id = ${id}`);
    const result = await record({ source: "reconcile", at: "2026-08-30T12:00:00Z" });
    expect(result).toMatchObject({ appended: 2, contested: 0 });

    const entries = await readSampleChanges(paths.log);
    // The mover is filed under the OLD triple; everything before it too.
    expect(entries.map((e) => [e.field, e.sample_number])).toEqual([
      ["locality", "1"],
      ["sample_number", "1"],
    ]);
    // The page asks with the sample's CURRENT reference and gets the whole story.
    const history = (await historyAt("9", currentSeasonDate(7, 14), "name:Ada Collector"));
    expect(history.map((e) => e.field)).toEqual(["locality", "sample_number"]);
    // Nothing answers to the old triple any more.
    expect(
      (await historyAt("1", currentSeasonDate(7, 14), "name:Ada Collector")),
    ).toEqual([]);
  });

  it("two movers in one pass are both filed under the reference the sample had before it", async () => {
    const id = await insertCleanSample(conn, { inat_observation_id: "77" });
    await record();
    await conn.run(`UPDATE sample SET sample_number = '9', date_start = DATE '${currentSeasonDate(7, 20)}',
                           date_end = DATE '${currentSeasonDate(7, 20)}' WHERE entity_id = ${id}`);
    await record();
    const entries = await readSampleChanges(paths.log);
    // Nothing reads these by reference, so there is no reference in between
    // for the second to be filed under.
    expect(entries.map((e) => [e.sample_number, e.date_start, e.sample_id])).toEqual(
      entries.map(() => ["1", currentSeasonDate(7, 14), String(id)]),
    );
    const history = await historyAt("9", currentSeasonDate(7, 20));
    expect(history.map((e) => e.field).sort()).toEqual(["date_end", "date_start", "sample_number"]);
  });

  it("a renumbered UNLINKED sample restarts: the evidence to follow it is not there", async () => {
    const id = await insertCleanSample(conn, {}, null);
    await record();
    await conn.run(`UPDATE sample SET sample_number = '9' WHERE entity_id = ${id}`);
    const result = await record();
    // Recorded as an arrival under the new triple; the old history stops.
    expect(result.contested).toBe(0);
    const entries = await readSampleChanges(paths.log);
    expect(entries.every((e) => e.old_value === "" && e.sample_number === "9")).toBe(true);
  });

  it("two samples colliding on one reference are each recorded by their own id, and counted", async () => {
    // A is renumbered onto the triple B already holds — a live
    // duplicate_sample_number. One reference now names two samples, so neither
    // is found by it: each is compared with the snapshot row that carries its
    // id (beeline-vdd3). Before, both were recorded as nothing.
    await giveStoreAnIdentity();
    const a = await insertCleanSample(conn, { inat_observation_id: "77" });
    const b = await insertCleanSample(conn, { sample_number: "'2'", inat_observation_id: "88" }, null);
    await record();
    await conn.run(`UPDATE sample SET sample_number = '2' WHERE entity_id = ${a}`);
    const result = await record();
    expect(result).toMatchObject({ appended: 1, colliding: 2, seeded: 0, contested: 0 });
    // Both change while they collide; each change is the sample's own.
    await conn.run(`UPDATE sample SET locality = 'Alsea' WHERE entity_id = ${a}`);
    await conn.run(`UPDATE sample SET locality = 'Adair' WHERE entity_id = ${b}`);
    expect(await record()).toMatchObject({ appended: 2, colliding: 2 });
    // Per sample: the order the store lists the samples of one pass in is not fixed, the order across passes is.
    const entries = await readSampleChanges(paths.log);
    const of = (id: number) => entries.filter((e) => e.sample_id === String(id)).map((e) => [e.field, e.old_value, e.new_value]);
    expect(of(a)).toEqual([["sample_number", "1", "2"], ["locality", "Corvallis", "Alsea"]]);
    expect(of(b)).toEqual([["locality", "Corvallis", "Adair"]]);
    expect(entries).toHaveLength(3);
    // Each page is shown its own entries and not the other's.
    const log = await readSampleLog(paths.log);
    const store = (await readStoreOrigin(read())).identity;
    const page = (id: number) =>
      sampleHistory(log, { store, id: String(id), collector: "name:Ada Collector", sample_number: "2", date_start: currentSeasonDate(7, 14) }, true).map(
        (e) => [e.field, e.new_value],
      );
    expect(page(a)).toEqual([["locality", "Alsea"], ["sample_number", "2"]]);
    expect(page(b)).toEqual([["locality", "Adair"]]);
    expect((await record()).appended).toBe(0);
  });

  it("a resolved collision does not arrive again, and the move into and out of it is recorded", async () => {
    // Each colliding sample keeps its row, so resolving the duplicate is a
    // renumbering like any other; nothing arrives a second time.
    await giveStoreAnIdentity();
    const a = await insertCleanSample(conn, { inat_observation_id: "77" });
    await insertCleanSample(conn, { sample_number: "'2'", inat_observation_id: "88" }, null);
    await record();
    await conn.run(`UPDATE sample SET sample_number = '2' WHERE entity_id = ${a}`);
    await record(); // the collision: A's renumbering is recorded by its id
    await conn.run(`UPDATE sample SET sample_number = '1' WHERE entity_id = ${a}`);
    const resolved = await record();
    expect(resolved).toMatchObject({ appended: 1, colliding: 0, contested: 0 });
    const entries = await readSampleChanges(paths.log);
    expect(entries.map((e) => [e.field, e.old_value, e.new_value])).toEqual([
      ["sample_number", "1", "2"],
      ["sample_number", "2", "1"],
    ]);
    // No arrival for either sample, and a REAL change after the resolution records as exactly one entry.
    await conn.run(`UPDATE sample SET locality = 'Alsea' WHERE entity_id = ${a}`);
    expect((await record()).appended).toBe(1);
  });

  it("concurrent passes over one snapshot are serialized, not interleaved", async () => {
    const id = await insertCleanSample(conn);
    await record();
    await conn.run(`UPDATE sample SET locality = 'Alsea' WHERE entity_id = ${id}`);
    // Fired together: without the queue, both read the pre-change snapshot
    // and both append the same difference to an append-only file.
    const [first, second] = await Promise.all([record(), record()]);
    expect(first.appended + second.appended).toBe(1);
    expect(await readSampleChanges(paths.log)).toHaveLength(1);
  });

  it("the fold never moves a history onto a triple it already knows a sample by", () => {
    // Synthetic on purpose: a recording pass refuses to create this shape
    // (the collision test above), so the guard is exercised directly — it
    // protects the reader against a log written by anything else.
    const entry = (sample_number: string, field: string, old_value: string, new_value: string) => ({
      at: "2026-08-30T12:00:00Z",
      collector: "name:Ada Collector",
      sample_number,
      date_start: currentSeasonDate(7, 14),
      field,
      old_value,
      new_value,
      author: "",
      source: "reconcile",
      reason: "",
    });
    const entries = [
      entry("1", "locality", "", "Corvallis"),
      entry("2", "locality", "", "Adair"),
      // A hand-written move of sample 1 onto sample 2's triple.
      entry("1", "sample_number", "1", "2"),
    ] as never[];
    const folded = foldSampleChanges(entries);
    // Sample 2's history is untouched, and sample 1's stays under its own key.
    const sizes = [...folded.values()].map((v) => (v as unknown[]).length).sort();
    expect(folded.size).toBe(2);
    expect(sizes).toEqual([1, 2]);
  });

  it("two claimants on one history record nothing, and are counted — every pass, not once", async () => {
    // The snapshot row is reachable directly by one sample and via its
    // observation by another: iteration order must not pick the heir.
    const a = await insertCleanSample(conn, { inat_observation_id: "77" });
    await record();
    // A loses its link; a new sample takes the observation over.
    await conn.run(`UPDATE sample SET inat_observation_id = NULL WHERE entity_id = ${a}`);
    await insertCleanSample(conn, { sample_number: "'5'", inat_observation_id: "77" }, null);
    const result = await record();
    expect(result.contested).toBe(2);
    expect(result.appended).toBe(0);
    // The restatement must not write the claimants' current state into the
    // snapshot: that buries the contest — the next pass direct-matches the
    // fresh rows, counts nothing, and the transition is never recorded by
    // any pass (adversarial review of PR #32). The contest stands until a
    // human resolves it, like the person log's.
    const again = await record();
    expect(again.contested).toBe(2);
    expect(again.appended).toBe(0);
  });

  // The sandbox's shape since 2026-10-04: two observations numbered 1 were one
  // sample until promotion split them, and the volunteer had renumbered one to
  // 2. Sample 2 holds the observation the log recorded; sample 1 holds the
  // other. Both claimed the log's row, so the pair was contested on every pass
  // and neither was recorded again. The store lists them in no stated order,
  // and the newcomer filed ahead of the move would be carried into the
  // renumbered sample's history, so both orders are run.
  it.each([
    ["the store's order", false],
    ["the reverse", true],
  ])("a renumbered sample and a newcomer on its old number are told apart by the link (%s)", async (_, reverse) => {
    const a = await insertCleanSample(conn, { inat_observation_id: "77" });
    await record();
    await conn.run(`UPDATE sample SET sample_number = '2' WHERE entity_id = ${a}`);
    await insertCleanSample(conn, { inat_observation_id: "88", locality: "'Alsea'" }, null);
    const reader = read();
    const ordered: typeof reader = async (sql) => {
      const rows = await reader(sql);
      return reverse ? rows.reverse() : rows;
    };
    const result = await recordSampleChanges(ordered, paths, { source: "reconcile" });
    expect(result.contested).toBe(0);

    const entries = await readSampleChanges(paths.log);
    const at = (sample_number: string) => historyAt(sample_number, currentSeasonDate(7, 14));
    // Sample 2 is the sample the log knew, renumbered; nothing else happened to it.
    expect((await at("2")).map((e) => [e.field, e.old_value, e.new_value])).toEqual([["sample_number", "1", "2"]]);
    // Sample 1 is a newcomer, and only the newcomer.
    const newcomer = await at("1");
    expect(newcomer.find((e) => e.field === "observation")?.new_value).toBe("88");
    expect(newcomer.find((e) => e.field === "locality")?.new_value).toBe("Alsea");
    expect(newcomer.every((e) => e.old_value === "")).toBe(true);

    expect(await record()).toMatchObject({ appended: 0, contested: 0 });
  });

  it("a narrowed pass on the newcomer defers rather than overwrite the renumbered sample's row", async () => {
    const a = await insertCleanSample(conn, { inat_observation_id: "77" });
    await record();
    await conn.run(`UPDATE sample SET sample_number = '2' WHERE entity_id = ${a}`);
    const b = await insertCleanSample(conn, { inat_observation_id: "88" }, null);
    // One sample in view, so it cannot see that another holds observation 77.
    const narrowed = await record({ source: "app", author: "ada", where: `s.entity_id = ${b}` });
    expect(narrowed.appended).toBe(0);
    expect([...(await readSnapshot(paths.state))!.values()].map((s) => s.fields.observation)).toEqual(["77"]);
    // The full pass then tells them apart.
    const full = await record();
    expect(full.contested).toBe(0);
    const entries = await readSampleChanges(paths.log);
    expect(
      (await historyAt("2", currentSeasonDate(7, 14), "name:Ada Collector")).map(
        (e) => e.field,
      ),
    ).toEqual(["sample_number"]);
  });

  it("a narrowed pass records a sample renumbered onto a triple another sample holds, under its own id", async () => {
    // Ada's samples 1 and 2 on one day. Staff renumber 2 to 1, which the
    // store allows and flags as a duplicate. The edit screen's one-sample
    // pass cannot see sample 1 beside it, so it once matched the edited
    // sample directly to sample 1's row and recorded the edit as changes to
    // sample 1's history — then restated that row with the other sample's
    // state. It asks the store how many samples stand on the triple, and
    // takes the edited sample's own row by its id: the edit is its author's,
    // under the edited sample's id, and sample 1's row and history stay as
    // they were (beeline-vdd3; before, nothing was recorded).
    await giveStoreAnIdentity();
    const one = await insertCleanSample(conn, { locality: "'Corvallis'" });
    const two = await insertCleanSample(conn, { sample_number: "'2'", locality: "'Alsea'" }, null);
    await record();
    await conn.run(`UPDATE sample SET sample_number = '1' WHERE entity_id = ${two}`);
    const narrowed = await record({ source: "app", author: "ada", where: `s.entity_id = ${two}` });
    expect(narrowed.appended).toBe(1);
    expect(narrowed.colliding).toBeGreaterThan(0);
    const entries = await readSampleChanges(paths.log);
    expect(entries.map((e) => [e.sample_id, e.field, e.old_value, e.new_value, e.author])).toEqual([[String(two), "sample_number", "2", "1", "ada"]]);
    const snapshot = (await readSnapshot(paths.state))!;
    expect(snapshot.find((r) => r.id === String(one))?.fields.locality).toBe("Corvallis");
    expect(snapshot.find((r) => r.id === String(two))?.sample_number).toBe("1");
    // Resolving the duplicate: the renumber back is the full pass's, and sample 1 has nothing to say.
    await conn.run(`UPDATE sample SET sample_number = '2' WHERE entity_id = ${two}`);
    expect(await record()).toMatchObject({ appended: 1, colliding: 0 });
    const all = await readSampleChanges(paths.log);
    expect(all.filter((e) => e.sample_id === String(one))).toEqual([]);
  });

  const inOrder = (reverse: boolean) => {
    const reader = read();
    return (async (sql: string) => {
      const rows = await reader(sql);
      return reverse ? rows.reverse() : rows;
    }) as typeof reader;
  };
  const historyOf = async (sample_number: string) =>
    (await historyAt(sample_number, currentSeasonDate(7, 14), "name:Ada Collector"));

  it.each([
    ["the store's order", false],
    ["the reverse", true],
  ])("a chain of renumbers keeps each history its own (%s)", async (_, reverse) => {
    // 1 becomes 2 while 2 becomes 3. Recorded 1→2 first, the fold would carry
    // sample 1's history onto 2 and then on to 3 with sample 2's (CodeRabbit).
    const a = await insertCleanSample(conn, { inat_observation_id: "77", locality: "'Alsea'" });
    const b = await insertCleanSample(conn, { sample_number: "'2'", inat_observation_id: "88" }, null);
    await record();
    await conn.run(`UPDATE sample SET sample_number = '3' WHERE entity_id = ${b}`);
    await conn.run(`UPDATE sample SET sample_number = '2' WHERE entity_id = ${a}`);
    const result = await recordSampleChanges(inOrder(reverse), paths, { source: "reconcile" });
    expect(result).toMatchObject({ appended: 2, contested: 0 });
    expect((await historyOf("2")).map((e) => [e.old_value, e.new_value])).toEqual([["1", "2"]]);
    expect((await historyOf("3")).map((e) => [e.old_value, e.new_value])).toEqual([["2", "3"]]);
  });

  it.each([
    ["the store's order", false],
    ["the reverse", true],
  ])("two linked samples that swap numbers are each recorded as renumbered (%s)", async (_, reverse) => {
    // Each is followed by its observation to its own row. Read by reference,
    // the log could not say a swap; each entry now says which sample it is
    // about.
    const a = await insertCleanSample(conn, { inat_observation_id: "77" }, null);
    const b = await insertCleanSample(conn, { sample_number: "'2'", inat_observation_id: "88" }, null);
    await record();
    await conn.run(`UPDATE sample SET sample_number = '0' WHERE entity_id = ${a}`);
    await conn.run(`UPDATE sample SET sample_number = '1' WHERE entity_id = ${b}`);
    await conn.run(`UPDATE sample SET sample_number = '2' WHERE entity_id = ${a}`);
    const result = await recordSampleChanges(inOrder(reverse), paths, { source: "reconcile" });
    expect(result).toMatchObject({ appended: 2, contested: 0 });
    expect((await historyOf("1")).map((e) => [e.field, e.old_value, e.new_value])).toEqual([["sample_number", "2", "1"]]);
    expect((await historyOf("2")).map((e) => [e.field, e.old_value, e.new_value])).toEqual([["sample_number", "1", "2"]]);
    expect((await record()).appended).toBe(0);
  });

  it("a displacement whose heir took another row falls back to the triple", async () => {
    // Sample 2, unlinked, takes observation 77 and keeps its own row; sample 1
    // takes another observation. Nobody inherits sample 1's row through the
    // link, so the triple keeps it rather than a newcomer starting on top of
    // a history that is then left to nobody.
    const a = await insertCleanSample(conn, { inat_observation_id: "77" }, null);
    const b = await insertCleanSample(conn, { sample_number: "'2'" }, null);
    await record();
    await conn.run(`UPDATE sample SET inat_observation_id = 88 WHERE entity_id = ${a}`);
    await conn.run(`UPDATE sample SET inat_observation_id = 77 WHERE entity_id = ${b}`);
    expect(await record()).toMatchObject({ appended: 2, contested: 0 });
    expect((await historyOf("1")).map((e) => [e.field, e.old_value, e.new_value])).toEqual([["observation", "77", "88"]]);
    expect((await historyOf("2")).map((e) => [e.field, e.old_value, e.new_value])).toEqual([["observation", "", "77"]]);
  });

  it("a newcomer is not handed the row, while the renumbered sample sits on a shared number", async () => {
    // Found by Fable's review of PR #157. The renumbered sample lands on a
    // number its collector already used that day; its row is its own, by id,
    // and so is not the newcomer's. Before beeline-vdd3 the pass held the
    // newcomer; now it arrives, and the two on the shared number are recorded.
    await giveStoreAnIdentity();
    const s2 = await insertCleanSample(conn, { inat_observation_id: "77", locality: "'Old history'" }, null);
    const s3 = await insertCleanSample(conn, { sample_number: "'2'", inat_observation_id: "99" }, null);
    await record();
    await conn.run(`UPDATE sample SET sample_number = '2' WHERE entity_id = ${s2}`);
    await insertCleanSample(conn, { inat_observation_id: "88", locality: "'Alsea'" }, null);
    const held = await record();
    expect(held).toMatchObject({ colliding: 2, contested: 0 });
    expect([...(await readSnapshot(paths.state))!.values()].map((s) => s.fields.observation).sort()).toEqual(["77", "88", "99"]);

    // The duplicate is resolved, and each sample is recognised.
    await conn.run(`UPDATE sample SET sample_number = '3' WHERE entity_id = ${s3}`);
    expect(await record()).toMatchObject({ colliding: 0, contested: 0 });
    expect((await historyOf("2")).map((e) => [e.field, e.old_value, e.new_value])).toEqual([["sample_number", "1", "2"]]);
    expect((await historyOf("3")).map((e) => [e.field, e.old_value, e.new_value])).toEqual([["sample_number", "2", "3"]]);
    const newcomer = await historyOf("1");
    expect(newcomer.find((e) => e.field === "observation")?.new_value).toBe("88");
    expect(newcomer.every((e) => e.old_value === "")).toBe(true);
  });

  it("a newcomer is held, not handed the row, while the renumbered sample's own claim is contested", async () => {
    // Also from Fable's review: the renumbered sample is contested on its new
    // number, so it may yet be the row's sample, and the newcomer must not
    // take the row in the meantime.
    const s2 = await insertCleanSample(conn, { inat_observation_id: "77", locality: "'Old history'" }, null);
    const c = await insertCleanSample(conn, { sample_number: "'2'", inat_observation_id: "99" }, null);
    await record();
    await conn.run(`UPDATE sample SET sample_number = '3' WHERE entity_id = ${c}`);
    await insertCleanSample(conn, { sample_number: "'4'", inat_observation_id: "99" }, null);
    await conn.run(`UPDATE sample SET sample_number = '2' WHERE entity_id = ${s2}`);
    await insertCleanSample(conn, { inat_observation_id: "88", locality: "'Alsea'" }, null);
    await record();
    expect(await historyOf("1")).toEqual([]);
    expect([...(await readSnapshot(paths.state))!.values()].some((s) => s.fields.observation === "77")).toBe(true);
  });

  it("a snapshot whose header this code did not write re-baselines instead of appending a million arrivals", async () => {
    await insertCleanSample(conn);
    await record();
    // A future field addition changes STATE_COLUMNS; simulate by rewriting
    // the header. Every row is then the wrong width, and an
    // empty-but-non-null read would record the whole corpus as arrivals in
    // an append-only file.
    const { readFile: rf, writeFile: wf } = await import("node:fs/promises");
    const text = await rf(paths.state, "utf8");
    await wf(paths.state, text.replace(/^[^\n]+/, "a,b,c"));
    const result = await record();
    expect(result).toMatchObject({ appended: 0, baselined: true });
    expect(await readSampleChanges(paths.log)).toEqual([]);
  });

  it("a steady pass leaves the snapshot file untouched", async () => {
    await insertCleanSample(conn);
    await record();
    const { stat } = await import("node:fs/promises");
    const before = await stat(paths.state);
    await new Promise((r) => setTimeout(r, 10));
    await record();
    const after = await stat(paths.state);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });
});

describe("the authored, narrowed pass", () => {
  it("matches on the reference alone: a moved triple defers to the next full pass", async () => {
    // The weak tiers' guards are built from the whole store; a one-sample
    // pass has an empty holder index and can never see a second claimant, so
    // granting them here could file this sample's entries under a live
    // sibling's history and delete its snapshot row (adversarial review of
    // PR #32).
    const id = await insertCleanSample(conn, { inat_observation_id: "77" });
    await record();
    await conn.run(`UPDATE sample SET sample_number = '9', locality = 'Alsea' WHERE entity_id = ${id}`);
    const narrowed = await record({ source: "app", author: "ada", where: `s.entity_id = ${id}` });
    // Direct miss (the triple moved): nothing recorded, nothing deleted.
    expect(narrowed.appended).toBe(0);
    expect((await readSnapshot(paths.state))?.length).toBe(1);
    // The full pass follows the observation link and records both changes.
    const full = await record();
    expect(full.appended).toBe(2);
    const history = (await historyAt("9", currentSeasonDate(7, 14), "name:Ada Collector"));
    expect(history.map((e) => e.field).sort()).toEqual(["locality", "sample_number"]);
  });


  it("credits the author with their edit and nothing else", async () => {
    const edited = await insertCleanSample(conn);
    const other = await insertCleanSample(conn, { sample_number: "'2'" }, null);
    await record();
    // Both samples change; only the edit is the author's.
    await conn.run(`UPDATE sample SET locality = 'Alsea' WHERE entity_id = ${edited}`);
    await conn.run(`UPDATE sample SET locality = 'Adair' WHERE entity_id = ${other}`);
    await record({ source: "app", author: "ada", reason: "typo", where: `s.entity_id = ${edited}` });

    let entries = await readSampleChanges(paths.log);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ field: "locality", new_value: "Alsea", author: "ada", reason: "typo" });

    // The other sample's change is still owed — the snapshot was patched, not
    // restated — and the next full pass records it, attributed to itself.
    const swept = await record({ source: "reconcile" });
    expect(swept.appended).toBe(1);
    entries = await readSampleChanges(paths.log);
    expect(entries[1]).toMatchObject({ field: "locality", new_value: "Adair", author: "" });
  });
});

/**
 * The snapshot carries each sample's id, and a pass over the store that
 * wrote it finds a sample's row by that id (beeline-7r0g, ADR 0007's
 * addendum of 2026-11-13). Every test above runs on a store with no
 * identity, where ids are never believed, so they pin the pass as it was
 * before ids. These give the store one.
 */
describe("a snapshot that carries ids, read by the store that wrote it", () => {
  const ada = "name:Ada Collector";
  const day = currentSeasonDate(7, 14);
  const unlinked = (number: string, more: Record<string, string> = {}) =>
    insertCleanSample(conn, { sample_number: `'${number}'`, ...more }, null);
  const numbers = async () => [...(await readSnapshot(paths.state))!.values()].map((s) => s.sample_number).sort();
  const historyOf = async (number: string, date = day) =>
    (await historyAt(number, date, ada)).map(
      (e) => [e.field, e.old_value, e.new_value, e.author],
    );
  const renumber = (id: number, to: string) => conn.run(`UPDATE sample SET sample_number = '${to}' WHERE entity_id = ${id}`);
  const narrowed = (id: number, more: Partial<Parameters<typeof recordSampleChanges>[2]> = {}) =>
    record({ source: "app", author: "ada", where: `s.entity_id = ${id}`, ...more });

  beforeEach(async () => {
    // What `pnpm db:build` does to a store it makes: the instant recorded
    // here is the store's identity (STORE_ORIGIN_SQL).
    await conn.run("INSERT INTO schema_migration (name) VALUES ('0001-a-store-that-was-built.sql')");
  });

  it("a renumbered sample with no observation keeps its history, in a full pass", async () => {
    const id = await unlinked("1");
    await record();
    await conn.run(`UPDATE sample SET locality = 'Alsea' WHERE entity_id = ${id}`);
    await record();
    await renumber(id, "9");
    expect((await record()).appended).toBe(1);
    // Newest first: the renumbering, then what was recorded under the old number.
    expect(await historyOf("9")).toEqual([
      ["sample_number", "1", "9", ""],
      ["locality", "Corvallis", "Alsea", ""],
    ]);
    expect(await numbers()).toEqual(["9"]);
    expect((await record()).appended).toBe(0);
  });

  it("and in a one-sample pass, where the renumbering is its author's", async () => {
    const id = await unlinked("1");
    await record();
    await conn.run(`UPDATE sample SET sample_number = '9', sampling_effort = '8 vane traps' WHERE entity_id = ${id}`);
    expect((await narrowed(id)).appended).toBe(2);
    expect(await historyOf("9")).toEqual([
      ["sampling_effort", "", "8 vane traps", "ada"],
      ["sample_number", "1", "9", "ada"],
    ]);
    expect(await numbers()).toEqual(["9"]);
    expect((await record()).appended).toBe(0);
  });

  it("a new start date and a new number in one save are two entries of one sample", async () => {
    const id = await unlinked("1");
    await record();
    const moved = currentSeasonDate(7, 10);
    await conn.run(`UPDATE sample SET sample_number = '9', date_start = DATE '${moved}' WHERE entity_id = ${id}`);
    await narrowed(id);
    const entries = await readSampleChanges(paths.log);
    expect(entries.map((e) => [e.sample_number, e.date_start, e.field, e.new_value, e.sample_id])).toEqual([
      ["1", day, "sample_number", "9", String(id)],
      ["1", day, "date_start", moved, String(id)],
    ]);
    expect((await historyOf("9", moved)).map((e) => e[0]).sort()).toEqual(["date_start", "sample_number"]);
    expect((await record()).appended).toBe(0);
  });

  it("a sample the caller just made arrives under its author; without the caller's word it waits", async () => {
    await unlinked("1");
    await record();
    const id = await unlinked("2");
    expect((await narrowed(id)).appended).toBe(0);
    const made = await narrowed(id, { created: true });
    expect(made.appended).toBeGreaterThan(0);
    const entries = await readSampleChanges(paths.log);
    expect(entries.every((e) => e.author === "ada" && e.old_value === "" && e.sample_number === "2")).toBe(true);
    expect(await numbers()).toEqual(["1", "2"]);
    expect((await record()).appended).toBe(0);
  });

  it("a sample a full pass entered before its maker's pass ran keeps the file's ids", async () => {
    // The nightly was waiting its turn, read the store after the sample was
    // written, and entered it under nobody's name. The maker's pass then
    // finds a row with the new sample's id under its own reference, which is
    // no sign of another store.
    const other = await unlinked("1");
    await record();
    const made = await unlinked("2");
    expect((await record()).appended).toBeGreaterThan(0);
    expect((await narrowed(made, { created: true })).appended).toBe(0);
    const ids = [...(await readSnapshot(paths.state))!.values()].map((r) => r.id).sort();
    expect(ids).toEqual([String(other), String(made)].sort());
    // So a renumbering after it is still followed.
    await renumber(other, "9");
    expect((await narrowed(other)).appended).toBe(1);
  });

  it("a snapshot from before ids gains them on the next pass, with nothing lost and nothing invented", async () => {
    const id = await unlinked("1");
    await unlinked("2");
    await record();
    // The file as the release before this one wrote it: no first line, no id column.
    const withoutIds = (await readFile(paths.state, "utf8"))
      .split("\n")
      .slice(1)
      .map((line) => line.slice(line.indexOf(",") + 1))
      .join("\n");
    await writeFile(paths.state, withoutIds);
    await conn.run(`UPDATE sample SET locality = 'Alsea' WHERE entity_id = ${id}`);
    const first = await record();
    expect(first).toMatchObject({ appended: 1, baselined: false });
    const rows = [...(await readSnapshot(paths.state))!.values()];
    expect(rows.map((r) => r.id).sort()).toEqual([String(id), String(id + 1)].sort());
    // So the renumbering after it is followed.
    await renumber(id, "9");
    expect((await narrowed(id)).appended).toBe(1);
    expect((await historyOf("9")).map((e) => e[0])).toEqual(["sample_number", "locality"]);
  });

  it("gains them on a pass with nothing to record, too", async () => {
    // The pass after the deploy is usually a quiet one, and a quiet pass
    // leaves the file alone. Left without ids, the first trap sample
    // renumbered afterwards would be entered as a second sample arriving.
    const id = await unlinked("1");
    await record();
    const withoutIds = (await readFile(paths.state, "utf8"))
      .split("\n")
      .slice(1)
      .map((line) => line.slice(line.indexOf(",") + 1))
      .join("\n");
    await writeFile(paths.state, withoutIds);
    expect((await record()).appended).toBe(0);
    expect([...(await readSnapshot(paths.state))!.values()].map((r) => r.id)).toEqual([String(id)]);
  });

  describe("when the snapshot is out of step with the store", () => {
    // The three sequences CodeRabbit found in the first attempt at this,
    // which told the pass the reference a sample used to have. Each begins
    // with a move that was made and never recorded.

    it("a move onto a number another sample has left, unrecorded, is its author's, and the other row stays", async () => {
      const a = await unlinked("1", { locality: "'Alsea'" });
      const b = await unlinked("2", { locality: "'Adair'" });
      await record();
      await renumber(b, "3");
      await renumber(a, "2");
      expect((await narrowed(a)).appended).toBe(1);
      // Two rows under 2: A's, and B's as last recorded.
      expect(await numbers()).toEqual(["2", "2"]);
      expect(await historyOf("2")).toEqual([["sample_number", "1", "2", "ada"]]);
      expect(await historyOf("3")).toEqual([]);
      expect((await record()).appended).toBe(1);
      expect(await historyOf("3")).toEqual([["sample_number", "2", "3", ""]]);
      expect(await historyOf("2")).toEqual([["sample_number", "1", "2", "ada"]]);
      expect(await numbers()).toEqual(["2", "3"]);
      expect((await record()).appended).toBe(0);
    });

    it("a sample entered on such a number arrives under its author, and is not compared with the row still there", async () => {
      const b = await unlinked("1");
      await record();
      await renumber(b, "3");
      const made = await unlinked("1", { locality: "'Alsea'" });
      expect((await narrowed(made, { created: true })).appended).toBeGreaterThan(0);
      expect(await numbers()).toEqual(["1", "1"]);
      // The newcomer arrives; nothing says its locality changed from B's.
      const arrived = await historyOf("1");
      expect(arrived.length).toBeGreaterThan(0);
      expect(arrived.every((e) => e[1] === "" && e[3] === "ada")).toBe(true);
      expect((await record()).appended).toBe(1);
      expect(await historyOf("3")).toEqual([["sample_number", "1", "3", ""]]);
      expect(await historyOf("1")).toEqual(arrived);
      expect(await numbers()).toEqual(["1", "3"]);
    });

    it("a second move takes the sample's own row, not the one it stood on", async () => {
      const a = await unlinked("1", { locality: "'Alsea'" });
      const b = await unlinked("2", { locality: "'Adair'" });
      await record();
      await renumber(b, "3");
      await renumber(a, "2");
      expect((await narrowed(a)).appended).toBe(1);
      await renumber(a, "4");
      expect((await narrowed(a)).appended).toBe(1);
      expect(await historyOf("4")).toEqual([
        ["sample_number", "2", "4", "ada"],
        ["sample_number", "1", "2", "ada"],
      ]);
      // B's row is still B's, for the full pass to move.
      expect(await numbers()).toEqual(["2", "4"]);
      expect((await record()).appended).toBe(1);
      expect(await historyOf("3")).toEqual([["sample_number", "2", "3", ""]]);
    });
  });

  it("two samples that swap numbers are each recorded as renumbered, and keep their histories", async () => {
    const a = await unlinked("1", { locality: "'Alsea'" });
    const b = await unlinked("2", { locality: "'Adair'" });
    await record();
    await conn.run(`UPDATE sample SET locality = 'Philomath' WHERE entity_id = ${a}`);
    await record();
    await renumber(a, "x");
    await renumber(b, "1");
    await renumber(a, "2");
    expect((await record()).appended).toBe(2);
    expect(await historyOf("2")).toEqual([
      ["sample_number", "1", "2", ""],
      ["locality", "Alsea", "Philomath", ""],
    ]);
    expect(await historyOf("1")).toEqual([["sample_number", "2", "1", ""]]);
    const rows = [...(await readSnapshot(paths.state))!.values()];
    expect(rows.map((r) => [r.sample_number, r.id]).sort()).toEqual([
      ["1", String(b)],
      ["2", String(a)],
    ]);
    expect((await record()).appended).toBe(0);
  });

  it("a sample may stand on the number of a row that stays", async () => {
    // T1's row is under 5 and T1 itself has gone to 6, which T2 holds: the two
    // are recorded by their ids (beeline-vdd3; before, neither could be, and
    // both rows stayed). T3 is entered on 5. Read by reference, the log took 5
    // for T1 and T3 had to wait; its entries now say they are T3's.
    const t1 = await unlinked("5");
    const t2 = await unlinked("6");
    await record();
    await renumber(t1, "6");
    const t3 = await unlinked("5", { locality: "'Alsea'" });
    expect((await narrowed(t3, { created: true })).appended).toBeGreaterThan(0);
    const arrived = await historyOf("5");
    expect(arrived.every((e) => e[1] === "" && e[3] === "ada")).toBe(true);
    // T1's renumbering is recorded by the full pass; T2 and T3 have nothing to say.
    expect(await record()).toMatchObject({ appended: 1, contested: 0 });
    expect(await numbers()).toEqual(["5", "6", "6"]);
    // The duplicate is resolved, and T2's move is recorded.
    await renumber(t2, "7");
    await record();
    expect(await historyOf("7")).toEqual([["sample_number", "6", "7", ""]]);
    expect(await historyOf("6")).toEqual([["sample_number", "5", "6", ""]]);
    expect(await historyOf("5")).toEqual(arrived);
    expect(await numbers()).toEqual(["5", "6", "7"]);
    expect((await record()).appended).toBe(0);
  });

  it("a sample entered on the number of a deleted one arrives, and is not compared with its row", async () => {
    const gone = await unlinked("7", { locality: "'Alsea'" });
    await unlinked("8");
    await record();
    await conn.run(`DELETE FROM sample_collector WHERE sample_id = ${gone}`);
    await conn.run(`DELETE FROM sample_method WHERE sample_id = ${gone}`);
    await conn.run(`DELETE FROM sample WHERE entity_id = ${gone}`);
    await unlinked("7", { locality: "'Adair'" });
    await record();
    const arrived = await historyOf("7");
    expect(arrived.length).toBeGreaterThan(0);
    expect(arrived.every((e) => e[1] === "")).toBe(true);
    expect(await numbers()).toEqual(["7", "8"]);
  });

  describe("a number and a start date corrected in one save", () => {
    // Recorded as two moves, and the reference between them is one the
    // sample never had. Net sample numbers restart every day, so "really
    // sample 1 of the next day" passes through sample 1 of this one.
    const next = currentSeasonDate(7, 15);
    const setUp = async () => {
      const one = await unlinked("1", { locality: "'Alsea'" });
      const four = await unlinked("4", { locality: "'Adair'" });
      await record();
      await conn.run(`UPDATE sample SET locality = 'Philomath' WHERE entity_id = ${one}`);
      await conn.run(`UPDATE sample SET locality = 'Monroe' WHERE entity_id = ${four}`);
      await record();
      return { one, four };
    };
    const correct = (id: number) =>
      conn.run(`UPDATE sample SET sample_number = '1', date_start = DATE '${next}', date_end = DATE '${next}' WHERE entity_id = ${id}`);

    for (const pass of ["full", "one-sample"] as const) {
      it(`leaves the sample it passes through its own history (${pass} pass)`, async () => {
        const { four } = await setUp();
        await correct(four);
        if (pass === "full") await record();
        else await narrowed(four);
        // The other sample keeps its history, and the corrected one its own.
        expect(await historyOf("1")).toEqual([["locality", "Alsea", "Philomath", ""]]);
        expect((await historyOf("1", next)).map((e) => [e[0], e[2]]).sort()).toEqual([
          ["date_end", next],
          ["date_start", next],
          ["locality", "Monroe"],
          ["sample_number", "1"],
        ]);
        expect((await record()).appended).toBe(0);
      });
    }

    it("two samples corrected across each other keep their own histories", async () => {
      // A goes from 4 of the 14th to 1 of the 15th, B from 2 of the 15th to
      // 1 of the 14th.
      const a = await unlinked("4", { locality: "'Alsea'" });
      const b = await unlinked("2", { locality: "'Adair'", date_start: `DATE '${next}'`, date_end: `DATE '${next}'` });
      await record();
      await conn.run(`UPDATE sample SET locality = 'Philomath' WHERE entity_id = ${a}`);
      await conn.run(`UPDATE sample SET locality = 'Monroe' WHERE entity_id = ${b}`);
      await record();
      await correct(a);
      await conn.run(`UPDATE sample SET sample_number = '1', date_start = DATE '${day}', date_end = DATE '${day}' WHERE entity_id = ${b}`);
      await record();
      const localities = async (date: string) => (await historyOf("1", date)).filter((e) => e[0] === "locality").map((e) => e[2]);
      expect(await localities(next)).toEqual(["Philomath"]);
      expect(await localities(day)).toEqual(["Monroe"]);
      expect((await record()).appended).toBe(0);
    });

    it("is recorded where every reference in between is another sample's", async () => {
      // Read by reference, either order of the two moves passed through
      // another sample, and the corrected one was held.
      const { four } = await setUp();
      await unlinked("4", { date_start: `DATE '${next}'`, date_end: `DATE '${next}'` });
      await record();
      await correct(four);
      expect((await narrowed(four)).appended).toBe(3);
      expect(await record()).toMatchObject({ appended: 0, contested: 0 });
      expect((await historyOf("1", next)).map((e) => e[0]).sort()).toEqual([
        "date_end",
        "date_start",
        "locality",
        "sample_number",
      ]);
      expect(await historyOf("1")).toEqual([["locality", "Alsea", "Philomath", ""]]);
    });
  });

  it("a swap between a sample followed by its id and one followed by its observation is two renumberings", async () => {
    const a = await unlinked("1", { locality: "'Alsea'" });
    const b = await unlinked("2", { locality: "'Adair'", inat_observation_id: "77" });
    await record();
    // B's row as a pass leaves it when it could not record B: without an id.
    const text = await readFile(paths.state, "utf8");
    expect(text).toContain(`\n${b},`);
    await writeFile(paths.state, text.replace(`\n${b},`, "\n,"));
    await renumber(a, "x");
    await renumber(b, "1");
    await renumber(a, "2");
    await record();
    const entries = await readSampleChanges(paths.log);
    expect(entries.map((e) => [e.sample_id, e.field, e.old_value, e.new_value]).sort()).toEqual([
      [String(a), "sample_number", "1", "2"],
      [String(b), "sample_number", "2", "1"],
    ]);
    expect((await record()).appended).toBe(0);
  });

  it("a renamed collector's samples are followed by id, in a one-sample pass and in the full pass after it", async () => {
    const edited = await unlinked("1");
    await unlinked("2");
    await record();
    await conn.run("UPDATE person SET display_name = 'Ada Lovelace' WHERE display_name = 'Ada Collector'");
    await conn.run(`UPDATE sample SET locality = 'Alsea' WHERE entity_id = ${edited}`);
    // Whoever edits one of her samples before the nightly is entered as the
    // author of its collector change as well (ADR 0007's addendum).
    expect((await narrowed(edited)).appended).toBe(2);
    expect((await record()).appended).toBe(1);
    const entries = await readSampleChanges(paths.log);
    expect(entries.map((e) => [e.sample_number, e.field, e.new_value, e.author])).toEqual([
      ["1", "locality", "Alsea", "ada"],
      ["1", "collector", "name:Ada Lovelace", "ada"],
      ["2", "collector", "name:Ada Lovelace", ""],
    ]);
    const history = (await historyAt("1", day, "name:Ada Lovelace"));
    expect(history.map((e) => e.field)).toEqual(["locality", "collector"]);
    expect((await record()).appended).toBe(0);
  });

  it("a sample left with no primary collector keeps its row, and does not arrive again when it has one", async () => {
    const id = await unlinked("1");
    await unlinked("2");
    await unlinked("3");
    await record();
    const [[collector]] = (await rows(conn, `SELECT person_id FROM sample_collector WHERE sample_id = ${id}`)) as [[number]];
    await conn.run(`DELETE FROM sample_collector WHERE sample_id = ${id}`);
    expect((await record()).appended).toBe(0);
    expect(await numbers()).toEqual(["1", "2", "3"]);
    await conn.run(`INSERT INTO sample_collector (sample_id, person_id, position) VALUES (${id}, ${collector}, 1)`);
    expect((await record()).appended).toBe(0);
  });

  it("deleting the newest sample is not a store put back: the ids are still believed", async () => {
    // The mark is the last id the store handed out, which a delete does not lower.
    const id = await unlinked("1");
    await unlinked("2");
    await unlinked("3");
    const newest = await unlinked("4");
    await record();
    await conn.run(`DELETE FROM sample_collector WHERE sample_id = ${newest}`);
    await conn.run(`DELETE FROM sample_method WHERE sample_id = ${newest}`);
    await conn.run(`DELETE FROM sample WHERE entity_id = ${newest}`);
    await renumber(id, "9");
    expect((await record()).appended).toBe(1);
    expect(await historyOf("9")).toEqual([["sample_number", "1", "9", ""]]);
  });

  describe("ids that are not this store's are not believed", () => {
    it("a sample just made whose id the snapshot gives to another is entered as arriving, not as that one renumbered", async () => {
      // A store put back to an earlier copy whose ids have caught up with
      // the snapshot's, where the pass the app makes as it starts failed.
      const gone = await unlinked("7");
      await record();
      const made = await unlinked("50");
      const text = await readFile(paths.state, "utf8");
      await writeFile(paths.state, text.replace(`\n${gone},`, `\n${made},`));
      expect((await narrowed(made, { created: true })).appended).toBeGreaterThan(0);
      const entries = await readSampleChanges(paths.log);
      expect(entries.every((e) => e.old_value === "" && e.sample_number === "50" && e.author === "ada")).toBe(true);
      // The log says that ids from the new sample's on are being handed out
      // again, and the file is left with no id this pass did not believe.
      const { identity } = await readStoreOrigin(read());
      expect((await readSampleLog(paths.log)).restarts).toEqual([{ before: 0, store: identity, lastId: made - 1 }]);
      expect((await readSnapshot(paths.state))!.map((r) => r.id)).toEqual(["", ""]);
    });

    it("a sample just made on the number of a row whose id is not believed arrives, and is not compared with it", async () => {
      // A store put back, the pass at its start failed, and a lost sample is
      // entered again under its old number.
      const lost = await unlinked("7", { locality: "'Alsea'" });
      await record();
      await conn.run(`DELETE FROM sample_collector WHERE sample_id = ${lost}`);
      await conn.run(`DELETE FROM sample_method WHERE sample_id = ${lost}`);
      await conn.run(`DELETE FROM sample WHERE entity_id = ${lost}`);
      const text = await readFile(paths.state, "utf8");
      const [origin, ...rest] = text.split("\n");
      const [mark, identity] = origin!.split(",");
      await writeFile(paths.state, [`${mark},${identity},${lost + 1000}`, ...rest].join("\n"));
      const made = await unlinked("7", { locality: "'Adair'" });
      expect((await narrowed(made, { created: true })).appended).toBeGreaterThan(0);
      const entries = await readSampleChanges(paths.log);
      expect(entries.every((e) => e.old_value === "" && e.author === "ada" && e.sample_id === String(made))).toBe(true);
      expect((await readSampleLog(paths.log)).restarts).toEqual([{ before: 0, store: identity, lastId: made - 1 }]);
      // One row under the number, and the full pass has nothing to add but its own line.
      expect(await numbers()).toEqual(["7"]);
      expect((await record()).appended).toBe(0);
      expect((await historyOf("7")).every((e) => e[1] === "" && e[3] === "ada")).toBe(true);
    });

    it("a new sample that shares its number, whose id the snapshot gives to another, is still not believed to be that one", async () => {
      const gone = await unlinked("7");
      await unlinked("50");
      await record();
      const made = await unlinked("50");
      const text = await readFile(paths.state, "utf8");
      await writeFile(paths.state, text.replace(`\n${gone},`, `\n${made},`));
      const pass = await narrowed(made, { created: true });
      expect(pass.colliding).toBeGreaterThan(0);
      const { identity } = await readStoreOrigin(read());
      expect((await readSampleLog(paths.log)).restarts).toEqual([{ before: 0, store: identity, lastId: made - 1 }]);
      // No row is left carrying the new sample's id for a later pass to follow.
      expect((await readSnapshot(paths.state))!.some((r) => r.id === String(made))).toBe(false);
    });

    it("a sample just made on the number of a row with another observation leaves that row for its own sample", async () => {
      // A has moved to 3 since the snapshot was written, and B is entered on
      // A's old number before any full pass.
      const a = await unlinked("1", { inat_observation_id: "77" });
      await unlinked("9");
      await record();
      await conn.run(`UPDATE sample SET locality = 'Alsea' WHERE entity_id = ${a}`);
      await record();
      const text = await readFile(paths.state, "utf8");
      const [origin, ...rest] = text.split("\n");
      const [mark, identity] = origin!.split(",");
      await writeFile(paths.state, [`${mark},${identity},${1_000_000}`, ...rest].join("\n"));
      await renumber(a, "3");
      const b = await unlinked("1", { inat_observation_id: "88" });
      expect((await narrowed(b, { created: true })).appended).toBeGreaterThan(0);
      expect(await numbers()).toEqual(["1", "1", "9"]);
      await record();
      // A is followed by its observation, and keeps what was recorded before.
      expect(await historyOf("3")).toEqual([
        ["sample_number", "1", "3", ""],
        ["locality", "Corvallis", "Alsea", ""],
      ]);
      expect((await historyOf("1")).every((e) => e[1] === "" && e[3] === "ada")).toBe(true);
      expect((await record()).appended).toBe(0);
    });

    it("the line names the id before the new sample's even where the new sample shares its number", async () => {
      // A sample on a shared number is recorded by its id, and its id is
      // one the log may have entries under.
      await unlinked("7");
      await record();
      const text = await readFile(paths.state, "utf8");
      const [origin, ...rest] = text.split("\n");
      const [mark, identity] = origin!.split(",");
      await writeFile(paths.state, [`${mark},${identity},${1_000_000}`, ...rest].join("\n"));
      const made = await unlinked("7");
      const pass = await narrowed(made, { created: true });
      // Recorded by its id now (beeline-vdd3), as arriving; before, nothing.
      expect(pass.appended).toBeGreaterThan(0);
      expect(pass.colliding).toBeGreaterThan(0);
      expect((await readSampleLog(paths.log)).restarts).toEqual([{ before: 0, store: identity, lastId: made - 1 }]);
    });

    it("a one-sample pass adds no ids of its own, and the full pass after it writes this store's", async () => {
      const id = await unlinked("1");
      await record();
      const first = (await readFile(paths.state, "utf8")).split("\n")[0];
      await conn.run("UPDATE schema_migration SET applied_at = applied_at + INTERVAL 1 DAY");
      await conn.run(`UPDATE sample SET locality = 'Alsea' WHERE entity_id = ${id}`);
      expect((await narrowed(id)).appended).toBe(1);
      // The first line still names the store that wrote the file but no longer says its colliding samples have rows
      // by id, and no row has an id.
      expect((await readFile(paths.state, "utf8")).split("\n")[0]).toBe(first!.split(",").slice(0, 3).join(","));
      expect([...(await readSnapshot(paths.state))!.values()].map((r) => r.id)).toEqual([""]);
      expect((await record()).appended).toBe(0);
      expect((await readFile(paths.state, "utf8")).split("\n")[0]).not.toBe(first);
      expect([...(await readSnapshot(paths.state))!.values()].map((r) => r.id)).toEqual([String(id)]);
    });

    // Two samples that stay put beside the one that moves: a snapshot that
    // mostly names samples the store does not hold is refused whole, and a
    // refused pass would leave these tests nothing to look at.
    const sampleAmongOthers = async () => {
      const id = await unlinked("1");
      await unlinked("2");
      await unlinked("3");
      return id;
    };
    const restarts = async (id: number) => {
      await renumber(id, "9");
      expect((await record()).refused).toBeNull();
      // As before ids: an arrival under the new number, the old history stopped.
      const history = await historyOf("9");
      expect(history.length).toBeGreaterThan(0);
      expect(history.every((e) => e[1] === "")).toBe(true);
    };

    it("a store built at another time, whose ids may be the same numbers", async () => {
      const id = await sampleAmongOthers();
      await record();
      await conn.run("UPDATE schema_migration SET applied_at = applied_at + INTERVAL 1 DAY");
      await restarts(id);
    });

    it("a store put back to an earlier copy, which will draw the snapshot's later ids again", async () => {
      const id = await sampleAmongOthers();
      await record();
      // The snapshot was written when the store held a sample with a higher id.
      const text = await readFile(paths.state, "utf8");
      const [origin, ...rest] = text.split("\n");
      const [mark, identity] = origin!.split(",");
      await writeFile(paths.state, [`${mark},${identity},${id + 1000}`, ...rest].join("\n"));
      await restarts(id);
      // That pass wrote the file as this store's, so the next move is followed.
      const lastId = (await rows(conn, "SELECT last_value FROM duckdb_sequences() WHERE sequence_name = 'entity_id_seq'"))[0]![0];
      expect((await readFile(paths.state, "utf8")).split("\n")[0]).toBe(`${mark},${identity},${lastId},colliding_by_id`);
      await renumber(id, "10");
      expect((await record()).appended).toBe(1);
      expect((await historyOf("10"))[0]).toEqual(["sample_number", "9", "10", ""]);
    });

    it("a store with no identity at all", async () => {
      await conn.run("DELETE FROM schema_migration");
      const id = await sampleAmongOthers();
      await record();
      await restarts(id);
    });
  });
});

describe("the file", () => {
  it("is read leniently: a malformed row costs itself, not the page", async () => {
    const text = [
      "at,collector,sample_number,date_start,field,old_value,new_value,author,source,reason",
      "2026-08-30T12:00:00Z,name:Ada Collector,1,2026-07-14,locality,,Corvallis,,reconcile,",
      "not,enough,cells",
      "2026-08-30T12:00:00Z,name:Ada Collector,1,2026-07-14,not_a_field,,x,,reconcile,",
    ].join("\n");
    const { changes, malformed } = parseSampleChanges(text);
    expect(changes).toHaveLength(1);
    expect(malformed).toBe(2);
  });

  it("reads, through its cache, exactly what a fresh parse of the file says, whoever appended", async () => {
    const fresh = async () => {
      const { changes, restarts, shared, restores } = parseSampleChanges(await readFile(paths.log, "utf8"));
      return { changes, restarts, shared, restores };
    };
    const id = await insertCleanSample(conn);
    await record();
    await conn.run(`UPDATE sample SET locality = 'Adair' WHERE entity_id = ${id}`);
    await record();
    await readSampleChanges(paths.log); // the cache now holds the file

    // This process's own append extends the cache.
    await conn.run(`UPDATE sample SET locality = 'Alsea' WHERE entity_id = ${id}`);
    await record();
    expect(await readSampleLog(paths.log)).toEqual(await fresh());
    expect((await readSampleChanges(paths.log)).map((c) => c.new_value)).toEqual(["Adair", "Alsea"]);

    // Somebody else's append, and an unterminated last line, are read from the file.
    await appendFile(paths.log, "2026-08-30T12:00:00Z,name:Ada Collector,1,2026-07-14,locality,Alsea,Blodgett,,reconcile,");
    expect(await readSampleLog(paths.log)).toEqual(await fresh());
    await conn.run(`UPDATE sample SET locality = 'Burnt Woods' WHERE entity_id = ${id}`);
    await record();
    expect(await readSampleLog(paths.log)).toEqual(await fresh());
    expect((await readSampleChanges(paths.log)).map((c) => c.new_value)).toEqual(["Adair", "Alsea", "Blodgett", "Burnt Woods"]);

    // A write cut off inside a quoted value: the next append continues that
    // value as far as a full parse is concerned, so the cache must say so too.
    await appendFile(paths.log, '\n2026-08-30T12:00:00Z,name:Ada Collector,1,2026-07-14,locality,Burnt Woods,Alsea,,reconcile,"cut off');
    await readSampleChanges(paths.log);
    await conn.run(`UPDATE sample SET locality = 'Blodgett' WHERE entity_id = ${id}`);
    await record();
    expect(await readSampleLog(paths.log)).toEqual(await fresh());
  });

  it("drops its cache rather than extend a record cut off after a line break inside a quoted value", async () => {
    const id = await insertCleanSample(conn);
    await record();
    await conn.run(`UPDATE sample SET locality = 'Adair' WHERE entity_id = ${id}`);
    await record();
    await appendFile(paths.log, '2026-08-30T12:00:00Z,name:Ada Collector,1,2026-07-14,locality,Adair,Alsea,,reconcile,"first line\n');
    await readSampleChanges(paths.log);
    await conn.run(`UPDATE sample SET locality = 'Blodgett' WHERE entity_id = ${id}`);
    await record();
    expect(await readSampleChanges(paths.log)).toEqual(parseSampleChanges(await readFile(paths.log, "utf8")).changes);
  });

  it("round-trips values that carry commas and quotes", async () => {
    const id = await insertCleanSample(conn);
    await record();
    await conn.run(`UPDATE sample SET locality = 'Alsea, "the bend"' WHERE entity_id = ${id}`);
    await record();
    const entries = await readSampleChanges(paths.log);
    expect(entries[0]!.new_value).toBe('Alsea, "the bend"');
    // And the snapshot, which restates rather than appends.
    const snapshot = await readSnapshot(paths.state);
    expect([...snapshot!.values()][0]!.fields.locality).toBe('Alsea, "the bend"');
  });

  it("the log carries coordinates and their source the way the page reads them", async () => {
    await insertCleanSample(conn);
    await record();
    const raw = await readFile(paths.state, "utf8");
    // The first line says which store wrote the file; the header follows it.
    expect(raw.split("\n")[1]).toContain("sample_id,collector,sample_number,date_start");
    expect(raw).toContain("±30 m");
  });
});

describe("a number-and-date coincidence is not an identity", () => {
  it("a live collector's row cannot be claimed by somebody else's matching pair", async () => {
    // Ada's unlinked sample and Bo's unlinked sample; Ada renumbers hers so
    // her old row sits unclaimed, and Bo renumbers HIS onto that exact
    // (number, date) pair in the same pass. The pair is unique in the
    // snapshot — but Ada still collects here, so her row is not Bo's to
    // inherit (the person log's liveness gate, ported; CodeRabbit on PR #33).
    await conn.run("INSERT INTO person (display_name) VALUES ('Bo Collector')");
    const bo = "(SELECT entity_id FROM person WHERE display_name = 'Bo Collector')";
    const ada = await insertCleanSample(conn, { sample_number: "'7'" }, null);
    const his = await insertCleanSample(conn, { sample_number: "'8'", collector_id: bo }, null);
    await record();
    await conn.run(`UPDATE sample SET sample_number = '9' WHERE entity_id = ${ada}`);
    await conn.run(`UPDATE sample SET sample_number = '7' WHERE entity_id = ${his}`);
    await record();
    const entries = await readSampleChanges(paths.log);
    // Nothing of Ada's history was handed to Bo: every entry under her
    // collector ref stays hers, and Bo's renumber is recognised (or arrives)
    // under his own.
    expect(entries.some((e) => e.collector === "name:Ada Collector" && e.author === "" &&
                               e.field === "sample_number" && e.new_value === "7")).toBe(false);
  });

  it("a row whose link a colliding sample still holds cannot be claimed by a matching pair either", async () => {
    await giveStoreAnIdentity();
    // Ada's sample 3 is linked to observation 77. Bo has two samples both
    // numbered 3 on the same day, a live duplicate the pass records as
    // nothing. One of Bo's is corrected to Ada, so it now collides with
    // hers instead and the other stands alone on Bo's number. That one
    // reaches Ada's row by number and date. Ada is still here and still
    // holds 77 — but on a shared triple, so the pass could not list her
    // among the live collectors or the observation holders, and handed her
    // row to Bo's sample: "unlinked from 77, collector Ada -> Bo", about a
    // sample that never carried 77.
    await conn.run("INSERT INTO person (display_name) VALUES ('Bo Collector')");
    const bo = "(SELECT entity_id FROM person WHERE display_name = 'Bo Collector')";
    const ada = "(SELECT entity_id FROM person WHERE display_name = 'Ada Collector')";
    await insertCleanSample(conn, { sample_number: "'3'", inat_observation_id: "77" }, null);
    const moved = await insertCleanSample(conn, { sample_number: "'3'", collector_id: bo }, null);
    await insertCleanSample(conn, { sample_number: "'3'", collector_id: bo }, null);
    expect(await record()).toMatchObject({ baselined: true, colliding: 2 });

    await conn.run(`UPDATE sample_collector SET person_id = ${ada} WHERE sample_id = ${moved}`);
    const pass = await record();
    expect(pass.colliding).toBe(2);

    const entries = await readSampleChanges(paths.log);
    expect(entries.filter((e) => e.collector === "name:Ada Collector")).toEqual([]);
    expect(entries.filter((e) => e.field === "observation" && e.old_value === "77")).toEqual([]);
    // The moved sample's own change is recorded by its id, under the reference it had.
    expect(entries.map((e) => [e.sample_id, e.collector, e.field, e.old_value, e.new_value])).toEqual([
      [String(moved), "name:Bo Collector", "collector", "name:Bo Collector", "name:Ada Collector"],
    ]);
    expect((await record()).appended).toBe(0);
  });
});

describe("what the pass deliberately does not say", () => {
  it("a vanished sample records nothing — its history simply stops", async () => {
    const id = await insertCleanSample(conn);
    await insertCleanSample(conn, { sample_number: "'2'" }, null);
    await record();
    await conn.run(`DELETE FROM sample_collector WHERE sample_id = ${id}`);
    await conn.run(`DELETE FROM sample_location WHERE sample_id = ${id}`);
    await conn.run(`DELETE FROM sample_method WHERE sample_id = ${id}`);
    await conn.run(`DELETE FROM sample WHERE entity_id = ${id}`);
    const result = await record();
    expect(result.appended).toBe(0);
    // And the snapshot dropped the row, so a lookalike arriving later is an
    // arrival, not a resurrection.
    const snapshot = await readSnapshot(paths.state);
    expect(snapshot?.length).toBe(1);
    void rows;
  });
});

describe("a snapshot another store wrote", () => {
  const replaceCorpus = async (numbers: string[]) => {
    for (const t of ["sample_atlas", "sample_location", "sample_collector", "sample_method", "sample"]) await conn.run(`DELETE FROM ${t}`);
    for (const n of numbers) await insertCleanSample(conn, { sample_number: `'${n}'` });
  };

  it("is refused whole when it mostly names samples this store does not hold: nothing appended, nothing restated", async () => {
    // beeline-hrw: the screenshot fixture — a scratch store with thirty
    // samples — booted against the shared data/ paths and restated the
    // snapshot with its own samples. The real store's next pass then found
    // a row for nothing it held, and the vanishing rule plus the arrival
    // rule made that 1,085,665 entries in a file that cannot be un-appended.
    await replaceCorpus(["1", "2", "3"]);
    await record();
    const { readFile: rf, unlink } = await import("node:fs/promises");
    const before = await rf(paths.state, "utf8");
    await replaceCorpus(["9"]);
    const result = await record({ source: "observation_promotion" });
    expect(result).toMatchObject({ appended: 0, baselined: false });
    expect(result.refused).toMatch(/3 of its 3 rows/);
    expect(await rf(paths.state, "utf8")).toBe(before);
    expect(await readSampleChanges(paths.log)).toEqual([]);
    // The way back is the one the message names: delete the snapshot, and
    // the next pass is the baseline — after which recording resumes.
    await unlink(paths.state);
    expect(await record()).toMatchObject({ appended: 0, baselined: true, refused: null });
    await conn.run("UPDATE sample SET locality = 'Albany'");
    expect(await record()).toMatchObject({ appended: 1, refused: null });
  });

  it("in the other direction too: the scratch store's own pass leaves the real snapshot standing", async () => {
    // Refusing rather than re-baselining is what makes the mistake free:
    // had the fixture's boot been allowed to restate, the real snapshot
    // would already be gone by the time the real pass could notice.
    await replaceCorpus(["1", "2", "3", "4", "5"]);
    await record();
    const { readFile: rf } = await import("node:fs/promises");
    const real = await rf(paths.state, "utf8");
    await replaceCorpus(["8"]);
    const result = await record();
    expect(result.refused).toMatch(/5 of its 5 rows/);
    expect(await rf(paths.state, "utf8")).toBe(real);
    // The real store returns and finds its own snapshot: a steady pass.
    await replaceCorpus(["1", "2", "3", "4", "5"]);
    expect(await record()).toMatchObject({ appended: 0, refused: null });
  });

  it("a snapshot with no rows is no snapshot: the corpus arriving is the baseline, not a million events", async () => {
    // The app booted on a freshly built store before anything was promoted.
    expect(await record()).toMatchObject({ appended: 0, baselined: true });
    await insertCleanSample(conn);
    expect(await record()).toMatchObject({ appended: 0, baselined: true, refused: null });
    expect((await readSnapshot(paths.state))?.length).toBe(1);
  });
});

/**
 * Every entry says which sample it is about, and a history is read by that
 * (beeline-zytd, ADR 0007's addendum of 2026-11-14). The logs in the first
 * group are written by hand, to say exactly what the reader is given; the
 * second group runs passes over a store.
 */
describe("a history is read by the sample's id", () => {
  const ada = "name:Ada Collector";
  const day = "2026-07-14";
  const S = "1793743314352911";
  const header = "at,collector,sample_number,date_start,field,old_value,new_value,author,source,reason,store,sample_id";
  /** An entry from before entries carried ids: ten cells. */
  const old = (at: string, number: string, field: string, was: string, now: string) =>
    `${at},${ada},${number},${day},${field},${was},${now},,reconcile,`;
  const entry = (at: string, number: string, field: string, was: string, now: string, id: string, store = S) =>
    `${old(at, number, field, was, now)},${store},${id}`;
  const restart = (at: string, lastId: number, store = S) => `${at},,,,ids_restart,,${lastId},,reconcile,,${store},`;
  const logOf = (...lines: string[]) => {
    const { changes, restarts, malformed } = parseSampleChanges([header, ...lines].join("\n"));
    expect(malformed).toBe(0);
    return { changes, restarts };
  };
  const sample = (id: string, number: string, store = S) => ({ store, id, collector: ada, sample_number: number, date_start: day });
  const told = (history: { field: string; old_value: string; new_value: string }[]) =>
    history.map((e) => [e.field, e.old_value, e.new_value]);

  it("what was filed by reference before ids is joined to the sample's first entry with one", () => {
    const log = logOf(
      old("2026-09-01T00:00:00Z", "1", "locality", "Corvallis", "Alsea"),
      old("2026-09-02T00:00:00Z", "2", "locality", "Adair", "Monroe"),
      entry("2026-11-15T00:00:00Z", "1", "sample_number", "1", "9", "7"),
      entry("2026-11-16T00:00:00Z", "9", "locality", "Alsea", "Philomath", "7"),
    );
    expect(told(sampleHistory(log, sample("7", "9")))).toEqual([
      ["locality", "Alsea", "Philomath"],
      ["sample_number", "1", "9"],
      ["locality", "Corvallis", "Alsea"],
    ]);
    // A sample nothing has been filed for since is still read by its reference.
    expect(told(sampleHistory(log, sample("8", "2")))).toEqual([["locality", "Adair", "Monroe"]]);
    // And a sample that now stands on 1 is not sample 7, whose first entry names 1.
    expect(sampleHistory(log, sample("12", "1"))).toEqual([]);
  });

  it("another store's ids are not this store's", () => {
    const log = logOf(
      old("2026-09-01T00:00:00Z", "1", "locality", "Corvallis", "Alsea"),
      entry("2026-11-15T00:00:00Z", "1", "locality", "Alsea", "Philomath", "7", "another-store"),
    );
    // The same number in this store is some other sample; what was filed by
    // reference is still read.
    expect(told(sampleHistory(log, sample("7", "1")))).toEqual([["locality", "Corvallis", "Alsea"]]);
    expect(told(sampleHistory(log, sample("7", "1", "another-store")))).toEqual([
      ["locality", "Alsea", "Philomath"],
      ["locality", "Corvallis", "Alsea"],
    ]);
  });

  it("a sample entered as arriving is shown the whole of that pass and nothing before it", () => {
    const log = logOf(
      // On a number a vanished sample's history is still under (beeline-pe4b).
      old("2026-09-01T00:00:00Z", "1", "locality", "Corvallis", "Alsea"),
      // The id's earlier holder, in a store since put back.
      entry("2026-11-10T00:00:00Z", "5", "locality", "Adair", "Monroe", "7"),
      entry("2026-11-15T00:00:00Z", "1", "kind", "", "net", "7"),
      entry("2026-11-15T00:00:00Z", "1", "locality", "", "Philomath", "7"),
      entry("2026-11-15T00:00:00Z", "1", "collector", "", ada, "7"),
      entry("2026-11-15T00:00:00Z", "1", "sample_number", "", "1", "7"),
      entry("2026-11-15T00:00:00Z", "1", "date_start", "", day, "7"),
      entry("2026-11-16T00:00:00Z", "1", "locality", "Philomath", "Kings Valley", "7"),
    );
    expect(told(sampleHistory(log, sample("7", "1")))).toEqual([
      ["locality", "Philomath", "Kings Valley"],
      ["kind", "", "net"],
      ["locality", "", "Philomath"],
      ["collector", "", ada],
      ["sample_number", "", "1"],
      ["date_start", "", day],
    ]);
  });

  it("two samples whose first entries name one reference are neither shown what was filed under it", () => {
    const log = logOf(
      old("2026-09-01T00:00:00Z", "1", "locality", "Corvallis", "Alsea"),
      entry("2026-11-15T00:00:00Z", "1", "sample_number", "1", "2", "7"),
      entry("2026-11-16T00:00:00Z", "1", "sample_number", "1", "3", "8"),
    );
    expect(told(sampleHistory(log, sample("7", "2")))).toEqual([["sample_number", "1", "2"]]);
    expect(told(sampleHistory(log, sample("8", "3")))).toEqual([["sample_number", "1", "3"]]);
  });

  it("a sample sharing its reference is shown its own entries and nothing filed under the reference", () => {
    const log = logOf(
      old("2026-09-01T00:00:00Z", "1", "locality", "Corvallis", "Alsea"),
      entry("2026-11-15T00:00:00Z", "4", "sample_number", "4", "1", "7"),
    );
    expect(sampleHistory(log, sample("8", "1"), true)).toEqual([]);
    expect(told(sampleHistory(log, sample("7", "1"), true))).toEqual([["sample_number", "4", "1"]]);
  });

  it("a sample sharing its reference is shown none of what was filed under it before ids, though it has entries of its own", () => {
    // beeline-vdd3: a colliding sample now has entries of its own, whose first one names the reference, so the
    // older entries would be joined to it; they cannot be told to be its or the other's.
    const log = logOf(
      old("2026-09-01T00:00:00Z", "1", "locality", "Corvallis", "Alsea"),
      entry("2026-11-15T00:00:00Z", "1", "locality", "Alsea", "Philomath", "7"),
    );
    expect(told(sampleHistory(log, sample("7", "1"), true))).toEqual([["locality", "Alsea", "Philomath"]]);
    // Alone on the reference, it is shown them.
    expect(told(sampleHistory(log, sample("7", "1"), false))).toEqual([
      ["locality", "Alsea", "Philomath"],
      ["locality", "Corvallis", "Alsea"],
    ]);
  });

  it("after ids begin again, an id above the last one is another sample", () => {
    const log = logOf(
      entry("2026-11-10T00:00:00Z", "5", "locality", "Adair", "Monroe", "900"),
      entry("2026-11-10T00:00:00Z", "6", "locality", "Alsea", "Philomath", "700"),
      entry("2026-11-10T00:00:00Z", "8", "locality", "Alsea", "Philomath", "900", "another-store"),
      restart("2026-11-12T00:00:00Z", 800),
      entry("2026-11-13T00:00:00Z", "1", "county", "Benton", "Linn", "900"),
    );
    expect(log.restarts).toEqual([{ before: 3, store: S, lastId: 800 }]);
    expect(told(sampleHistory(log, sample("900", "1")))).toEqual([["county", "Benton", "Linn"]]);
    expect(told(sampleHistory(log, sample("700", "6")))).toEqual([["locality", "Alsea", "Philomath"]]);
    expect(sampleHistory(log, sample("900", "8", "another-store"))).toHaveLength(1);
  });

  describe("over a store", () => {
    const today = currentSeasonDate(7, 14);
    const unlinked = (number: string, more: Record<string, string> = {}) =>
      insertCleanSample(conn, { sample_number: `'${number}'`, ...more }, null);
    const at = async (number: string) => told(await historyAt(number, today));

    beforeEach(async () => {
      await conn.run("INSERT INTO schema_migration (name) VALUES ('0001-a-store-that-was-built.sql')");
    });

    it("a renumber onto a number a deleted sample once held strands nothing (beeline-pe4b)", async () => {
      const one = await unlinked("1");
      const two = await unlinked("2");
      await record();
      await conn.run(`UPDATE sample SET locality = 'Alsea' WHERE entity_id = ${two}`);
      await conn.run(`UPDATE sample SET locality = 'Adair' WHERE entity_id = ${one}`);
      await record();
      await conn.run(`DELETE FROM sample_collector WHERE sample_id = ${two}`);
      await conn.run(`DELETE FROM sample_method WHERE sample_id = ${two}`);
      await conn.run(`DELETE FROM sample WHERE entity_id = ${two}`);
      await record();
      await conn.run(`UPDATE sample SET sample_number = '2' WHERE entity_id = ${one}`);
      await unlinked("1", { locality: "'Monroe'" });
      await record();
      // The renumbered sample has its own history and none of the deleted one's.
      expect(await at("2")).toEqual([
        ["sample_number", "1", "2"],
        ["locality", "Corvallis", "Adair"],
      ]);
      // The newcomer on its old number has only its arrival.
      const newcomer = await at("1");
      expect(newcomer.length).toBeGreaterThan(0);
      expect(newcomer.every((e) => e[1] === "")).toBe(true);
      // And what is recorded next for the renumbered sample is its own.
      await conn.run(`UPDATE sample SET locality = 'Philomath' WHERE entity_id = ${one}`);
      await record();
      expect((await at("2"))[0]).toEqual(["locality", "Adair", "Philomath"]);
      expect((await at("1")).every((e) => e[1] === "")).toBe(true);
    });

    it("the same, where the deleted sample's entry was filed before entries carried ids", async () => {
      const one = await unlinked("1");
      await record();
      await appendFile(
        paths.log,
        `at,collector,sample_number,date_start,field,old_value,new_value,author,source,reason\n` +
          `2026-09-01T00:00:00Z,${ada},2,${today},locality,Corvallis,Alsea,,reconcile,\n`,
      );
      await conn.run(`UPDATE sample SET sample_number = '2' WHERE entity_id = ${one}`);
      await record();
      expect(await at("2")).toEqual([["sample_number", "1", "2"]]);
    });

    it("a file made before ids keeps its header, and takes twelve-cell entries after its ten-cell ones", async () => {
      const id = await unlinked("1");
      await record();
      const before =
        `at,collector,sample_number,date_start,field,old_value,new_value,author,source,reason\n` +
        `2026-09-01T00:00:00Z,${ada},1,${today},locality,Alsea,Corvallis,,reconcile,\n`;
      await writeFile(paths.log, before);
      await conn.run(`UPDATE sample SET locality = 'Adair' WHERE entity_id = ${id}`);
      await record();
      const text = await readFile(paths.log, "utf8");
      expect(text.startsWith(before)).toBe(true);
      expect(text.slice(before.length).trimEnd().split(",").slice(-2)).toEqual([
        (await readStoreOrigin(read())).identity,
        String(id),
      ]);
      expect(await at("1")).toEqual([
        ["locality", "Corvallis", "Adair"],
        ["locality", "Alsea", "Corvallis"],
      ]);
    });

    it("the page shows a sample left with no primary collector what was filed with its id", async () => {
      const made = await createMemoryDb();
      await made.conn.run("INSERT INTO person (display_name) VALUES ('Ada Collector')");
      await made.conn.run("INSERT INTO schema_migration (name) VALUES ('0001-a-store-that-was-built.sql')");
      const id = await insertCleanSample(made.conn);
      const pass = () => recordSampleChanges(duckdbReader(made.conn), paths, { source: "reconcile" });
      await pass();
      await made.conn.run(`UPDATE sample SET locality = 'Alsea' WHERE entity_id = ${id}`);
      await pass();
      const db = createKysely(made.instance);
      const shown = async () => (await sampleChangeHistory(db, paths.log, id)).map((e) => [e.field, e.new_value]);
      expect(await shown()).toEqual([["locality", "Alsea"]]);
      await made.conn.run(`DELETE FROM sample_collector WHERE sample_id = ${id}`);
      expect(await shown()).toEqual([["locality", "Alsea"]]);
      // And nothing for a sample that is not there.
      expect(await sampleChangeHistory(db, paths.log, id + 1000)).toEqual([]);
    });

    it("a baseline over a log that has entries says that ids begin again", async () => {
      const id = await unlinked("1");
      await record();
      await conn.run(`UPDATE sample SET locality = 'Adair' WHERE entity_id = ${id}`);
      await record();
      await writeFile(paths.state, "");
      expect((await record()).baselined).toBe(true);
      const { restarts } = await readSampleLog(paths.log);
      const { identity, highestId } = await readStoreOrigin(read());
      expect(restarts).toEqual([{ before: 1, store: identity, lastId: highestId }]);
      // The sample's id is not above the last one, so its history stands.
      expect(await at("1")).toEqual([["locality", "Corvallis", "Adair"]]);
    });

    it("a store put back to an earlier copy says so once, and the entries above its last id are left out", async () => {
      const id = await unlinked("1");
      await record();
      const { identity, highestId } = await readStoreOrigin(read());
      // The snapshot and the log as a later copy of this store left them: a
      // sample with a higher id had been entered and edited.
      const gone = highestId + 500;
      const text = await readFile(paths.state, "utf8");
      const [origin, ...rest] = text.split("\n");
      await writeFile(paths.state, [`${origin!.split(",").slice(0, 2).join(",")},${gone}`, ...rest].join("\n"));
      await appendFile(
        paths.log,
        `at,collector,sample_number,date_start,field,old_value,new_value,author,source,reason,store,sample_id\n` +
          `2026-11-10T00:00:00Z,${ada},5,${today},locality,Adair,Monroe,,reconcile,,${identity},${gone}\n`,
      );
      await conn.run(`UPDATE sample SET locality = 'Adair' WHERE entity_id = ${id}`);
      await record();
      expect((await readSampleLog(paths.log)).restarts).toEqual([{ before: 1, store: identity, lastId: highestId }]);
      const log = await readSampleLog(paths.log);
      const asked = { store: identity, id: String(gone), collector: ada, sample_number: "5", date_start: today };
      expect(sampleHistory(log, asked)).toEqual([]);
      // Without the line, the entry would be shown.
      expect(sampleHistory({ changes: log.changes, restarts: [] }, asked)).toHaveLength(1);
      // Said once: the pass wrote the file as this store's.
      await record();
      expect((await readSampleLog(paths.log)).restarts).toHaveLength(1);
    });
  });
});

/**
 * Samples that share a collector, number and start date are recorded by their
 * ids alone (beeline-vdd3, ADR 0007's addendum of 2026-12-02). Each has a row
 * of its own in the snapshot, found by id; neither is ever matched to a row by
 * reference, since the reference cannot say which of the two it is. These run
 * on a store with an identity, so the snapshot's ids are believed.
 */
describe("a sample that shares its reference is recorded by its id", () => {
  const ada = "name:Ada Collector";
  const day = currentSeasonDate(7, 14);
  const unlinked = (number: string, more: Record<string, string> = {}) =>
    insertCleanSample(conn, { sample_number: `'${number}'`, ...more }, null);
  const locality = (id: number, to: string) => conn.run(`UPDATE sample SET locality = '${to}' WHERE entity_id = ${id}`);
  const renumber = (id: number, to: string) => conn.run(`UPDATE sample SET sample_number = '${to}' WHERE entity_id = ${id}`);
  const remove = async (id: number) => {
    await conn.run(`DELETE FROM sample_collector WHERE sample_id = ${id}`);
    await conn.run(`DELETE FROM sample_method WHERE sample_id = ${id}`);
    await conn.run(`DELETE FROM sample WHERE entity_id = ${id}`);
  };
  const narrowed = (id: number, more: Partial<Parameters<typeof recordSampleChanges>[2]> = {}) =>
    record({ source: "app", author: "ada", where: `s.entity_id = ${id}`, ...more });
  const ids = async () => (await readSnapshot(paths.state))!.map((r) => r.id).sort();
  const sorted = (...of: number[]) => of.map(String).sort();
  const firstLine = async () => (await readFile(paths.state, "utf8")).split("\n")[0]!;
  const entriesOf = async (id: number) =>
    (await readSampleChanges(paths.log)).filter((e) => e.sample_id === String(id)).map((e) => [e.field, e.old_value, e.new_value]);
  const loggedIds = async () => [...new Set((await readSampleChanges(paths.log)).map((e) => e.sample_id))].sort();
  /** The numbers of the references the log says were shared, in file order. */
  const sharedNumbers = async () => ((await readSampleLog(paths.log)).shared ?? []).map((r) => r.sample_number);
  /** The page's history of one sample, standing on `number` with another. */
  const page = async (id: number, number: string, shared = true) =>
    sampleHistory(await readSampleLog(paths.log), { store: (await readStoreOrigin(read())).identity, id: String(id), collector: ada, sample_number: number, date_start: day }, shared).map(
      (e) => [e.field, e.old_value, e.new_value],
    );
  /**
   * The snapshot as the release before this one wrote it, which production's
   * is: no mark on the first line, and no row for a colliding sample (the ones
   * named; a colliding sample that had been recorded before it collided
   * keeps its row).
   */
  const asBeforeThisRelease = async (without: number[]) => {
    const drop = new Set(without.map(String));
    const lines = (await readFile(paths.state, "utf8")).split("\n");
    lines[0] = lines[0]!.split(",").slice(0, 3).join(",");
    await writeFile(paths.state, lines.filter((l, i) => i < 2 || !drop.has(l.split(",")[0]!)).join("\n"));
  };

  beforeEach(giveStoreAnIdentity);

  describe("the first pass after the release", () => {
    it("gives each colliding sample a row, records nothing for them, and then records them as they change", async () => {
      const pair = [await unlinked("1"), await unlinked("1")];
      const trio = [await unlinked("2"), await unlinked("2"), await unlinked("2")];
      const solo = await unlinked("3");
      await record();
      expect(await firstLine()).toMatch(/,colliding_by_id$/);
      // The snapshot as production's is: no mark, no row for any of the five.
      await asBeforeThisRelease([...pair, ...trio]);
      expect(await ids()).toEqual(sorted(solo));
      // The setup's baseline filed a line for each shared reference; take them out, as a log from before has none.
      expect(await sharedNumbers()).toEqual(["1", "2"]);
      const text = (await readFile(paths.log, "utf8")).split("\n").filter((l) => !l.includes(",shared_reference,"));
      await writeFile(paths.log, text.join("\n"));
      expect(await sharedNumbers()).toEqual([]);
      await locality(solo, "Alsea");
      const pass = await record();
      expect((await sharedNumbers()).sort()).toEqual(["1", "2"]);
      // The one change that is not a colliding sample's, and the five seeded.
      expect(pass).toMatchObject({ appended: 1, seeded: 5, colliding: 5, baselined: false, refused: null });
      expect(await loggedIds()).toEqual(sorted(solo));
      expect(await ids()).toEqual(sorted(...pair, ...trio, solo));
      expect(await firstLine()).toMatch(/,colliding_by_id$/);
      // Steady from then on, and the file is not rewritten.
      const before = await readFile(paths.state, "utf8");
      expect(await record()).toMatchObject({ appended: 0, seeded: 0 });
      expect(await readFile(paths.state, "utf8")).toBe(before);
      // A change to a colliding sample is one entry, with its id.
      await locality(pair[0]!, "Adair");
      expect((await record()).appended).toBe(1);
      expect(await entriesOf(pair[0]!)).toEqual([["locality", "Corvallis", "Adair"]]);
      // A sample that joins a reference after the release arrives, every field from nothing, and is not seeded.
      const newcomer = await unlinked("1", { locality: "'Monroe'" });
      const arrived = await record();
      expect(arrived).toMatchObject({ seeded: 0, colliding: 6 });
      const arrival = await entriesOf(newcomer);
      expect(arrival.length).toBeGreaterThan(0);
      expect(arrival.every((e) => e[1] === "")).toBe(true);
      expect(arrival.map((e) => e[0])).toContain("collector");
      expect(await ids()).toEqual(sorted(...pair, ...trio, solo, newcomer));
    });

    it("does the same where the snapshot's ids are not believed, and records no arrival for a colliding sample", async () => {
      const pair = [await unlinked("1"), await unlinked("1")];
      const solo = await unlinked("3");
      await record();
      await conn.run("UPDATE schema_migration SET applied_at = applied_at + INTERVAL 1 DAY");
      await locality(solo, "Alsea");
      const pass = await record();
      expect(pass).toMatchObject({ appended: 1, seeded: 2, refused: null });
      expect(await loggedIds()).toEqual(sorted(solo));
      // The file is now this store's, and says it holds the colliding rows.
      expect(await ids()).toEqual(sorted(...pair, solo));
      expect(await record()).toMatchObject({ appended: 0, seeded: 0 });
    });

    it("a colliding sample that already has a row by id is compared with it, and not seeded over", async () => {
      // The one colliding sample of production that had a row (796626): it was
      // recorded before it collided. Its row is its own, and what has changed
      // since is the pass's to say.
      const pair = [await unlinked("1"), await unlinked("1")];
      await unlinked("5");
      await record();
      await asBeforeThisRelease([pair[1]!]);
      await locality(pair[0]!, "Alsea");
      await locality(pair[1]!, "Adair");
      const pass = await record();
      expect(pass).toMatchObject({ appended: 1, seeded: 1 });
      expect(await entriesOf(pair[0]!)).toEqual([["locality", "Corvallis", "Alsea"]]);
      expect(await entriesOf(pair[1]!)).toEqual([]);
    });

    it("a refused pass seeds nothing, and a later edit and a full pass log nothing for the colliding samples", async () => {
      const pair = [await unlinked("1"), await unlinked("1")];
      const solo = await unlinked("3", { locality: "'Alsea'" });
      await record();
      await asBeforeThisRelease(pair);
      // Rows for samples this store does not hold, as another store's snapshot has them.
      const kept = (await readFile(paths.state, "utf8")).trimEnd();
      const own = kept.split("\n").find((l) => l.startsWith(`${solo},`))!;
      const strangers = [1, 2, 3, 4, 5].map((i) => own.replace(/^\d+,name:Ada Collector,3,/, `${9000 + i},name:Ada Collector,x${i},`));
      await writeFile(paths.state, `${kept}\n${strangers.join("\n")}\n`);
      const filedBefore = await sharedNumbers();
      await writeFile(paths.log, (await readFile(paths.log, "utf8")).split("\n").filter((l) => !l.includes(",shared_reference,")).join("\n"));
      const refused = await record();
      expect(refused.refused).not.toBeNull();
      expect(refused.seeded).toBe(0);
      // A refused pass files no line.
      expect(filedBefore).toEqual(["1"]);
      expect(await sharedNumbers()).toEqual([]);
      expect(await ids()).toEqual(sorted(solo, 9001, 9002, 9003, 9004, 9005));
      // The edit screen's pass, then the full pass once the file is the store's again.
      await locality(solo, "Adair");
      expect((await narrowed(solo)).appended).toBe(1);
      expect(await firstLine()).not.toMatch(/colliding_by_id/);
      const text = (await readFile(paths.state, "utf8")).split("\n").filter((l) => !/^90\d\d,/.test(l));
      await writeFile(paths.state, text.join("\n"));
      expect(await record()).toMatchObject({ appended: 0, seeded: 2 });
      expect(await loggedIds()).toEqual(sorted(solo));
    });

    it("a one-sample pass over no snapshot baselines the whole store, colliding samples included, and says so", async () => {
      const pair = [await unlinked("1"), await unlinked("1")];
      const solo = await unlinked("3");
      const made = await narrowed(solo);
      expect(made).toMatchObject({ baselined: true, appended: 0 });
      // The baseline says the pair's reference is shared, and the sample alone has no line.
      expect(await sharedNumbers()).toEqual(["1"]);
      expect(await ids()).toEqual(sorted(...pair, solo));
      expect(await firstLine()).toMatch(/,colliding_by_id$/);
      // So a colliding sample that changes after it is recorded, and not seeded.
      await locality(pair[1]!, "Alsea");
      expect(await record()).toMatchObject({ appended: 1, seeded: 0 });
      expect(await entriesOf(pair[1]!)).toEqual([["locality", "Corvallis", "Alsea"]]);
    });

    it("a pass that does not believe the ids, twice in a row, enters nothing and keeps one row for each sample", async () => {
      // The restart of beeline-dfl6: ids are blanked, every sample is matched as before ids.
      const pair = [await unlinked("1"), await unlinked("1")];
      const solo = await unlinked("3");
      await record();
      for (let i = 0; i < 2; i++) {
        await conn.run("UPDATE schema_migration SET applied_at = applied_at + INTERVAL 1 DAY");
        expect(await record()).toMatchObject({ appended: 0, seeded: 2, refused: null });
        expect(await ids()).toEqual(sorted(...pair, solo));
      }
      // And a store with no identity at all never believes them.
      await conn.run("DELETE FROM schema_migration");
      for (let i = 0; i < 2; i++) {
        expect(await record()).toMatchObject({ appended: 0, refused: null });
        expect(await ids()).toEqual(sorted(...pair, solo));
      }
      expect(await readSampleChanges(paths.log)).toEqual([]);
    });
  });

  describe("the mark on the snapshot's first line", () => {
    it("is read from three cells or four, and a fourth cell this code does not know re-baselines", async () => {
      const header = "sample_id,collector,sample_number,date_start";
      const full = (await (async () => {
        await unlinked("1");
        await record();
        return (await readFile(paths.state, "utf8")).split("\n").slice(1).join("\n");
      })());
      await writeFile(paths.state, `store,123,45\n${full}`);
      expect((await readSnapshotFile(paths.state))?.origin).toEqual({ identity: "123", highestId: 45, collidingById: false });
      await writeFile(paths.state, `store,123,45,colliding_by_id\n${full}`);
      expect((await readSnapshotFile(paths.state))?.origin).toEqual({ identity: "123", highestId: 45, collidingById: true });
      await writeFile(paths.state, `store,123,45,something_else\n${full}`);
      expect(await readSnapshotFile(paths.state)).toBeNull();
      // A pass over it is a baseline, with nothing entered.
      expect(await record()).toMatchObject({ baselined: true, appended: 0 });
      expect(await firstLine()).toMatch(/,colliding_by_id$/);
      void header;
    });

    it("is kept as it was found by a one-sample pass: present stays present, and absent stays absent", async () => {
      const pair = [await unlinked("1"), await unlinked("1")];
      const solo = await unlinked("3");
      await record();
      await locality(solo, "Alsea");
      expect((await narrowed(solo)).appended).toBe(1);
      expect(await firstLine()).toMatch(/,colliding_by_id$/);
      await asBeforeThisRelease(pair);
      await locality(solo, "Adair");
      expect((await narrowed(solo)).appended).toBe(1);
      expect(await firstLine()).not.toMatch(/colliding_by_id/);
      // No row was added for a colliding sample the pass was not about.
      expect(await ids()).toEqual(sorted(solo));
    });
  });

  describe("a pass narrowed to one colliding sample", () => {
    it("records its author's edit where it has a row by its id", async () => {
      const pair = [await unlinked("1"), await unlinked("1")];
      await record();
      await locality(pair[0]!, "Alsea");
      const pass = await narrowed(pair[0]!);
      expect(pass).toMatchObject({ appended: 1 });
      const [entry] = await readSampleChanges(paths.log);
      expect(entry).toMatchObject({ sample_id: String(pair[0]), field: "locality", author: "ada", new_value: "Alsea" });
    });

    it("records nothing where it has no row, unless the caller has just made it; the full pass then seeds the rest", async () => {
      const pair = [await unlinked("1"), await unlinked("1")];
      await unlinked("3");
      await record();
      await asBeforeThisRelease(pair);
      await locality(pair[0]!, "Alsea");
      expect(await narrowed(pair[0]!)).toMatchObject({ appended: 0 });
      expect(await ids()).not.toContain(String(pair[0]));
      const made = await narrowed(pair[0]!, { created: true });
      expect(made.appended).toBeGreaterThan(0);
      const entries = await readSampleChanges(paths.log);
      expect(entries.every((e) => e.old_value === "" && e.author === "ada" && e.sample_id === String(pair[0]))).toBe(true);
      expect(await ids()).toContain(String(pair[0]));
      expect(await firstLine()).not.toMatch(/colliding_by_id/);
      // The full pass finds that row by id, and seeds only the sample with none.
      expect(await record()).toMatchObject({ appended: 0, seeded: 1 });
    });

    it("a narrowed pass that blanks every id leaves no mark, so the next full pass seeds the pair and appends nothing", async () => {
      const pair = [await unlinked("1"), await unlinked("1")];
      const solo = await unlinked("3");
      await record();
      expect(await firstLine()).toMatch(/colliding_by_id/);
      // The snapshot claims the new sample's id under another reference, as a store put back to an earlier copy would.
      const lines = (await readFile(paths.state, "utf8")).split("\n");
      await writeFile(paths.state, lines.map((l) => (l.startsWith(`${solo},`) ? l.replace(",3,", ",99,") : l)).join("\n"));
      await narrowed(solo, { created: true });
      expect((await ids()).every((id) => id === "")).toBe(true);
      expect(await firstLine()).not.toMatch(/colliding_by_id/);
      expect(await record()).toMatchObject({ appended: 0, seeded: 2 });
      expect(await ids()).toEqual(sorted(...pair, solo));
      expect(await firstLine()).toMatch(/colliding_by_id/);
    });

    it("a snapshot that holds no ids at all is seeded, whatever its first line says", async () => {
      const pair = [await unlinked("1"), await unlinked("1")];
      await record();
      const lines = (await readFile(paths.state, "utf8")).split("\n");
      await writeFile(paths.state, lines.map((l, i) => (i < 2 || l === "" ? l : l.replace(/^\d+,/, ","))).join("\n"));
      expect(await record()).toMatchObject({ appended: 0, seeded: pair.length });
    });

    it("a sample just made, whose row a full pass that was waiting its turn had written, keeps the file's ids", async () => {
      // The twin of the test for a sample that stands alone: no restart line, and no id blanked.
      const first = await unlinked("1");
      await record();
      const made = await unlinked("1");
      expect((await record()).appended).toBeGreaterThan(0);
      expect((await narrowed(made, { created: true })).appended).toBe(0);
      expect((await readSampleLog(paths.log)).restarts).toEqual([]);
      expect(await ids()).toEqual(sorted(first, made));
    });
  });

  describe("groups of samples", () => {
    it("a snapshot dense with colliding rows is not refused", async () => {
      for (const n of ["1", "2", "3", "4", "5"]) {
        await unlinked(n);
        await unlinked(n);
      }
      await unlinked("6");
      await record();
      expect(await record()).toMatchObject({ refused: null, appended: 0, colliding: 10 });
    });

    it("three on a reference, then one and another leave: each keeps its own entries, and no row is duplicated", async () => {
      const [a, b, c] = [await unlinked("1"), await unlinked("1"), await unlinked("1")] as [number, number, number];
      await record();
      await locality(a, "Alsea");
      await locality(b, "Adair");
      await locality(c, "Monroe");
      expect(await record()).toMatchObject({ appended: 3, colliding: 3 });
      await renumber(c, "9");
      expect(await record()).toMatchObject({ appended: 1, colliding: 2 });
      await renumber(b, "8");
      expect(await record()).toMatchObject({ appended: 1, colliding: 0 });
      expect(await entriesOf(a)).toEqual([["locality", "Corvallis", "Alsea"]]);
      expect(await entriesOf(b)).toEqual([["locality", "Corvallis", "Adair"], ["sample_number", "1", "8"]]);
      expect(await entriesOf(c)).toEqual([["locality", "Corvallis", "Monroe"], ["sample_number", "1", "9"]]);
      expect(await ids()).toEqual(sorted(a, b, c));
      expect((await record()).appended).toBe(0);
    });

    it("a sample that joins another's reference arrives, and the other is not shown its entries, nor it the other's", async () => {
      const incumbent = await unlinked("1");
      await record();
      await locality(incumbent, "Alsea");
      await record();
      const newcomer = await unlinked("1", { locality: "'Monroe'" });
      expect(await record()).toMatchObject({ colliding: 2, seeded: 0 });
      expect(await ids()).toEqual(sorted(incumbent, newcomer));
      const arrival = await entriesOf(newcomer);
      expect(arrival.length).toBeGreaterThan(0);
      expect(arrival.every((e) => e[1] === "")).toBe(true);
      expect(await page(incumbent, "1")).toEqual([["locality", "Corvallis", "Alsea"]]);
      expect((await page(newcomer, "1")).length).toBe(arrival.length);
      expect((await page(newcomer, "1")).some((e) => e[2] === "Alsea")).toBe(false);
    });

    it("two samples that swap numbers while one stands on a number with a third are each recorded by their own id", async () => {
      const a = await unlinked("1");
      const b = await unlinked("2");
      const c = await unlinked("2");
      await record();
      await renumber(a, "x");
      await renumber(b, "1");
      await renumber(a, "2");
      expect(await record()).toMatchObject({ appended: 2, colliding: 2 });
      expect(await entriesOf(a)).toEqual([["sample_number", "1", "2"]]);
      expect(await entriesOf(b)).toEqual([["sample_number", "2", "1"]]);
      expect(await entriesOf(c)).toEqual([]);
      expect((await record()).appended).toBe(0);
    });

    it("one of a pair deleted: the survivor does not arrive, and its next change is one entry", async () => {
      const [a, b] = [await unlinked("1"), await unlinked("1")] as [number, number];
      await record();
      await remove(b);
      expect(await record()).toMatchObject({ appended: 0, colliding: 0 });
      expect(await ids()).toEqual(sorted(a));
      await locality(a, "Alsea");
      expect((await record()).appended).toBe(1);
    });

    it("two people merged so that their samples collide: the moved sample's collector change is its own", async () => {
      await conn.run("INSERT INTO person (display_name) VALUES ('Bo Collector')");
      const bo = "(SELECT entity_id FROM person WHERE display_name = 'Bo Collector')";
      const hers = await unlinked("1");
      const his = await unlinked("1", { collector_id: bo });
      await record();
      await conn.run(`UPDATE sample_collector SET person_id = (SELECT min(entity_id) FROM person) WHERE sample_id = ${his}`);
      expect(await record()).toMatchObject({ appended: 1, colliding: 2 });
      expect(await entriesOf(his)).toEqual([["collector", "name:Bo Collector", ada]]);
      expect(await entriesOf(hers)).toEqual([]);
    });

    it("a collector renamed while two of her samples collide: both are recorded, and neither arrives", async () => {
      const pair = [await unlinked("1"), await unlinked("1")] as [number, number];
      await record();
      await conn.run("UPDATE person SET display_name = 'Ada Lovelace' WHERE display_name = 'Ada Collector'");
      expect(await record()).toMatchObject({ appended: 2, colliding: 2 });
      for (const id of pair) expect(await entriesOf(id)).toEqual([["collector", ada, "name:Ada Lovelace"]]);
      expect(await ids()).toEqual(sorted(...pair));
    });

    it("a sample that gains a collector reference that a sample already stands on arrives, and the other is not touched", async () => {
      const stands = await unlinked("1");
      const bare = await unlinked("1");
      await conn.run(`DELETE FROM sample_collector WHERE sample_id = ${bare}`);
      await record();
      expect(await ids()).toEqual(sorted(stands));
      await conn.run(`INSERT INTO sample_collector (sample_id, person_id, position) VALUES (${bare}, (SELECT min(entity_id) FROM person), 1)`);
      expect(await record()).toMatchObject({ colliding: 2, seeded: 0 });
      const arrival = await entriesOf(bare);
      expect(arrival.every((e) => e[1] === "")).toBe(true);
      expect(arrival).toContainEqual(["collector", "", "name:Ada Collector"]);
      expect(await entriesOf(stands)).toEqual([]);
    });

    it("a sample that leaves one collision and joins another in one pass is recorded as moved, and nothing else is", async () => {
      const [a, b] = [await unlinked("1"), await unlinked("1")] as [number, number];
      const [c, d] = [await unlinked("2"), await unlinked("2")] as [number, number];
      await record();
      await renumber(a, "2");
      expect(await record()).toMatchObject({ appended: 1, colliding: 3 });
      expect(await entriesOf(a)).toEqual([["sample_number", "1", "2"]]);
      expect(await loggedIds()).toEqual(sorted(a));
      expect(await ids()).toEqual(sorted(a, b, c, d));
    });
  });

  describe("older entries and a reference that was shared", () => {
    const oldEntry = (day_: string) =>
      appendFile(
        paths.log,
        `at,collector,sample_number,date_start,field,old_value,new_value,author,source,reason\n` +
          `2026-09-01T00:00:00Z,${ada},1,${day_},locality,Alsea,Corvallis,,reconcile,\n`,
      );

    const sharedLines = async () => (await readSampleLog(paths.log)).shared ?? [];

    it("a reference the log says was shared is not claimed by the first entry of one of its samples", async () => {
      await oldEntry(day);
      const [a, b] = [await unlinked("1"), await unlinked("1")] as [number, number];
      await record();
      await asBeforeThisRelease([a, b]);
      await record(); // seeded together
      await renumber(b, "2");
      await record();
      // The entry carries the bare reference; the log's line says the reference was shared.
      expect((await readSampleChanges(paths.log)).find((e) => e.sample_id === String(b))?.collector).toBe(ada);
      expect((await sharedLines()).map((r) => [r.collector, r.sample_number])).toEqual([[ada, "1"]]);
      expect(await page(b, "2", false)).toEqual([["sample_number", "1", "2"]]);
      expect(await page(a, "1", false)).toEqual([]);
    });

    it("a sample alone on a reference with older entries moves onto another's: no line for the one it left, and it is shown them when it comes back", async () => {
      await oldEntry(day);
      const a = await unlinked("1");
      const b = await unlinked("2");
      await record();
      await renumber(a, "2"); // onto B's reference
      await record();
      // Only the reference that two samples stand on is said to be shared.
      expect((await sharedLines()).map((r) => r.sample_number)).toEqual(["2"]);
      const own = [["sample_number", "1", "2"]];
      expect(await page(a, "2", true)).toEqual(own);
      await renumber(a, "1");
      await record();
      expect(await page(a, "1", false)).toEqual([["sample_number", "2", "1"], ...own, ["locality", "Alsea", "Corvallis"]]);
      // And with B gone instead.
      await renumber(a, "2");
      await record();
      await remove(b);
      await record();
      expect((await sharedLines()).map((r) => r.sample_number)).toEqual(["2"]);
      // A's first entry was filed under the reference it left, which was never shared, so its older entries stay its own.
      expect(await page(a, "2", false)).toContainEqual(["locality", "Alsea", "Corvallis"]);
    });

    it("a reference is said to be shared once, and the line is neither a change nor a restart, and the page shows only the change", async () => {
      const pair = [await unlinked("1"), await unlinked("1")] as [number, number];
      await record();
      await locality(pair[0], "Alsea");
      await record();
      await record();
      expect(await sharedLines()).toHaveLength(1);
      expect((await readSampleChanges(paths.log)).some((e) => (e.field as string) === "shared_reference")).toBe(false);
      expect((await readSampleLog(paths.log)).restarts).toEqual([]);
      expect(await page(pair[0], "1")).toEqual([["locality", "Corvallis", "Alsea"]]);
      expect(await page(pair[1], "1")).toEqual([]);
    });

    it("a narrowed pass that renumbers a sample alone on a reference onto another's files one line, for the new reference only", async () => {
      await oldEntry(day);
      const a = await unlinked("1");
      await unlinked("2");
      await record();
      await renumber(a, "2");
      expect((await narrowed(a)).appended).toBe(1);
      expect(await sharedNumbers()).toEqual(["2"]);
      await renumber(a, "1");
      expect((await narrowed(a)).appended).toBe(1);
      expect(await sharedNumbers()).toEqual(["2"]);
      expect(await page(a, "1", false)).toEqual([["sample_number", "2", "1"], ["sample_number", "1", "2"], ["locality", "Alsea", "Corvallis"]]);
    });

    it("a first entry filed on a reference that was not shared still joins the older entries", async () => {
      await oldEntry(day);
      const only = await unlinked("1");
      await record();
      await renumber(only, "2");
      await record();
      expect(await page(only, "2", false)).toEqual([["sample_number", "1", "2"], ["locality", "Alsea", "Corvallis"]]);
    });
  });

  describe("a snapshot with no ids", () => {
    it("two linked samples that move from 1 and 2 onto 4 are not refused as another store's", async () => {
      const a = await unlinked("1", { inat_observation_id: "71" });
      const b = await unlinked("2", { inat_observation_id: "72" });
      await unlinked("9");
      await record();
      // The file as the release before ids wrote it: no first line, no id column.
      const withoutIds = (await readFile(paths.state, "utf8")).split("\n").slice(1).map((l) => l.slice(l.indexOf(",") + 1)).join("\n");
      await writeFile(paths.state, withoutIds);
      await renumber(a, "4");
      await renumber(b, "4");
      const pass = await record();
      expect(pass.refused).toBeNull();
      expect(pass.colliding).toBe(2);
    });

    it("a narrowed creation of a colliding sample files its arrival and adds no second row with no id", async () => {
      const first = await unlinked("1");
      await unlinked("5");
      await unlinked("6");
      await record();
      const withoutIds = (await readFile(paths.state, "utf8")).split("\n").slice(1).map((l) => l.slice(l.indexOf(",") + 1)).join("\n");
      await writeFile(paths.state, withoutIds);
      const made = await unlinked("1", { locality: "'Alsea'" });
      const rowsBefore = (await readSnapshot(paths.state))!.length;
      const pass = await narrowed(made, { created: true });
      expect(pass.appended).toBeGreaterThan(0);
      expect((await readSnapshot(paths.state))!.length).toBe(rowsBefore);
      expect((await record()).refused).toBeNull();
      expect(await ids()).toEqual(sorted(first, made, first + 1, first + 2).sort());
    });
  });

  describe("what a page and the export show", () => {
    it("the record page of each of a pair shows only that sample's entries", async () => {
      const made = await createMemoryDb();
      await made.conn.run("INSERT INTO person (display_name) VALUES ('Ada Collector')");
      await made.conn.run("INSERT INTO schema_migration (name) VALUES ('0001-a-store-that-was-built.sql')");
      const a = await insertCleanSample(made.conn, { sample_number: "'1'" }, null);
      const b = await insertCleanSample(made.conn, { sample_number: "'1'" }, null);
      const pass = () => recordSampleChanges(duckdbReader(made.conn), paths, { source: "reconcile" });
      await pass();
      await made.conn.run(`UPDATE sample SET locality = 'Alsea' WHERE entity_id = ${a}`);
      await made.conn.run(`UPDATE sample SET locality = 'Adair' WHERE entity_id = ${b}`);
      await pass();
      const db = createKysely(made.instance);
      const shown = async (id: number) => (await sampleChangeHistory(db, paths.log, id)).map((e) => [e.field, e.new_value]);
      expect(await shown(a)).toEqual([["locality", "Alsea"]]);
      expect(await shown(b)).toEqual([["locality", "Adair"]]);
    });

    it("the page's count of samples on a reference agrees with the recorder's, for colliding and ordinary samples and two people of one name", async () => {
      const made = await createMemoryDb();
      await made.conn.run("INSERT INTO person (display_name) VALUES ('Ada Collector'), ('Bo Twin'), ('Bo Twin')");
      await made.conn.run("INSERT INTO inat_account (person_id, inat_user_id, login) SELECT min(entity_id), 55, 'bo55' FROM person WHERE display_name = 'Bo Twin'");
      const first = "(SELECT min(entity_id) FROM person WHERE display_name = 'Ada Collector')";
      const twin = "(SELECT min(entity_id) FROM person WHERE display_name = 'Bo Twin')";
      const other = "(SELECT max(entity_id) FROM person WHERE display_name = 'Bo Twin')";
      const sampleIds = [
        await insertCleanSample(made.conn, { sample_number: "'1'", collector_id: first }, null),
        await insertCleanSample(made.conn, { sample_number: "'1'", collector_id: first }, null),
        await insertCleanSample(made.conn, { sample_number: "'2'", collector_id: first }, null),
        await insertCleanSample(made.conn, { sample_number: "'1'", collector_id: twin }, null),
        await insertCleanSample(made.conn, { sample_number: "'1'", collector_id: other }, null),
        // A number the other twin has none under.
        await insertCleanSample(made.conn, { sample_number: "'9'", collector_id: twin }, null),
      ];
      const stateCollector = new Map(
        (await duckdbReader(made.conn)(SAMPLE_STATE_SQL)).map((r) => [String(r.sample_id), r.collector as string | null]),
      );
      const db = createKysely(made.instance);
      const counts: number[] = [];
      for (const id of sampleIds) {
        const found = await sampleReference(db, id);
        expect(found).toBeDefined();
        // The page's reference is the state query's reference for the same sample.
        expect(found!.collector, String(id)).toBe(stateCollector.get(String(id)) ?? null);
        if (found!.collector === null) {
          expect(Number(found!.n)).toBe(1);
          counts.push(1);
          continue;
        }
        const [row] = await duckdbReader(made.conn)(tripleCountSql({ collector: found!.collector, sample_number: found!.sample_number, date_start: String(found!.date_start) }));
        expect(Number(found!.n), String(id)).toBe(Number(row!.n));
        counts.push(Number(found!.n));
      }
      // The pair of Ada's, her single, and the twin with an account against the twin with none.
      expect(counts).toEqual([2, 2, 1, 1, 1, 1]);
      const [withAccount, without] = [sampleIds[3]!, sampleIds[4]!];
      expect(await sampleReference(db, withAccount)).toMatchObject({ collector: "inat:55", n: 1n });
      expect(await sampleReference(db, sampleIds[5]!)).toMatchObject({ collector: "inat:55", n: 1n });
      expect(await sampleReference(db, without)).toMatchObject({ collector: null, n: 1n });
      // A sample with no primary collector has no reference: it stands alone, with a null collector.
      await made.conn.run("INSERT INTO sample (entity_id, sample_number, date_start, date_end, kind) SELECT 999999, '1', date_start, date_end, kind FROM sample LIMIT 1");
      expect(await sampleReference(db, 999999)).toBeUndefined();
      expect(await sampleReference(db, -1)).toBeUndefined();
    });

    it("the occurrences file's history holds a colliding sample's change", async () => {
      const pair = [await unlinked("1"), await unlinked("1")] as [number, number];
      await record();
      await locality(pair[0], "Alsea");
      await record();
      const loaded = await loadSampleHistory(conn, await readSampleHistoryParts(duckdbReader(conn), paths.log));
      expect(loaded.entries).toBe(1);
      const history = await rows(conn, `SELECT sample_id, field FROM temp.${SAMPLE_HISTORY_TABLE}`);
      expect(history).toEqual([[pair[0], "locality"]]);
    });

    it("a colliding sample whose older entries sit under its reference is shown none of them, even after the other has gone", async () => {
      await appendFile(
        paths.log,
        `at,collector,sample_number,date_start,field,old_value,new_value,author,source,reason\n` +
          `2026-09-01T00:00:00Z,${ada},1,${day},locality,Alsea,Corvallis,,reconcile,\n`,
      );
      const [a, b] = [await unlinked("1"), await unlinked("1")] as [number, number];
      await record();
      await locality(a, "Adair");
      await record();
      // Its own entry, and none of what was filed by reference before ids.
      expect(await page(a, "1")).toEqual([["locality", "Corvallis", "Adair"]]);
      // The other is gone, but the entry says the reference was shared when it was filed: the older entries are not
      // shown to it either, since nothing says whose they were.
      await remove(b);
      await record();
      expect(await page(a, "1", false)).toEqual([["locality", "Corvallis", "Adair"]]);
    });

    it("of a pair seeded together with no entries, the survivor of a deletion is not shown the older entries under the reference", async () => {
      // The line the seed filed says the reference was shared, whose older entries they were not being known.
      await appendFile(
        paths.log,
        `at,collector,sample_number,date_start,field,old_value,new_value,author,source,reason\n` +
          `2026-09-01T00:00:00Z,${ada},1,${day},locality,Alsea,Corvallis,,reconcile,\n`,
      );
      const [a, b] = [await unlinked("1"), await unlinked("1")] as [number, number];
      await record();
      expect(await page(a, "1")).toEqual([]);
      await remove(b);
      await record();
      expect(await page(a, "1", false)).toEqual([]);
    });
  });
});
