import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { beforeEach, describe, expect, it } from "vitest";
import {
  changeAdditionalSpecimens,
  requestAdditionalSpecimens,
  withdrawAdditionalSpecimens,
} from "../src/additional-specimens.js";
import { readFileSync } from "node:fs";
import { specimenTotal } from "../src/app/additional-specimens.js";
import { loadDashboard } from "../src/app/dashboard.js";
import { scopeCounts } from "../src/app/print-runs.js";
import { createKysely } from "../src/db.js";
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
let instance: DuckDBInstance;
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
  ({ conn, instance } = await createMemoryDb());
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

  it("is refused while an earlier request's labels are in a run that has not printed", async () => {
    expect((await ask(2, 2)).ok).toBe(true);
    const run = await prepareRun(conn, { atlasId: null, personId: ash, now: T3 });
    expect(await ask(1, 4, T3)).toEqual({ ok: false, refusal: "printing" });
    await approveRun(conn, run!.printRunId, by(T3));
    await markPrinted(conn, run!.printRunId, by(T4));
    expect((await ask(1, 4, T4)).ok).toBe(true);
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

/** A trap sample of a settled season nobody released, whose declared specimens are on pins already. */
async function settledSample(count: number, number = "'5'"): Promise<number> {
  const old = await insertCleanSample(conn, {
    collector_id: String(ash),
    kind: "'trap'",
    specimen_count: String(count),
    sample_number: number,
    date_start: `DATE '${SETTLED_SEASON}-07-14'`,
    date_end: `DATE '${SETTLED_SEASON}-07-14'`,
  });
  const values = Array.from({ length: count }, (_, k) => `(${old}, ${k + 1}, 'OLD-${old}-${k + 1}')`).join(", ");
  await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES ${values}`);
  return old;
}

// A count that rises before the labels print takes in the requested bees in
// that no place is minted past the request's: the places the request asks for
// that nothing has numbered print as the request's, whatever the season and
// whatever the count says now (the Fable review of beeline-3vs.10).
describe("a declared count that rises before the labels print", () => {
  it("leaves the request's places to the request when it reaches the request's place", async () => {
    const asked = (await ask(3, 2)) as { requestId: number };
    await conn.run(`UPDATE sample SET specimen_count = 6 WHERE entity_id = ${trap}`);
    expect(await stateOf(asked.requestId)).toBe("open");
    expect(await pending(trap)).toEqual([[4, 3]]);
    const run = await prepareRun(conn, { atlasId: null, personId: ash, now: T3 });
    expect(run).toMatchObject({ labels: 4, additional: 3 });
    expect(await places(trap)).toEqual([
      [1, false],
      [2, false],
      [3, true],
      [4, true],
      [5, true],
      [6, false],
    ]);
    expect(await stateOf(asked.requestId)).toBe("printing");
  });

  it("leaves them to the request when it rises part of the way", async () => {
    const asked = (await ask(3, 2)) as { requestId: number };
    await conn.run(`UPDATE sample SET specimen_count = 4 WHERE entity_id = ${trap}`);
    expect(await pending(trap)).toEqual([[3, 3]]);
    await prepareRun(conn, { atlasId: null, personId: ash, now: T3 });
    expect(await places(trap)).toEqual([
      [1, false],
      [2, false],
      [3, true],
      [4, true],
      [5, true],
    ]);
    expect(await stateOf(asked.requestId)).toBe("printing");
  });

  it("on a settled sample nobody released, prints exactly the request's places when the count covers them whole", async () => {
    const old = await settledSample(2);
    const asked = (await ask(3, 2, T2, old)) as { requestId: number };
    await conn.run(`UPDATE sample SET specimen_count = 5 WHERE entity_id = ${old}`);
    expect(await stateOf(asked.requestId)).toBe("open");
    expect(await pending(old)).toEqual([[3, 3]]);
    const run = await prepareRun(conn, { atlasId: null, personId: ash, now: T3 });
    expect(run).toMatchObject({ labels: 3, additional: 3 });
    expect(await places(old)).toEqual([
      [1, false],
      [2, false],
      [3, true],
      [4, true],
      [5, true],
    ]);
  });

  it("on a settled sample nobody released, prints exactly the request's places when the count covers part of them, with no gap", async () => {
    // Count 5, asked for 3 (through 8), then the count rises to 7.
    const old = await settledSample(5);
    const asked = (await ask(3, 5, T2, old)) as { requestId: number };
    await conn.run(`UPDATE sample SET specimen_count = 7 WHERE entity_id = ${old}`);
    expect(await pending(old)).toEqual([[3, 3]]);
    const run = await prepareRun(conn, { atlasId: null, personId: ash, now: T3 });
    expect(run).toMatchObject({ labels: 3, additional: 3 });
    expect((await places(old)).slice(5)).toEqual([
      [6, true],
      [7, true],
      [8, true],
    ]);
    expect(await stateOf(asked.requestId)).toBe("printing");
    // The count rose past the request: the declared place 9 waits for a release, as before.
    await conn.run(`UPDATE sample SET specimen_count = 9 WHERE entity_id = ${old}`);
    expect(await pending(old)).toEqual([]);
  });
});

describe("a request whose places something else numbered", () => {
  it("is answered, with nothing pending, even when the count later falls", async () => {
    const asked = (await ask(2, 2)) as { requestId: number };
    // Places 3 and 4 numbered outside any run, as an import writes them.
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${trap}, 3, 'X-3'), (${trap}, 4, 'X-4')`);
    expect(await stateOf(asked.requestId)).toBe("covered");
    expect(await pending(trap)).toEqual([]);
    expect(await specimenTotal(createKysely(instance), trap)).toEqual({ total: 2, pending: 0 });
    await conn.run(`UPDATE sample SET specimen_count = 1 WHERE entity_id = ${trap}`);
    expect(await stateOf(asked.requestId)).toBe("covered");
    expect(await specimenTotal(createKysely(instance), trap)).toEqual({ total: 1, pending: 0 });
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

/**
 * What must never be true, whatever order people ask, print, cancel, take
 * back and change counts in (the Fable review of beeline-3vs.10). Each
 * SELECT names what breaks the rule; none may return a row.
 */
const INVARIANTS: Record<string, string> = {
  "two open requests on one sample": `
    SELECT sample_id FROM additional_specimen_request_state WHERE state = 'open' GROUP BY sample_id HAVING count(*) > 1`,
  "an open request with nothing in the next run, on a printable sample": `
    SELECT q.request_id FROM additional_specimen_request_state q
    JOIN printable_sample p ON p.sample_id = q.sample_id
    WHERE q.state = 'open'
      AND NOT EXISTS (SELECT 1 FROM sample_awaiting_place w WHERE w.sample_id = q.sample_id)
      AND NOT EXISTS (SELECT 1 FROM pending_print_sample pp WHERE pp.sample_id = q.sample_id AND pp.additional_count > 0)`,
  "a request's specimen above a place nothing numbered": `
    SELECT f.specimen_id FROM specimen_from_request f
    CROSS JOIN LATERAL range(1, f.specimen_number) AS g(n)
    WHERE NOT EXISTS (SELECT 1 FROM individuated_specimen i WHERE i.sample_id = f.sample_id AND i.specimen_number = g.n)`,
  "more places made for a request than it asked for": `
    SELECT f.request_id FROM specimen_from_request f
    JOIN additional_specimen_request q ON q.entity_id = f.request_id
    GROUP BY f.request_id, q.quantity HAVING count(*) > q.quantity`,
};

describe("the rules that hold whatever happens", () => {
  it("hold after every step of asking, printing, cancelling, taking back and changing the count", async () => {
    const broken = async (step: string) => {
      for (const [rule, sql] of Object.entries(INVARIANTS)) {
        expect(await rows(conn, sql), `${rule}, after ${step}`).toEqual([]);
      }
    };
    const old = await settledSample(3, "'6'");
    const prepare = (now: Date) => prepareRun(conn, { atlasId: null, personId: ash, now });
    const idOf = (r: unknown) => (r as { requestId: number }).requestId;
    await broken("the first run");

    const a = idOf(await ask(3, 2));
    const b = idOf(await ask(2, 3, T2, old));
    await broken("asking on both samples");
    const first = await prepare(T3);
    await broken("a freeze");
    expect(await ask(1, 5, T3)).toEqual({ ok: false, refusal: "printing" });
    await cancelRun(conn, first!.printRunId, by(T3));
    await broken("a cancel");
    const a2 = idOf(await changeAdditionalSpecimens(conn, { requestId: a, quantity: 1, note: null, ...by(T3) }));
    await broken("a change to fewer after the cancel");
    await conn.run(`UPDATE sample SET specimen_count = 4 WHERE entity_id = ${old}`);
    await conn.run(`UPDATE sample SET specimen_count = 5 WHERE entity_id = ${trap}`);
    await broken("counts raised under open requests");
    const second = await prepare(T4);
    await broken("the second freeze");
    await approveRun(conn, second!.printRunId, by(T4));
    await markPrinted(conn, second!.printRunId, by(T4));
    await broken("printing");
    expect(await stateOf(a2)).toBe("printed");
    expect(await stateOf(b)).toBe("printed");

    const c = idOf(await ask(2, await total(trap), T5));
    await broken("asking again");
    await conn.run(`UPDATE sample SET specimen_count = 7 WHERE entity_id = ${trap}`);
    await broken("a count raised over an open request");
    await conn.run(`UPDATE sample SET specimen_count = 6 WHERE entity_id = ${trap}`);
    await broken("a count lowered under an open request");
    expect(await withdrawAdditionalSpecimens(conn, { requestId: c, ...by(T5) })).toEqual({ ok: true, sampleId: trap });
    await broken("a withdrawal");
    await conn.run(`UPDATE sample SET specimen_count = 5 WHERE entity_id = ${trap}`);
    expect((await ask(1, await total(trap), T5)).ok).toBe(true);
    const third = await prepare(T6);
    await broken("the third freeze");
    await cancelRun(conn, third!.printRunId, by(T6));
    await broken("cancelling it");
    await prepare(T6);
    await broken("the fourth freeze");
  });
});

// CodeRabbit's second round on beeline-3vs.10: each test fails if its concern is real.
describe("questions from review", () => {
  it("a freeze takes every free place of a request at once, leaving none behind (Q1)", async () => {
    const asked = (await ask(4, 2)) as { requestId: number };
    // A canceled run's rows for some of the places, so the next freeze adopts some and inserts others.
    const first = await prepareRun(conn, { atlasId: null, personId: ash, now: T3 });
    await cancelRun(conn, first!.printRunId, by(T3));
    const run = await prepareRun(conn, { atlasId: null, personId: ash, now: T4 });
    expect(run).toMatchObject({ additional: 4 });
    expect((await places(trap)).filter(([, req]) => req).map(([n]) => n)).toEqual([3, 4, 5, 6]);
    expect(await rows(conn, `SELECT state, outstanding FROM additional_specimen_request_state WHERE request_id = ${asked.requestId}`)).toEqual([
      ["printing", 0],
    ]);
  });

  it("a request covered by an import is never opened again: only a cancel un-numbers places, and an import is in no run (Q2)", async () => {
    const a = (await ask(2, 2)) as { requestId: number };
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${trap}, 3, 'X-3'), (${trap}, 4, 'X-4')`);
    expect(await stateOf(a.requestId)).toBe("covered");
    // The imported places lie past the declared count, so no later request is taken over them.
    expect(await ask(2, 2, T3)).toEqual({ ok: false, refusal: "past_count" });
    // Raise the count over them and ask again from 4: the new request is 5 and 6.
    await conn.run(`UPDATE sample SET specimen_count = 4 WHERE entity_id = ${trap}`);
    const b = (await ask(2, 4, T3)) as { requestId: number };
    const run = await prepareRun(conn, { atlasId: null, personId: ash, now: T4 });
    await cancelRun(conn, run!.printRunId, by(T4));
    expect(await stateOf(a.requestId)).toBe("covered");
    expect(await stateOf(b.requestId)).toBe("open");
    expect(await pending(trap)).toEqual([[2, 2]]);
  });

  it("a settled, unreleased trap sample with an open request for 2 has 2 pending, both for the request (Q3)", async () => {
    const old = await settledSample(2, "'Q3'");
    expect((await ask(2, 2, T2, old)).ok).toBe(true);
    expect(await pending(old)).toEqual([[2, 2]]);
  });

  it("a sample with no request has additional_count 0, never NULL, and its declared labels freeze (Q5)", async () => {
    const fresh = await insertCleanSample(conn, { collector_id: String(ash), kind: "'trap'", specimen_count: "2", sample_number: "'Q5'" });
    expect(await pending(fresh)).toEqual([[2, 0]]);
    expect(await rows(conn, `SELECT pending_count, additional_count FROM print_scope_sample WHERE sample_id = ${fresh}`)).toEqual([[2, 0]]);
    const run = await prepareRun(conn, { atlasId: null, personId: ash, now: T3 });
    expect(run).toMatchObject({ labels: 2, additional: 0 });
  });

  it("is refused while the declared labels are only in a run that has not printed, so cancelling it cannot leave a gap (Q6)", async () => {
    const fresh = await insertCleanSample(conn, { collector_id: String(ash), kind: "'trap'", specimen_count: "2", sample_number: "'Q6'" });
    const a = await prepareRun(conn, { atlasId: null, personId: ash, now: T2 });
    expect(await ask(3, 2, T3, fresh)).toEqual({ ok: false, refusal: "printing" });
    await approveRun(conn, a!.printRunId, by(T3));
    await markPrinted(conn, a!.printRunId, by(T3));
    expect((await ask(3, 2, T4, fresh)).ok).toBe(true);
  });
});

// The Fable merge review of beeline-3vs.10.
describe("counts that read a sample waiting for the nightly to place it", () => {
  it("count a released sample's request while it awaits its place, on the Prepare screen and the front page", async () => {
    // A settled trap sample whose point staff set, released: it follows its point, so it waits for the nightly.
    const old = await settledSample(2, "'AW-1'");
    await conn.run(
      `INSERT INTO sample_location_override (sample_id, latitude, longitude, set_by) SELECT sample_id, latitude, longitude, ${ash} FROM sample_location WHERE sample_id = ${old}`,
    );
    expect((await ask(2, 2, T2, old)).ok).toBe(true);
    await conn.run(`INSERT INTO sample_print_release_event (sample_id, action, person_id) VALUES (${old}, 'release', ${ash})`);
    expect(await rows(conn, `SELECT sample_id FROM sample_awaiting_place WHERE sample_id = ${old}`)).toEqual([[old]]);
    expect(await pending(old)).toEqual([]);
    const db = createKysely(instance);
    expect((await scopeCounts(db)).awaiting_place).toBe(1);
    const row = (await loadDashboard(db, ash)).rows.find((r) => r.sample_id === old);
    expect(row?.pending_count).toBe(2);
  });
});

describe("the copy of individuated_specimen's rule in additional_specimen_request_state", () => {
  it("picks out the same specimens as the view itself", async () => {
    // Every kind of row: imported, printed, in a run not printed, left by a canceled run, and a canceled reprint.
    await ask(3, 2);
    const first = await prepareRun(conn, { atlasId: null, personId: ash, now: T3 });
    await cancelRun(conn, first!.printRunId, by(T3));
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${trap}, 9, 'IMP-9')`);
    const second = await prepareRun(conn, { atlasId: null, personId: ash, now: T4 });
    expect(second).not.toBeNull();
    const one2 = await one<number>(`SELECT entity_id FROM specimen WHERE sample_id = ${trap} AND specimen_number = 1`);
    await requestReprint(conn, { specimenId: one2 }, { personId: ash, now: T4 });
    await approveRun(conn, second!.printRunId, by(T4));
    await markPrinted(conn, second!.printRunId, by(T5));
    const third = await prepareRun(conn, { atlasId: null, personId: ash, now: T5 });
    await cancelRun(conn, third!.printRunId, by(T6));
    const fresh = await insertCleanSample(conn, { collector_id: String(ash), kind: "'trap'", specimen_count: "2", sample_number: "'IND'" });
    await prepareRun(conn, { atlasId: null, personId: ash, now: T6 });
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${fresh}, 7)`);
    // And the rows a canceled run leaves behind.
    const left = await insertCleanSample(conn, { collector_id: String(ash), kind: "'trap'", specimen_count: "2", sample_number: "'LEFT'" });
    const leaving = await prepareRun(conn, { atlasId: null, personId: ash, now: T6 });
    await cancelRun(conn, leaving!.printRunId, by(T6));
    expect(await rows(conn, `SELECT count(*) FROM specimen WHERE sample_id = ${left}`)).toEqual([[2n]]);

    const text = readFileSync(new URL("../schema/117_views_additional_specimens.sql", import.meta.url), "utf8");
    const start = text.indexOf("    AND (NOT EXISTS (SELECT 1 FROM printed_label pl");
    const end = text.indexOf(") h ON h.request_id = q.entity_id");
    expect(start).toBeGreaterThan(0);
    const rule = text.slice(start + "    AND ".length, text.lastIndexOf("GROUP BY", end)).trim();
    const copy = await rows(conn, `SELECT sp.entity_id FROM specimen sp WHERE ${rule} ORDER BY 1`);
    const view = await rows(conn, `SELECT specimen_id FROM individuated_specimen ORDER BY 1`);
    expect(copy.length).toBeGreaterThan(3);
    expect(copy).toEqual(view);
    // And the rows it leaves out are there to leave out.
    expect(Number(await one(`SELECT count(*) FROM specimen`))).toBeGreaterThan(copy.length);
  });
});
