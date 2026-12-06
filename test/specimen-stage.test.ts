import type { DuckDBConnection } from "@duckdb/node-api";
import { beforeEach, describe, expect, it } from "vitest";
import { requestAdditionalSpecimens } from "../src/additional-specimens.js";
import { approveRun, cancelRun, markPrinted, prepareRun, requestReprint } from "../src/print-run.js";
import { createMemoryDb, insertCleanSample, rows, SETTLED_SEASON } from "./helpers.js";

// The stage views (beeline-mkvh): where each specimen is now, counted once.
// The clock is print-run.test.ts's, fixed in 2026 so field numbers start at 26000001.
const T1 = new Date("2026-09-21T16:00:00Z");
const T2 = new Date("2026-09-21T17:00:00Z");
const T3 = new Date("2026-09-22T16:00:00Z");

let conn: DuckDBConnection;
let ash: number;
let seq = 0;

const settled = { date_start: `DATE '${SETTLED_SEASON}-07-14'`, date_end: `DATE '${SETTLED_SEASON}-07-14'` };
const by = (now: Date) => ({ personId: ash, now });

beforeEach(async () => {
  ({ conn } = await createMemoryDb());
  const [[id]] = (await rows(conn, `INSERT INTO person (display_name, given_name, family_name) VALUES ('Ada Ash', 'Ada', 'Ash') RETURNING entity_id`)) as [[number]];
  ash = id;
  seq = 0;
  await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('genus', 'Bombus')`);
});

/** A sample of the given count, trap kind so that a request may be made; a sample of its own number each time. */
const sample = (count: number, over: Record<string, string> = {}) =>
  insertCleanSample(conn, { collector_id: String(ash), kind: "'trap'", specimen_count: String(count), sample_number: `'S${++seq}'`, ...over });

/** Specimens as the old system left them: a row each, no label, so on paper. */
async function imported(sampleId: number, numbers: number[]): Promise<number[]> {
  const ids: number[] = [];
  for (const n of numbers) {
    const [[id]] = (await rows(conn, `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sampleId}, ${n}, 'OLD-${sampleId}-${n}') RETURNING entity_id`)) as [[number]];
    ids.push(id);
  }
  return ids;
}

const determine = (specimenId: number, expert: boolean, name: string | null = "Ada Ash") =>
  conn.run(
    `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification, determiner_name)
     SELECT ${specimenId}, entity_id, ${expert}, 'worksheet_import', 'Bombus', ${name === null ? "NULL" : `'${name}'`} FROM animal WHERE scientific_name = 'Bombus'`,
  );

const STAGES = ["expert", "volunteer", "printed", "ready", "awaiting_place", "held_back", "never_printed"] as const;
type Stages = Record<(typeof STAGES)[number], number>;

/** One sample's row of sample_specimen_stage, with only the stages that are not zero. */
async function stages(sampleId: number): Promise<Partial<Stages>> {
  const found = (await rows(conn, `SELECT ${STAGES.join(", ")} FROM sample_specimen_stage WHERE sample_id = ${sampleId}`)) as number[][];
  expect(found).toHaveLength(1);
  return Object.fromEntries(STAGES.map((s, i) => [s, Number(found[0]![i])]).filter(([, n]) => n !== 0));
}

/**
 * The sum of the stages is the sample's total, plus the outstanding places of an open request, plus individuated
 * specimens above the count that no request made; and ready, awaiting_place and held_back make up exactly what waits.
 */
async function invariant(sampleId: number) {
  const [[sum, expected, waiting, waits]] = (await rows(
    conn,
    `SELECT t.expert + t.volunteer + t.printed + t.ready + t.awaiting_place + t.held_back + t.never_printed,
            (SELECT specimen_total FROM sample_specimen_total WHERE sample_id = s.entity_id)
              + coalesce((SELECT sum(outstanding) FROM additional_specimen_request_state WHERE sample_id = s.entity_id AND state = 'open'), 0)
              + (SELECT count(*) FROM individuated_specimen i
                 WHERE i.sample_id = s.entity_id AND i.specimen_number > s.specimen_count
                   AND NOT EXISTS (SELECT 1 FROM specimen_from_request r WHERE r.specimen_id = i.specimen_id)),
            coalesce((SELECT waiting FROM sample_labels_waiting WHERE sample_id = s.entity_id), 0),
            t.ready + t.awaiting_place + t.held_back
     FROM sample s JOIN sample_specimen_stage t ON t.sample_id = s.entity_id WHERE s.entity_id = ${sampleId}`,
  )) as [[bigint | number, bigint | number, number, number]];
  expect(Number(sum)).toBe(Number(expected));
  expect(Number(waits)).toBe(Number(waiting));
  // ready is what pending_print_sample counts plus what a run not yet printed holds (a reprint of one on paper is not
  // waiting), never more than waits: the view computes it from printability instead of reading pending_print_sample.
  const [[ready, viaPending]] = (await rows(
    conn,
    `SELECT t.ready,
            least(coalesce((SELECT waiting FROM sample_labels_waiting WHERE sample_id = s.entity_id), 0),
                  coalesce((SELECT pending_count FROM pending_print_sample WHERE sample_id = s.entity_id), 0)
                  + (SELECT count(DISTINCT pl.specimen_id) FROM printed_label pl
                     JOIN print_run r ON r.entity_id = pl.print_run_id AND r.printed_at IS NULL AND r.canceled_at IS NULL
                     JOIN specimen sp ON sp.entity_id = pl.specimen_id
                     WHERE sp.sample_id = s.entity_id AND NOT EXISTS (SELECT 1 FROM specimen_on_paper o WHERE o.specimen_id = pl.specimen_id)))
     FROM sample s JOIN sample_specimen_stage t ON t.sample_id = s.entity_id WHERE s.entity_id = ${sampleId}`,
  )) as [[number, bigint | number]];
  expect(Number(ready)).toBe(Number(viaPending));
}

const printAll = async (now = T1, later = T2) => {
  const run = await prepareRun(conn, { atlasId: null, personId: ash, now });
  await approveRun(conn, run!.printRunId, by(now));
  await markPrinted(conn, run!.printRunId, by(later));
  return run!.printRunId;
};

describe("the stages of a specimen on paper", () => {
  it("printed: on paper with no determination", async () => {
    const id = await sample(2);
    await imported(id, [1, 2]);
    expect(await stages(id)).toEqual({ printed: 2 });
    expect(await rows(conn, `SELECT stage FROM specimen_stage WHERE sample_id = ${id}`)).toEqual([["printed"], ["printed"]]);
    await invariant(id);
  });

  it("volunteer: any determination that is not an expert's", async () => {
    const id = await sample(1);
    const [sp] = await imported(id, [1]);
    await determine(sp!, false);
    expect(await stages(id)).toEqual({ volunteer: 1 });
    await invariant(id);
  });

  it("expert: any expert determination", async () => {
    const id = await sample(1);
    const [sp] = await imported(id, [1]);
    await determine(sp!, true);
    expect(await stages(id)).toEqual({ expert: 1 });
    await invariant(id);
  });

  it("a specimen with an expert and a volunteer determination is expert, once", async () => {
    const id = await sample(1);
    const [sp] = await imported(id, [1]);
    await determine(sp!, false);
    await determine(sp!, true);
    await determine(sp!, false);
    expect(await stages(id)).toEqual({ expert: 1 });
    expect(await rows(conn, `SELECT count(*) FROM specimen_stage WHERE sample_id = ${id}`)).toEqual([[1n]]);
    await invariant(id);
  });

  it("a specimen named only by a nomenclatural adjustment is expert, and so is a collector's own", async () => {
    const id = await sample(2);
    const [adjusted, own] = await imported(id, [1, 2]);
    await determine(adjusted!, true, null);
    await conn.run(
      `INSERT INTO ecdysis_identification (record_id, determination_id, nomenclatural_adjustment)
       SELECT 'adj-1', entity_id, true FROM determination WHERE specimen_id = ${adjusted}`,
    );
    await determine(own!, true, "Ada Ash");
    await conn.run(`INSERT INTO sample_collector (sample_id, person_id, position) VALUES (${id}, ${ash}, 2) ON CONFLICT DO NOTHING`);
    expect(await stages(id)).toEqual({ expert: 2 });
    await invariant(id);
  });

  it("a determination on a specimen that is not on paper makes no stage", async () => {
    const id = await sample(2);
    const run = await prepareRun(conn, { atlasId: null, personId: ash, now: T1 });
    const specimens = (await rows(conn, `SELECT specimen_id FROM printed_label WHERE print_run_id = ${run!.printRunId}`)) as [number][];
    expect(specimens).toHaveLength(2);
    await determine(specimens[0]![0], true);
    await determine(specimens[1]![0], false);
    expect(await rows(conn, `SELECT * FROM specimen_stage WHERE sample_id = ${id}`)).toEqual([]);
    expect(await stages(id)).toEqual({ ready: 2 });
    await invariant(id);
    // Once the run prints, the same two determinations make them expert and volunteer.
    await approveRun(conn, run!.printRunId, by(T1));
    await markPrinted(conn, run!.printRunId, by(T2));
    expect(await stages(id)).toEqual({ expert: 1, volunteer: 1 });
    await invariant(id);
  });
});

describe("the places with no label on paper", () => {
  it("ready: an active sample nothing has printed", async () => {
    const id = await sample(3);
    expect(await stages(id)).toEqual({ ready: 3 });
    await invariant(id);
  });

  it("ready: part of a sample is on paper, the rest waits", async () => {
    const id = await sample(3);
    await imported(id, [1]);
    expect(await stages(id)).toEqual({ printed: 1, ready: 2 });
    await invariant(id);
  });

  it("held_back: a blocking flag holds the labels waiting", async () => {
    const id = await sample(3, { locality: "NULL" });
    expect(await rows(conn, `SELECT count(*) FROM blocking_sample WHERE sample_id = ${id}`)).toEqual([[1n]]);
    expect(await stages(id)).toEqual({ held_back: 3 });
    await invariant(id);
  });

  it("a waived flag does not hold the sample back", async () => {
    const id = await sample(3, { locality: "NULL" });
    const [[rule]] = (await rows(conn, `SELECT rule_name FROM sample_qc_finding WHERE sample_id = ${id}`)) as [[string]];
    // missing_required_field cannot be waived; any waivable blocking rule does the job, so give the sample one.
    expect(rule).toBe("missing_required_field");
    await conn.run(`UPDATE sample SET locality = 'Corvallis' WHERE entity_id = ${id}`);
    await conn.run(`UPDATE sample_location SET coordinate_uncertainty_m = 5000 WHERE sample_id = ${id}`);
    const blocking = (await rows(conn, `SELECT rule_name FROM sample_qc_finding f JOIN qc_rule r ON r.name = f.rule_name AND r.severity = 'blocking' WHERE f.sample_id = ${id}`)) as [string][];
    expect(blocking).toHaveLength(1);
    expect(await stages(id)).toEqual({ held_back: 3 });
    await conn.run(`INSERT INTO sample_qc_waiver (sample_id, rule_name, finding, reason, in_force) VALUES (${id}, '${blocking[0]![0]}', 'x', 'fine', true)`);
    expect(await rows(conn, `SELECT count(*) FROM blocking_sample WHERE sample_id = ${id}`)).toEqual([[0n]]);
    expect(await stages(id)).toEqual({ ready: 3 });
    await invariant(id);
  });

  it("a blocked sample whose labels are already in a prepared run keeps them ready: those print whatever a flag says", async () => {
    const id = await sample(3);
    await prepareRun(conn, { atlasId: null, personId: ash, now: T1 });
    await conn.run(`UPDATE sample SET locality = NULL WHERE entity_id = ${id}`);
    expect(await rows(conn, `SELECT count(*) FROM blocking_sample WHERE sample_id = ${id}`)).toEqual([[1n]]);
    expect(await stages(id)).toEqual({ ready: 3 });
    await invariant(id);
  });

  it("a blocked sample with some labels in a prepared run is part ready, part held back", async () => {
    const id = await sample(2);
    await prepareRun(conn, { atlasId: null, personId: ash, now: T1 });
    await conn.run(`UPDATE sample SET specimen_count = 5, locality = NULL WHERE entity_id = ${id}`);
    expect(await stages(id)).toEqual({ ready: 2, held_back: 3 });
    await invariant(id);
  });

  it("a canceled run's labels are waiting again, counted once", async () => {
    const id = await sample(3);
    const run = await prepareRun(conn, { atlasId: null, personId: ash, now: T1 });
    expect(await stages(id)).toEqual({ ready: 3 });
    await cancelRun(conn, run!.printRunId, { personId: ash, now: T2, note: "wrong week" });
    expect(await stages(id)).toEqual({ ready: 3 });
    expect(await rows(conn, `SELECT * FROM specimen_stage WHERE sample_id = ${id}`)).toEqual([]);
    await invariant(id);
    // And a canceled run leaves the sample held back once a flag lands on it.
    await conn.run(`UPDATE sample SET locality = NULL WHERE entity_id = ${id}`);
    expect(await stages(id)).toEqual({ held_back: 3 });
    await invariant(id);
  });

  it("a reprint of a specimen on paper, in a run not yet printed, is not ready", async () => {
    const id = await sample(1);
    await printAll();
    const [[sp]] = (await rows(conn, `SELECT specimen_id FROM specimen_on_paper WHERE sample_id = ${id}`)) as [[number]];
    await requestReprint(conn, { specimenId: sp }, { ...by(T3), reason: "damaged" });
    const run = await prepareRun(conn, { atlasId: null, personId: ash, now: T3 });
    expect(run).toMatchObject({ reprints: 1 });
    expect(await rows(conn, `SELECT count(*) FROM sample_label_in_progress WHERE sample_id = ${id} AND printing_count = 1`)).toEqual([[1n]]);
    expect(await stages(id)).toEqual({ printed: 1 });
    await invariant(id);
  });

  it("awaiting_place: a released settled sample the nightly has not placed", async () => {
    const id = await sample(3, settled);
    await conn.run(`INSERT INTO sample_entry (sample_id) VALUES (${id})`);
    expect(await stages(id)).toEqual({ never_printed: 3 });
    await conn.run(`INSERT INTO sample_print_release_event (sample_id, action) VALUES (${id}, 'release')`);
    expect(await rows(conn, `SELECT count(*) FROM sample_awaiting_place WHERE sample_id = ${id}`)).toEqual([[1n]]);
    expect(await stages(id)).toEqual({ awaiting_place: 3 });
    await invariant(id);
  });

  it("a released settled sample the nightly has placed is ready", async () => {
    const id = await sample(3, settled);
    await conn.run(`INSERT INTO sample_print_release_event (sample_id, action) VALUES (${id}, 'release')`);
    expect(await stages(id)).toEqual({ ready: 3 });
    await invariant(id);
  });
});

describe("never printed", () => {
  it("a settled sample nobody released: its declared places with no label on paper", async () => {
    const none = await sample(3, settled);
    const some = await sample(3, settled);
    await imported(some, [1]);
    expect(await stages(none)).toEqual({ never_printed: 3 });
    expect(await stages(some)).toEqual({ printed: 1, never_printed: 2 });
    await invariant(none);
    await invariant(some);
  });

  it("a settled sample with every specimen on paper has none", async () => {
    const id = await sample(2, settled);
    await imported(id, [1, 2]);
    expect(await stages(id)).toEqual({ printed: 2 });
    await invariant(id);
  });
});

describe("requests for additional specimens", () => {
  it("an open request on an active sample adds its places as ready", async () => {
    const id = await sample(2);
    await printAll();
    expect(await requestAdditionalSpecimens(conn, { sampleId: id, quantity: 3, seen: 2, note: null, ...by(T3) })).toMatchObject({ ok: true });
    expect(await stages(id)).toEqual({ printed: 2, ready: 3 });
    await invariant(id);
    // Once its run is prepared and then printed, the places are specimens on paper.
    await printAll(T3, T3);
    expect(await stages(id)).toEqual({ printed: 5 });
    await invariant(id);
  });

  it("an open request on a settled sample nobody released: its places are ready, and the declared places not on paper are never printed", async () => {
    const id = await sample(2, settled);
    await imported(id, [1]);
    // Raised by hand: asking is refused while a declared place has no specimen.
    await conn.run(`INSERT INTO additional_specimen_request (sample_id, quantity, count_seen, requested_by) VALUES (${id}, 3, 2, ${ash})`);
    expect(await rows(conn, `SELECT waiting FROM sample_labels_waiting WHERE sample_id = ${id}`)).toEqual([[3]]);
    expect(await stages(id)).toEqual({ printed: 1, ready: 3, never_printed: 1 });
    await invariant(id);
  });

  it("an open request on a settled sample with every declared place on paper", async () => {
    const id = await sample(2, settled);
    await imported(id, [1, 2]);
    await conn.run(`INSERT INTO additional_specimen_request (sample_id, quantity, count_seen, requested_by) VALUES (${id}, 3, 2, ${ash})`);
    expect(await stages(id)).toEqual({ printed: 2, ready: 3 });
    await invariant(id);
  });
});

describe("specimens numbered above the count", () => {
  it("are on paper and add to the sum, which the residual says", async () => {
    const id = await sample(2);
    await imported(id, [1, 2, 3, 4]);
    expect(await stages(id)).toEqual({ printed: 4 });
    await invariant(id);
  });

  it("do not stand in for places of the count not on paper", async () => {
    const id = await sample(3);
    await imported(id, [4, 5]);
    expect(await stages(id)).toEqual({ printed: 2, ready: 3 });
    await invariant(id);
  });
});

describe("the view as a whole", () => {
  it("has a row for every sample, zeros and not NULLs, and one stage per specimen on paper", async () => {
    const a = await sample(0);
    const b = await sample(2);
    await imported(b, [1, 2]);
    expect(await stages(a)).toEqual({});
    expect(await rows(conn, `SELECT count(*) FROM sample_specimen_stage`)).toEqual([[2n]]);
    expect(await rows(conn, `SELECT count(*) FROM specimen_stage`)).toEqual([[2n]]);
  });
});
