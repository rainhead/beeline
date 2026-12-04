import type { DuckDBConnection } from "@duckdb/node-api";
import { beforeEach, describe, expect, it } from "vitest";
import {
  changeAdditionalSpecimens,
  requestAdditionalSpecimens,
  withdrawAdditionalSpecimens,
} from "../src/additional-specimens.js";
import { approveRun, cancelRun, markPrinted, prepareRun, requestReprint } from "../src/print-run.js";
import { createMemoryDb, insertCleanSample, rows, SETTLED_SEASON } from "./helpers.js";

// Additional specimens (beeline-3vs.10): someone asks for labels for more
// specimens of a trap sample whose declared specimens are all numbered, and
// the next print run prints labels through place count_seen + quantity. The
// clock is print-run.test.ts's: fixed in 2026 so field numbers start at
// 26000001, while the samples are dated in the open season.
const T1 = new Date("2026-09-21T16:00:00Z");
const T2 = new Date("2026-09-21T17:00:00Z");
const T3 = new Date("2026-09-22T16:00:00Z");
const T4 = new Date("2026-09-23T16:00:00Z");
const T5 = new Date("2026-09-24T16:00:00Z");
const T6 = new Date("2026-09-25T16:00:00Z");

let conn: DuckDBConnection;
let ash: number;
let trap: number;

const one = async <T>(sql: string): Promise<T> => ((await rows(conn, sql)) as [[T]])[0][0];
const numberOf = (n: unknown) => Number(n);
const by = (now: Date) => ({ personId: ash, now });

async function printAll(now: Date, later: Date): Promise<number> {
  const run = await prepareRun(conn, { atlasId: null, personId: ash, now });
  await approveRun(conn, run!.printRunId, { personId: ash, now });
  await markPrinted(conn, run!.printRunId, { personId: ash, now: later });
  return run!.printRunId;
}

/** Places and whether a request made them, for a sample's individuated specimens. */
const places = async (sampleId: number) =>
  (await rows(
    conn,
    `SELECT i.specimen_number, r.request_id IS NOT NULL
     FROM individuated_specimen i LEFT JOIN specimen_from_request r ON r.specimen_id = i.specimen_id
     WHERE i.sample_id = ${sampleId} ORDER BY 1`,
  )) as [number, boolean][];
const stateOf = async (requestId: number) =>
  one<string>(`SELECT state FROM additional_specimen_request_state WHERE request_id = ${requestId}`);
const pending = async (sampleId: number) =>
  (await rows(conn, `SELECT pending_count, additional_count FROM pending_print_sample WHERE sample_id = ${sampleId}`)) as [number, number][];
const total = async (sampleId: number) =>
  numberOf(await one(`SELECT specimen_total FROM sample_specimen_total WHERE sample_id = ${sampleId}`));

/** Ash's trap sample of two, printed in a first run. */
beforeEach(async () => {
  ({ conn } = await createMemoryDb());
  const [[id]] = (await rows(
    conn,
    `INSERT INTO person (display_name, given_name, family_name) VALUES ('Ada Ash', 'Ada', 'Ash') RETURNING entity_id`,
  )) as [[number]];
  ash = id;
  trap = await insertCleanSample(conn, { collector_id: String(ash), kind: "'trap'", specimen_count: "2" });
  await printAll(T1, T1);
});

const ask = (quantity: number, seen: number, now = T2, sampleId = trap) =>
  requestAdditionalSpecimens(conn, { sampleId, quantity, seen, note: null, ...by(now) });

describe("asking for additional specimens", () => {
  it("prints labels after the declared count, records which specimens the request made, and leaves the count alone", async () => {
    const asked = await ask(3, 2);
    expect(asked).toMatchObject({ ok: true, through: 5 });
    const requestId = (asked as { requestId: number }).requestId;
    expect(await stateOf(requestId)).toBe("open");
    expect(await pending(trap)).toEqual([[3, 3]]);

    const run = await prepareRun(conn, { atlasId: null, personId: ash, now: T3 });
    expect(run).toMatchObject({ labels: 3, additional: 3, reprints: 0, samples: 1 });
    expect(await places(trap)).toEqual([
      [1, false],
      [2, false],
      [3, true],
      [4, true],
      [5, true],
    ]);
    expect(await rows(conn, `SELECT number_text FROM printed_label WHERE print_run_id = ${run!.printRunId} ORDER BY cell`)).toEqual([
      ["26000003"],
      ["26000004"],
      ["26000005"],
    ]);
    expect(await stateOf(requestId)).toBe("printing");
    expect(await pending(trap)).toEqual([]);
    // The declared count is what the collector or staff said; the request never changes it.
    expect(numberOf(await one(`SELECT specimen_count FROM sample WHERE entity_id = ${trap}`))).toBe(2);
    expect(await total(trap)).toBe(5);
    // Specimens a request made are not over the declared count.
    expect(await rows(conn, `SELECT * FROM qc_rule_count_below_printed WHERE sample_id = ${trap}`)).toEqual([]);
    await approveRun(conn, run!.printRunId, by(T3));
    await markPrinted(conn, run!.printRunId, by(T4));
    expect(await stateOf(requestId)).toBe("printed");
  });

  it("counts the labels as waiting until they are on paper", async () => {
    await ask(2, 2);
    expect(await rows(conn, `SELECT waiting FROM sample_labels_waiting WHERE sample_id = ${trap}`)).toEqual([[2]]);
    const run = await prepareRun(conn, { atlasId: null, personId: ash, now: T3 });
    expect(await rows(conn, `SELECT waiting FROM sample_labels_waiting WHERE sample_id = ${trap}`)).toEqual([[2]]);
    await approveRun(conn, run!.printRunId, by(T3));
    await markPrinted(conn, run!.printRunId, by(T4));
    expect(await rows(conn, `SELECT waiting FROM sample_labels_waiting WHERE sample_id = ${trap}`)).toEqual([]);
  });

  it("is refused for a sample with no specimens declared", async () => {
    const empty = await insertCleanSample(conn, { collector_id: String(ash), kind: "'trap'", specimen_count: "0", sample_number: "'9'" });
    expect(await ask(2, 0, T2, empty)).toEqual({ ok: false, refusal: "no_count" });
  });

  it("is refused while declared specimens are still to be numbered", async () => {
    const fresh = await insertCleanSample(conn, { collector_id: String(ash), kind: "'trap'", specimen_count: "3", sample_number: "'8'" });
    expect(await ask(2, 3, T2, fresh)).toEqual({ ok: false, refusal: "unnumbered" });
    // Raising the count past what was printed leaves places unnumbered too.
    await conn.run(`UPDATE sample SET specimen_count = 4 WHERE entity_id = ${trap}`);
    expect(await ask(2, 4)).toEqual({ ok: false, refusal: "unnumbered" });
  });

  it("is refused, until the count is corrected, for a sample numbered past its count by something other than a request", async () => {
    // An old record: printed at 2, its count since lowered to 1.
    await conn.run(`UPDATE sample SET specimen_count = 1 WHERE entity_id = ${trap}`);
    expect(await total(trap)).toBe(1);
    expect(await ask(1, 1)).toEqual({ ok: false, refusal: "past_count" });
    await conn.run(`UPDATE sample SET specimen_count = 2 WHERE entity_id = ${trap}`);
    expect((await ask(1, 2)).ok).toBe(true);
  });

  it("is refused for a net sample", async () => {
    const net = await insertCleanSample(conn, { collector_id: String(ash), sample_number: "'7'", specimen_count: "1" });
    await printAll(T2, T2);
    expect(await ask(1, 1, T3, net)).toEqual({ ok: false, refusal: "not_trap" });
  });

  it("is taken for a sample with an iNaturalist observation, whose count_mismatch still compares the declared count", async () => {
    await conn.run(`INSERT INTO observation_field (inat_id, specimen_count_raw) VALUES (4242, '2')`);
    await conn.run(`UPDATE sample SET inat_observation_id = 4242 WHERE entity_id = ${trap}`);
    expect((await ask(2, 2)).ok).toBe(true);
    await printAll(T3, T3);
    expect(await total(trap)).toBe(4);
    expect(await rows(conn, `SELECT * FROM qc_rule_count_mismatch WHERE sample_id = ${trap}`)).toEqual([]);
  });

  it("is refused while another request for the sample is open, which also stops a second press", async () => {
    expect((await ask(3, 2)).ok).toBe(true);
    expect(await ask(3, 2, T3)).toEqual({ ok: false, refusal: "already_asked" });
    expect(await rows(conn, `SELECT count(*) FROM additional_specimen_request`)).toEqual([[1n]]);
  });

  it("is refused when the count the form showed is not the store's", async () => {
    expect(await ask(3, 3)).toEqual({ ok: false, refusal: "count_changed", now: 2 });
  });

  it("refuses a quantity that is not a whole number of 1 or more, or that passes place 999999", async () => {
    expect(await ask(0, 2)).toEqual({ ok: false, refusal: "quantity" });
    expect(await ask(1.5, 2)).toEqual({ ok: false, refusal: "quantity" });
    expect(await ask(999998, 2)).toEqual({ ok: false, refusal: "quantity" });
    expect((await ask(999997, 2)).ok).toBe(true);
  });
});

describe("a declared count that rises before the labels print", () => {
  it("takes the request in whole when it reaches the request's place", async () => {
    const asked = (await ask(3, 2)) as { requestId: number };
    await conn.run(`UPDATE sample SET specimen_count = 6 WHERE entity_id = ${trap}`);
    expect(await stateOf(asked.requestId)).toBe("covered");
    expect(await pending(trap)).toEqual([[4, 0]]);
    const run = await prepareRun(conn, { atlasId: null, personId: ash, now: T3 });
    expect(run).toMatchObject({ labels: 4, additional: 0 });
    expect((await places(trap)).map(([n, req]) => [n, req])).toEqual([
      [1, false],
      [2, false],
      [3, false],
      [4, false],
      [5, false],
      [6, false],
    ]);
    expect(await stateOf(asked.requestId)).toBe("covered");
  });

  it("takes part of it when it rises part of the way", async () => {
    const asked = (await ask(3, 2)) as { requestId: number };
    await conn.run(`UPDATE sample SET specimen_count = 4 WHERE entity_id = ${trap}`);
    expect(await pending(trap)).toEqual([[3, 1]]);
    await prepareRun(conn, { atlasId: null, personId: ash, now: T3 });
    expect(await places(trap)).toEqual([
      [1, false],
      [2, false],
      [3, false],
      [4, false],
      [5, true],
    ]);
    expect(await stateOf(asked.requestId)).toBe("printing");
  });
});

describe("cancelling the run that took a request", () => {
  it("puts the request back with nothing written, and the next run takes the same specimen rows again", async () => {
    const asked = (await ask(2, 2)) as { requestId: number };
    const first = await prepareRun(conn, { atlasId: null, personId: ash, now: T3 });
    const made = await rows(conn, `SELECT entity_id FROM specimen WHERE sample_id = ${trap} AND specimen_number > 2 ORDER BY specimen_number`);
    // A request whose labels a live run holds cannot be withdrawn: cancel the run first.
    expect(await withdrawAdditionalSpecimens(conn, { requestId: asked.requestId, ...by(T3) })).toEqual({ ok: false, refusal: "in_run" });
    await cancelRun(conn, first!.printRunId, by(T4));
    expect(await stateOf(asked.requestId)).toBe("open");
    expect(await pending(trap)).toEqual([[2, 2]]);
    expect(await total(trap)).toBe(2);
    const second = await prepareRun(conn, { atlasId: null, personId: ash, now: T5 });
    expect(second).toMatchObject({ labels: 2, additional: 2 });
    // The orphans above the count are adopted, not inserted beside.
    expect(await rows(conn, `SELECT entity_id FROM specimen WHERE sample_id = ${trap} AND specimen_number > 2 ORDER BY specimen_number`)).toEqual(made);
    expect(await stateOf(asked.requestId)).toBe("printing");
  });

  it("then changed to fewer, prints only the fewer and leaves the rest as unnumbered rows", async () => {
    const asked = (await ask(3, 2)) as { requestId: number };
    const first = await prepareRun(conn, { atlasId: null, personId: ash, now: T3 });
    await cancelRun(conn, first!.printRunId, by(T4));
    const changed = await changeAdditionalSpecimens(conn, { requestId: asked.requestId, quantity: 1, note: "only one more", ...by(T5) });
    expect(changed).toMatchObject({ ok: true, through: 3 });
    const newId = (changed as { requestId: number }).requestId;
    expect(await rows(conn, `SELECT request_id, state, replaces_id, quantity FROM additional_specimen_request_state ORDER BY request_id`)).toEqual([
      [asked.requestId, "withdrawn", null, 3],
      [newId, "open", asked.requestId, 1],
    ]);
    const second = await prepareRun(conn, { atlasId: null, personId: ash, now: T6 });
    expect(second).toMatchObject({ labels: 1, additional: 1 });
    expect(await places(trap)).toEqual([
      [1, false],
      [2, false],
      [3, true],
    ]);
    expect(await total(trap)).toBe(3);
    // Places 4 and 5 keep their rows with no number, as any canceled run's leftovers do.
    expect(await rows(conn, `SELECT specimen_number, field_number FROM specimen WHERE sample_id = ${trap} AND specimen_number > 3 ORDER BY 1`)).toEqual([
      [4, null],
      [5, null],
    ]);
  });
});

describe("withdrawing and changing", () => {
  it("withdraws an open request, and a change of one no longer open is refused", async () => {
    const asked = (await ask(2, 2)) as { requestId: number };
    expect(await withdrawAdditionalSpecimens(conn, { requestId: asked.requestId, ...by(T3) })).toEqual({ ok: true, sampleId: trap });
    expect(await stateOf(asked.requestId)).toBe("withdrawn");
    expect(await pending(trap)).toEqual([]);
    expect(await withdrawAdditionalSpecimens(conn, { requestId: asked.requestId, ...by(T3) })).toEqual({ ok: false, refusal: "closed" });
    expect(await changeAdditionalSpecimens(conn, { requestId: asked.requestId, quantity: 4, note: null, ...by(T3) })).toEqual({
      ok: false,
      refusal: "closed",
    });
    // A new one can be asked for once none is open.
    expect((await ask(4, 2, T4)).ok).toBe(true);
  });
});

describe("a reprint of a label a request made", () => {
  it("still counts the specimen as one the request made", async () => {
    await ask(1, 2);
    await printAll(T3, T3);
    const third = await one<number>(`SELECT entity_id FROM specimen WHERE sample_id = ${trap} AND specimen_number = 3`);
    await requestReprint(conn, { specimenId: third }, { personId: ash, now: T4 });
    await printAll(T5, T5);
    expect(await places(trap)).toEqual([
      [1, false],
      [2, false],
      [3, true],
    ]);
    expect(await rows(conn, `SELECT * FROM qc_rule_count_below_printed WHERE sample_id = ${trap}`)).toEqual([]);
    // The next request counts from the total, place 3.
    expect(await ask(2, 2, T6)).toEqual({ ok: false, refusal: "count_changed", now: 3 });
    expect((await ask(2, 3, T6)).ok).toBe(true);
  });
});

describe("a request on a sample that would not otherwise print", () => {
  it("prints for a settled sample nobody released, reading its elevation first", async () => {
    const old = await insertCleanSample(
      conn,
      {
        collector_id: String(ash),
        kind: "'trap'",
        specimen_count: "2",
        sample_number: "'5'",
        date_start: `DATE '${SETTLED_SEASON}-07-14'`,
        date_end: `DATE '${SETTLED_SEASON}-07-14'`,
      },
      { elevation_m: "NULL" },
    );
    // Imported: both declared specimens are on pins already.
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${old}, 1, 'OLD-1'), (${old}, 2, 'OLD-2')`);
    expect(await pending(old)).toEqual([]);
    expect((await ask(2, 2, T2, old)).ok).toBe(true);
    expect(await pending(old)).toEqual([[2, 2]]);
    const read: number[][] = [];
    const run = await prepareRun(conn, {
      atlasId: null,
      personId: ash,
      now: T3,
      readElevations: async (ids) => {
        read.push(ids);
        await conn.run(
          `UPDATE sample_location SET elevation_m = 80, elevation_latitude = latitude, elevation_longitude = longitude,
             elevation_source_id = (SELECT min(entity_id) FROM elevation_source)
           WHERE sample_id = ${old}`,
        );
      },
    });
    expect(read).toEqual([[old]]);
    expect(run).toMatchObject({ labels: 2, additional: 2, heldForElevation: 0 });
    expect(await places(old)).toEqual([
      [1, false],
      [2, false],
      [3, true],
      [4, true],
    ]);
  });

  it("waits on a blocking flag, as any label does", async () => {
    await ask(2, 2);
    await conn.run(`INSERT INTO sample_hold (sample_id, reason, held_by) VALUES (${trap}, 'check the bottle', ${ash})`);
    expect(await pending(trap)).toEqual([]);
    expect(await prepareRun(conn, { atlasId: null, personId: ash, now: T3 })).toBeNull();
  });
});
