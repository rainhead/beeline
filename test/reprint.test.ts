import type { DuckDBConnection } from "@duckdb/node-api";
import { beforeEach, describe, expect, it } from "vitest";
import {
  approveRun,
  cancelRun,
  markPrinted,
  prepareRun,
  PrintRunRefused,
  requestReprint,
  requestReprints,
  withdrawReprint,
} from "../src/print-run.js";
import { createMemoryDb, insertCleanSample, CURRENT_SEASON, SETTLED_SEASON, rows } from "./helpers.js";

// Reprints (gh-218): a staff member asks for a specimen's label again, and
// the next run prints it under the number it already carries, after the new
// labels. The clock is print-run.test.ts's: fixed in 2026 so field numbers
// start at 26000001, while the samples are dated in the open season.
const NOW = new Date("2026-09-21T16:00:00Z");
const LATER = new Date("2026-09-21T17:00:00Z");
const NEXT_DAY = new Date("2026-09-22T16:00:00Z");
const DAY_AFTER = new Date("2026-09-23T16:00:00Z");

let conn: DuckDBConnection;
let ash: number;
let birch: number;
let ashSample: number;
let firstRun: number;

async function person(display: string, given: string, family: string): Promise<number> {
  const [[id]] = (await rows(
    conn,
    `INSERT INTO person (display_name, given_name, family_name) VALUES ('${display}', '${given}', '${family}') RETURNING entity_id`,
  )) as [[number]];
  return id;
}

const count = async (sql: string): Promise<number> => Number(((await rows(conn, sql)) as [[bigint]])[0][0]);
const specimenOf = async (sampleId: number, n: number): Promise<number> =>
  ((await rows(conn, `SELECT entity_id FROM specimen WHERE sample_id = ${sampleId} AND specimen_number = ${n}`)) as [[number]])[0][0];
/** Every specimen of a sample, as a list a reprint can name. */
const specimensOf = async (sampleId: number): Promise<{ specimenIds: number[] }> => ({
  specimenIds: ((await rows(conn, `SELECT entity_id FROM specimen WHERE sample_id = ${sampleId} ORDER BY specimen_number`)) as [number][]).map(
    ([id]) => Number(id),
  ),
});
const by = (now: Date) => ({ personId: ash, now });

/** Ash's sample of two, printed in the first run. */
beforeEach(async () => {
  ({ conn } = await createMemoryDb());
  ash = await person("Ada Ash", "Ada", "Ash");
  birch = await person("Bo Birch", "Bo", "Birch");
  ashSample = await insertCleanSample(conn, { collector_id: String(ash), specimen_count: "2" });
  firstRun = (await prepareRun(conn, { atlasId: null, personId: ash, now: NOW }))!.printRunId;
  await approveRun(conn, firstRun, by(NOW));
  await markPrinted(conn, firstRun, by(LATER));
});

describe("asking for a reprint", () => {
  it("puts a printed specimen in the next run under its own number, after the new labels", async () => {
    const second = await specimenOf(ashSample, 2);
    // Birch's sample is new; his name sorts after Ash's, but the new labels
    // come first whatever the names, and the reprints after a blank cell.
    const birchSample = await insertCleanSample(conn, {
      collector_id: String(birch),
      specimen_count: "1",
      sample_number: "'7'",
    });
    expect(await requestReprint(conn, { specimenId: second }, { ...by(NEXT_DAY), reason: "damaged" })).toEqual({
      requested: 1,
      of: 1,
      toCollector: 1,
      toSomeoneElse: 0,
    });
    expect(await rows(conn, `SELECT specimen_id, reason, note FROM pending_reprint`)).toEqual([[second, "damaged", null]]);

    const run = await prepareRun(conn, { atlasId: null, personId: ash, now: DAY_AFTER });
    expect(run).toMatchObject({ labels: 2, reprints: 1, samples: 2, sheets: 1 });
    expect(
      await rows(
        conn,
        `SELECT sp.sample_id, pl.cell, pl.number_text, pl.date_text, pl.warnings
         FROM printed_label pl JOIN specimen sp ON sp.entity_id = pl.specimen_id
         WHERE pl.print_run_id = ${run!.printRunId} ORDER BY pl.cell`,
      ),
    ).toEqual([
      [birchSample, 0, "26000003", `14.VII${CURRENT_SEASON}-7.1`, null],
      // Cell 1 is the blank between the new labels and the reprints.
      [ashSample, 2, "26000002", `14.VII${CURRENT_SEASON}-1.2`, null],
    ]);
    // The reprint minted nothing: the registry holds one row per number, and
    // having none in this run is what makes the label a reprint.
    expect(await rows(conn, `SELECT field_number FROM minted_field_number ORDER BY 1`)).toEqual([
      ["26000001"],
      ["26000002"],
      ["26000003"],
    ]);
    expect(await rows(conn, `SELECT specimen_id FROM printed_label_reprint`)).toEqual([[second]]);
    expect(await rows(conn, `SELECT reprint_count, label_count FROM print_run_state WHERE print_run_id = ${run!.printRunId}`)).toEqual([[1, 2]]);
    expect(await rows(conn, `SELECT reprint FROM specimen_label WHERE specimen_id = ${second} ORDER BY prepared_at`)).toEqual([
      [false],
      [true],
    ]);
    expect(await rows(conn, "SELECT * FROM specimen_field_number_stale")).toEqual([]);
    expect(await count("SELECT count(*) FROM pending_reprint")).toBe(0);
    // Still printed, still counted: nothing about the first label changed.
    expect(await rows(conn, `SELECT sample_id FROM printed_sample WHERE sample_id = ${ashSample}`)).toEqual([[ashSample]]);
    expect(await count(`SELECT count(*) FROM individuated_specimen WHERE sample_id = ${ashSample}`)).toBe(2);
  });

  it("tells the proofer which lines read differently from the last label", async () => {
    const first = await specimenOf(ashSample, 1);
    await conn.run(`UPDATE sample SET locality = 'Philomath' WHERE entity_id = ${ashSample}`);
    await requestReprint(conn, { specimenId: first }, { ...by(NEXT_DAY), reason: "data_corrected" });
    const run = await prepareRun(conn, { atlasId: null, personId: ash, now: DAY_AFTER });
    expect(
      await rows(conn, `SELECT location_text, warnings FROM printed_label WHERE print_run_id = ${run!.printRunId}`),
    ).toEqual([["USA:OR:BentonCoCo Philomath", "reprint differs from its last label: location"]]);
  });

  it("asks for a list of specimens from any samples, as ticked on the specimens listing", async () => {
    const other = await insertCleanSample(conn, { collector_id: String(birch), specimen_count: "1", sample_number: "'6'" });
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${other}, 1, '25000009')`);
    const first = await specimenOf(ashSample, 1);
    const imported = await specimenOf(other, 1);
    await requestReprint(conn, { specimenId: first }, by(NEXT_DAY));
    // The first is already asked for, so two of three are.
    expect(
      await requestReprint(conn, { specimenIds: [first, await specimenOf(ashSample, 2), imported] }, by(NEXT_DAY)),
    ).toEqual({ requested: 2, of: 3, toCollector: 2, toSomeoneElse: 0 });
    expect(await count("SELECT count(*) FROM pending_reprint")).toBe(3);
    // Only integers reach the store.
    await expect(requestReprint(conn, { specimenIds: [first, -1] }, by(NEXT_DAY))).rejects.toThrow("positive integers");
  });

  it("refuses, writing nothing, when nothing named can be asked for", async () => {
    const first = await specimenOf(ashSample, 1);
    await requestReprint(conn, { specimenId: first }, by(NEXT_DAY));
    const twice = await requestReprint(conn, { specimenId: first }, by(NEXT_DAY)).catch((e: unknown) => e);
    expect((twice as PrintRunRefused).refusal).toEqual({
      code: "reprint_refused",
      specimens: 1,
      unnumbered: 0,
      asked: 1,
      printing: 0,
    });

    // In a run that has not printed: that run is about to print it.
    const fresh = await insertCleanSample(conn, { collector_id: String(birch), specimen_count: "1", sample_number: "'9'" });
    await prepareRun(conn, { atlasId: null, personId: ash, now: DAY_AFTER });
    const printing = await requestReprint(conn, await specimensOf(fresh), by(DAY_AFTER)).catch((e: unknown) => e);
    expect((printing as PrintRunRefused).refusal).toMatchObject({ specimens: 1, printing: 1 });

    // An imported specimen from before field numbers has nothing to print.
    const old = await insertCleanSample(conn, { collector_id: String(birch), specimen_count: "1", sample_number: "'3'" });
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${old}, 1, NULL)`);
    const unnumbered = await requestReprint(conn, await specimensOf(old), by(DAY_AFTER)).catch((e: unknown) => e);
    expect((unnumbered as PrintRunRefused).refusal).toMatchObject({ specimens: 1, unnumbered: 1 });
    expect(await count("SELECT count(*) FROM reprint_request")).toBe(1);
  });

  it("can be withdrawn until a run takes it", async () => {
    const first = await specimenOf(ashSample, 1);
    await requestReprint(conn, { specimenId: first }, by(NEXT_DAY));
    expect(await withdrawReprint(conn, await specimensOf(ashSample), by(NEXT_DAY))).toEqual({ withdrawn: 1 });
    expect(await count("SELECT count(*) FROM pending_reprint")).toBe(0);
    expect(await prepareRun(conn, { atlasId: null, personId: ash, now: DAY_AFTER })).toBeNull();
    expect(await rows(conn, `SELECT withdrawn_by FROM reprint_request`)).toEqual([[ash]]);
  });

  it("comes back when the run that took it is canceled, the number untouched", async () => {
    const first = await specimenOf(ashSample, 1);
    await requestReprint(conn, { specimenId: first }, by(NEXT_DAY));
    const run = await prepareRun(conn, { atlasId: null, personId: ash, now: DAY_AFTER });
    expect(await count("SELECT count(*) FROM pending_reprint")).toBe(0);
    // Taken by a run: withdrawing is no longer the way to stop it.
    expect(await withdrawReprint(conn, { specimenId: first }, by(DAY_AFTER))).toEqual({ withdrawn: 0 });
    await cancelRun(conn, run!.printRunId, by(DAY_AFTER));
    expect(await rows(conn, `SELECT specimen_id FROM pending_reprint`)).toEqual([[first]]);
    expect(await rows(conn, `SELECT field_number FROM specimen WHERE entity_id = ${first}`)).toEqual([["26000001"]]);
    expect(await rows(conn, `SELECT specimen_id FROM minted_field_number WHERE field_number = '26000001'`)).toEqual([[first]]);
    expect(await count(`SELECT count(*) FROM individuated_specimen WHERE sample_id = ${ashSample}`)).toBe(2);
    expect(await count("SELECT count(*) FROM pending_print_sample")).toBe(0);
  });

  it("reprints an imported specimen without unlocking or uncounting it", async () => {
    const legacy = await insertCleanSample(conn, {
      collector_id: String(birch),
      specimen_count: "1",
      sample_number: "'4'",
      date_start: `DATE '${SETTLED_SEASON}-06-02'`,
      date_end: `DATE '${SETTLED_SEASON}-06-02'`,
    });
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${legacy}, 1, '25000001')`);
    const imported = await specimenOf(legacy, 1);
    // A settled season is no bar: a person asked for this label.
    await requestReprint(conn, { specimenId: imported }, { ...by(NEXT_DAY), reason: "never_received" });
    const run = await prepareRun(conn, { atlasId: null, personId: ash, now: DAY_AFTER });
    expect(await rows(conn, `SELECT number_text, date_text, warnings FROM printed_label WHERE print_run_id = ${run!.printRunId}`)).toEqual([
      ["25000001", `2.VI${SETTLED_SEASON}-4.1`, null],
    ]);
    // Waiting in an unprinted run, its labels are still on pins.
    expect(await rows(conn, `SELECT sample_id FROM printed_sample WHERE sample_id = ${legacy}`)).toEqual([[legacy]]);
    await cancelRun(conn, run!.printRunId, by(DAY_AFTER));
    expect(await rows(conn, `SELECT sample_id FROM printed_sample WHERE sample_id = ${legacy}`)).toEqual([[legacy]]);
    expect(await rows(conn, `SELECT specimen_id FROM individuated_specimen WHERE sample_id = ${legacy}`)).toEqual([[imported]]);
    expect(await rows(conn, `SELECT field_number FROM specimen WHERE entity_id = ${imported}`)).toEqual([["25000001"]]);
  });

  it("waits, rather than stopping the run, when its sample has lost its coordinates", async () => {
    await requestReprint(conn, await specimensOf(ashSample), by(NEXT_DAY));
    await conn.run(`DELETE FROM sample_location WHERE sample_id = ${ashSample}`);
    // missing_required_field is unwaivable, so the reprint is not printable;
    // the freeze never reaches its no_location guard.
    expect(await count("SELECT count(*) FROM pending_reprint")).toBe(2);
    expect(await count("SELECT count(*) FROM printable_reprint")).toBe(0);
    const fresh = await insertCleanSample(conn, { collector_id: String(birch), specimen_count: "1", sample_number: "'5'" });
    expect(await prepareRun(conn, { atlasId: null, personId: ash, now: DAY_AFTER })).toMatchObject({ labels: 1, reprints: 0 });
    expect(await count(`SELECT count(*) FROM specimen WHERE sample_id = ${fresh}`)).toBe(1);
  });

  it("waits while staff hold the sample", async () => {
    await requestReprint(conn, await specimensOf(ashSample), by(NEXT_DAY));
    await conn.run(`INSERT INTO sample_hold (sample_id, reason, held_by) VALUES (${ashSample}, 'checking the date', ${ash})`);
    expect(await count("SELECT count(*) FROM pending_reprint")).toBe(2);
    expect(await count("SELECT count(*) FROM printable_reprint")).toBe(0);
    expect(await prepareRun(conn, { atlasId: null, personId: ash, now: DAY_AFTER })).toBeNull();
    await conn.run(`DELETE FROM sample_hold`);
    expect(await prepareRun(conn, { atlasId: null, personId: ash, now: DAY_AFTER })).toMatchObject({ reprints: 2 });
  });
});

describe("who a reprint goes to", () => {
  let cora: number;
  let coraSample: number;
  let secondRun: number;
  const personOf = async (specimenId: number) =>
    ((await rows(conn, `SELECT send_to_person_id FROM reprint_request WHERE specimen_id = ${specimenId}`)) as [number | null][]).map(
      ([id]) => (id === null ? null : Number(id)),
    );

  /** Cora's sample joins Ash's in a second run, so both have labels to print again. */
  beforeEach(async () => {
    cora = await person("Cy Cora", "Cy", "Cora");
    coraSample = await insertCleanSample(conn, { collector_id: String(cora), specimen_count: "1", sample_number: "'3'" });
    secondRun = (await prepareRun(conn, { atlasId: null, personId: ash, now: NEXT_DAY }))!.printRunId;
    await approveRun(conn, secondRun, by(NEXT_DAY));
    await markPrinted(conn, secondRun, by(NEXT_DAY));
  });

  it("resolves by_season per specimen: the admin for a settled sample, the collector for an active one", async () => {
    const legacy = await insertCleanSample(conn, {
      collector_id: String(birch),
      specimen_count: "1",
      sample_number: "'4'",
      date_start: `DATE '${SETTLED_SEASON}-06-02'`,
      date_end: `DATE '${SETTLED_SEASON}-06-02'`,
    });
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${legacy}, 1, '25000001')`);
    const imported = await specimenOf(legacy, 1);
    const active = await specimenOf(ashSample, 1);
    // The default, in one bulk request across both kinds of season.
    expect(await requestReprint(conn, { specimenIds: [imported, active] }, by(DAY_AFTER))).toEqual({
      requested: 2,
      of: 2,
      toCollector: 1,
      toSomeoneElse: 1,
    });
    expect(await personOf(imported)).toEqual([ash]);
    expect(await personOf(active)).toEqual([null]);
  });

  it("stores the collector as nothing, a named person as their id, and counts a person's own sample as the collector's", async () => {
    const [one, two] = (await specimensOf(ashSample)).specimenIds as [number, number];
    expect(await requestReprint(conn, { specimenId: one }, { ...by(DAY_AFTER), sendTo: { personId: birch } })).toMatchObject({
      toCollector: 0,
      toSomeoneElse: 1,
    });
    // Ash sends a label of Ash's own sample to Ash: stored as the person, counted as the collector's.
    expect(await requestReprint(conn, { specimenId: two }, { ...by(DAY_AFTER), sendTo: { personId: ash } })).toMatchObject({
      toCollector: 1,
      toSomeoneElse: 0,
    });
    const third = await specimenOf(coraSample, 1);
    await requestReprint(conn, { specimenId: third }, { ...by(DAY_AFTER), sendTo: "collector" });
    expect(await personOf(one)).toEqual([birch]);
    expect(await personOf(two)).toEqual([ash]);
    expect(await personOf(third)).toEqual([null]);
  });

  it("refuses a person nobody knows before writing anything", async () => {
    const one = await specimenOf(ashSample, 1);
    await expect(requestReprint(conn, { specimenId: one }, { ...by(DAY_AFTER), sendTo: { personId: 999_999 } })).rejects.toThrow(
      "no person",
    );
    expect(await count("SELECT count(*) FROM reprint_request")).toBe(0);
  });

  it("refuses a person id that is not a safe integer before looking anyone up", async () => {
    const one = await specimenOf(ashSample, 1);
    for (const personId of [Number.NaN, 1.5, 1e20]) {
      await expect(requestReprint(conn, { specimenId: one }, { ...by(DAY_AFTER), sendTo: { personId } })).rejects.toThrow("no person");
    }
    expect(await count("SELECT count(*) FROM reprint_request")).toBe(0);
  });

  it("writes several groups in one transaction with one instant, so a failure leaves none of them", async () => {
    const [one, two] = (await specimensOf(ashSample)).specimenIds as [number, number];
    const third = await specimenOf(coraSample, 1);
    const groups = [
      { target: { specimenIds: [one, two] }, sendTo: "collector" as const },
      { target: { specimenId: third }, sendTo: { personId: birch } },
    ];
    // A recipient nobody knows in the second group: refused before the first group is written.
    await expect(
      requestReprints(conn, [groups[0]!, { target: { specimenId: third }, sendTo: { personId: 999_999 } }], by(DAY_AFTER)),
    ).rejects.toThrow("no person");
    expect(await count("SELECT count(*) FROM reprint_request")).toBe(0);
    // A failure after both groups were written, inside the transaction: nothing stays.
    await expect(
      requestReprints(conn, groups, {
        ...by(DAY_AFTER),
        beforeCommit: async (c) => {
          expect(Number(((await rows(c, "SELECT count(*) FROM reprint_request")) as [[bigint]])[0][0])).toBe(3);
          throw new Error("the second group failed");
        },
      }),
    ).rejects.toThrow("the second group failed");
    expect(await count("SELECT count(*) FROM reprint_request")).toBe(0);
    // Written together: all three rows carry one instant, each group its own recipient.
    expect(await requestReprints(conn, groups, by(DAY_AFTER))).toMatchObject({ requested: 3, of: 3, requestedAt: DAY_AFTER.toISOString() });
    expect(await count("SELECT count(DISTINCT requested_at) FROM reprint_request")).toBe(1);
    expect(await personOf(one)).toEqual([null]);
    expect(await personOf(third)).toEqual([birch]);
    // Nothing markable in any group is refused as a single request is, counting every group.
    await expect(requestReprints(conn, groups, by(DAY_AFTER))).rejects.toMatchObject({
      refusal: { specimens: 3, asked: 3 },
    });
  });

  it("lays labels going to someone else out as a third group, one per recipient, and writes each label's request", async () => {
    const birchNew = await insertCleanSample(conn, { collector_id: String(birch), specimen_count: "1", sample_number: "'9'" });
    const [ash1, ash2] = (await specimensOf(ashSample)).specimenIds as [number, number];
    const cora1 = await specimenOf(coraSample, 1);
    await requestReprint(conn, { specimenId: ash2 }, { ...by(DAY_AFTER), sendTo: "collector" });
    await requestReprint(conn, { specimenIds: [ash1, cora1] }, { ...by(DAY_AFTER), sendTo: { personId: birch } });
    // Birch's own sample is sent to Birch: a collector's reprint, in the second group.
    const run = await prepareRun(conn, { atlasId: null, personId: ash, now: new Date("2026-09-24T16:00:00Z") });
    expect(run).toMatchObject({ labels: 4, reprints: 3 });
    expect(
      await rows(
        conn,
        `SELECT sp.sample_id, sp.specimen_number, pl.cell, pl.reprint_request_id IS NOT NULL
         FROM printed_label pl JOIN specimen sp ON sp.entity_id = pl.specimen_id
         WHERE pl.print_run_id = ${run!.printRunId} ORDER BY pl.cell`,
      ),
    ).toEqual([
      [birchNew, 1, 0, false],
      // Blank cell 1; then the reprints for their collectors; blank cell 3;
      // then the labels going to Birch, Ash's before Cora's, with no blank between.
      [ashSample, 2, 2, true],
      [ashSample, 1, 4, true],
      [coraSample, 1, 5, true],
    ]);
    expect(
      await rows(conn, `SELECT specimen_id, recipient_person_id FROM printed_label_recipient WHERE print_run_id = ${run!.printRunId} ORDER BY specimen_id`),
    ).toEqual([
      [ash1, birch],
      [cora1, birch],
    ]);
  });

  it("treats a person who is the sample's collector as its collector in the layout", async () => {
    const [ash1] = (await specimensOf(ashSample)).specimenIds as [number];
    await requestReprint(conn, { specimenId: ash1 }, { ...by(DAY_AFTER), sendTo: "by_season" });
    await requestReprint(conn, { specimenId: await specimenOf(coraSample, 1) }, { ...by(DAY_AFTER), sendTo: { personId: ash } });
    const run = await prepareRun(conn, { atlasId: null, personId: ash, now: new Date("2026-09-24T16:00:00Z") });
    expect(await rows(conn, `SELECT recipient_person_id FROM printed_label_recipient`)).toEqual([[ash]]);
    expect(await count(`SELECT count(*) FROM printed_label WHERE print_run_id = ${run!.printRunId}`)).toBe(2);
  });

  it("answers a specimen with two waiting requests by its latest, as one label", async () => {
    const one = await specimenOf(ashSample, 1);
    await conn.run(
      `INSERT INTO reprint_request (specimen_id, requested_by, requested_at, send_to_person_id)
       VALUES (${one}, ${ash}, TIMESTAMPTZ '2026-09-22 20:00:00+00', ${birch}),
              (${one}, ${ash}, TIMESTAMPTZ '2026-09-22 20:00:00+00', NULL)`,
    );
    const run = await prepareRun(conn, { atlasId: null, personId: ash, now: DAY_AFTER });
    expect(run).toMatchObject({ labels: 1, reprints: 1 });
    // Tied on the instant, the later row answers.
    expect(await rows(conn, `SELECT count(*) FROM printed_label_recipient`)).toEqual([[0n]]);
    expect(
      await rows(
        conn,
        `SELECT q.send_to_person_id FROM printed_label pl JOIN reprint_request q ON q.entity_id = pl.reprint_request_id
         WHERE pl.print_run_id = ${run!.printRunId}`,
      ),
    ).toEqual([[null]]);
  });

  it("takes a reprint going to a named person into a run scoped to one atlas", async () => {
    const [[waba]] = (await rows(conn, `SELECT entity_id FROM program WHERE code = 'WaBA'`)) as [[number]];
    await conn.run(`INSERT INTO atlas_printing (atlas_id) VALUES (${waba})`);
    const inWaba = await insertCleanSample(conn, { collector_id: String(birch), atlas_id: String(waba), specimen_count: "1", sample_number: "'8'" });
    const scoped = (await prepareRun(conn, { atlasId: waba, personId: ash, now: DAY_AFTER }))!;
    await approveRun(conn, scoped.printRunId, by(DAY_AFTER));
    await markPrinted(conn, scoped.printRunId, by(DAY_AFTER));
    const specimen = await specimenOf(inWaba, 1);
    await requestReprint(conn, { specimenId: specimen }, { personId: ash, now: new Date("2026-09-24T16:00:00Z"), sendTo: { personId: cora } });
    // An unscoped run leaves it to its atlas; the atlas's own run takes it, and it goes to Cora.
    expect(await prepareRun(conn, { atlasId: null, personId: ash, now: new Date("2026-09-24T17:00:00Z") })).toBeNull();
    const run = (await prepareRun(conn, { atlasId: waba, personId: ash, now: new Date("2026-09-24T18:00:00Z") }))!;
    expect(run).toMatchObject({ labels: 1, reprints: 1 });
    expect(await rows(conn, `SELECT specimen_id, recipient_person_id FROM printed_label_recipient WHERE print_run_id = ${run.printRunId}`)).toEqual([
      [specimen, cora],
    ]);
  });

  it("puts a canceled run's label going to a named person back as pending, and the next run prints it for the same person", async () => {
    const cora1 = await specimenOf(coraSample, 1);
    await requestReprint(conn, { specimenId: cora1 }, { ...by(DAY_AFTER), sendTo: { personId: birch } });
    const [[requestId]] = (await rows(conn, `SELECT entity_id FROM reprint_request WHERE specimen_id = ${cora1}`)) as [[number]];
    const taken = (await prepareRun(conn, { atlasId: null, personId: ash, now: DAY_AFTER }))!;
    expect(await count("SELECT count(*) FROM pending_reprint")).toBe(0);
    await cancelRun(conn, taken.printRunId, by(DAY_AFTER));
    expect(await rows(conn, `SELECT reprint_request_id, specimen_id, send_to_person_id FROM pending_reprint`)).toEqual([[requestId, cora1, birch]]);
    const again = (await prepareRun(conn, { atlasId: null, personId: ash, now: new Date("2026-09-24T16:00:00Z") }))!;
    expect(await rows(conn, `SELECT reprint_request_id, recipient_person_id FROM printed_label_recipient WHERE print_run_id = ${again.printRunId}`)).toEqual([
      [requestId, birch],
    ]);
  });

  it("leaves a blank cell between two recipients' groups", async () => {
    const dale = await person("Di Dale", "Di", "Dale");
    const [ash1, ash2] = (await specimensOf(ashSample)).specimenIds as [number, number];
    const cora1 = await specimenOf(coraSample, 1);
    await requestReprint(conn, { specimenId: ash1 }, { ...by(DAY_AFTER), sendTo: { personId: birch } });
    await requestReprint(conn, { specimenIds: [ash2, cora1] }, { ...by(DAY_AFTER), sendTo: { personId: dale } });
    const run = (await prepareRun(conn, { atlasId: null, personId: ash, now: new Date("2026-09-24T16:00:00Z") }))!;
    const laid = (await rows(
      conn,
      `SELECT lr.recipient_person_id, pl.cell FROM printed_label pl
       JOIN printed_label_recipient lr ON lr.print_run_id = pl.print_run_id AND lr.specimen_id = pl.specimen_id
       WHERE pl.print_run_id = ${run.printRunId} ORDER BY pl.cell`,
    )) as [number, number][];
    expect(laid.map(([who]) => Number(who))).toEqual([birch, dale, dale]);
    const cells = laid.map(([, cell]) => Number(cell));
    // One blank cell lies between Birch's label and Dale's two, which sit together.
    expect(cells[1]! - cells[0]!).toBe(2);
    expect(cells[2]! - cells[1]!).toBe(1);
  });

  it("leaves a run's stored labels as they were: a first print and an old reprint go to the collector", async () => {
    expect(await rows(conn, `SELECT count(*) FROM printed_label_recipient`)).toEqual([[0n]]);
    expect(await rows(conn, `SELECT DISTINCT reprint_request_id FROM printed_label`)).toEqual([[null]]);
  });
});
