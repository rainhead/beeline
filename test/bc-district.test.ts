import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveAreas } from "../src/derive-area.js";
import { openDuckDb, loadSpatial } from "../src/db.js";
import { duckdbReader } from "../src/person-change.js";
import { readSampleLog, recordSampleChanges } from "../src/sample-change.js";
import { locationText } from "../src/label-text.js";
import { createKysely } from "../src/db.js";
import { editSample, setSamplePlace, type Actor, type CorrectionDeps } from "../src/app/sample-corrections.js";
import { predictRefusals } from "../src/app/samples-upload-change.js";
import { en } from "../src/app/messages/en.js";
import { compareLegacyExport, DEFAULT_RULINGS, writeDifferences } from "../src/compare-legacy-export.js";
import { readRulings } from "../src/legacy-export-rulings.js";
import { writeLegacyExport } from "../src/legacy-export.js";
import { promotedStore } from "./promoted-store.js";
import { SETTLED_SEASON, buildTestGazetteer, createMemoryDb, insertCleanSample, rows, scratchPaths } from "./helpers.js";

/**
 * A BC sample's county follows the regional district its point lies in (beeline-glt4): the nightly's county stamp
 * writes the gazetteer's short name of the district, and only the county, on printed, settled and old-record
 * samples too.
 */

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "beeline-bc-district-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const COWICHAN = { latitude: "48.75", longitude: "-123.70" };
const OKANAGAN = { latitude: "49.50", longitude: "-119.50" };
const WALLA_WALLA = { latitude: "46.50", longitude: "-118.50" };
const NO_DISTRICT = { latitude: "55.00", longitude: "-125.00" };
const ALSEA = { latitude: "44.50", longitude: "-123.60" };
const BC = { country: "'CAN'", state_province: "'BC'" };
const settled = { date_start: `DATE '${SETTLED_SEASON}-07-14'`, date_end: `DATE '${SETTLED_SEASON}-07-14'` };

/** The test gazetteer, with two BC districts and a Washington county added to its regions. */
async function gazetteerWithBc(name: string): Promise<string> {
  const path = join(dir, `${name}.duckdb`);
  await buildTestGazetteer(path, `build-${name}`);
  const instance = await openDuckDb(path);
  const g = await instance.connect();
  await loadSpatial(g);
  const box = (w: number, s: number, e: number, n: number) => `ST_MakeEnvelope(${w}, ${s}, ${e}, ${n})`;
  await g.run(`
    INSERT INTO region VALUES
      ('CA-BC-CVRD', 'CAN', 'BC', 'Cowichan Valley', 'bc-abms', '2', 'Cowichan Valley Regional District', ${box(-124, 48.5, -123.5, 49)}),
      ('CA-BC-OKSRD', 'CAN', 'BC', 'Okanagan-Similkameen', 'bc-abms', '3', 'Regional District of Okanagan-Similkameen', ${box(-120, 49, -119, 50)}),
      ('US-WA-53071', 'USA', 'WA', 'Walla Walla', 'census', '53071', 'Walla Walla County', ${box(-119, 46, -118, 47)})`);
  g.closeSync();
  instance.closeSync();
  return path;
}

async function store(): Promise<DuckDBConnection> {
  const { conn } = await createMemoryDb();
  await conn.run(`INSERT INTO person (display_name) VALUES ('Ada Adams')`);
  return conn;
}

const placeOf = async (conn: DuckDBConnection, id: number) =>
  (await rows(
    conn,
    `SELECT s.country, s.state_province, s.county, p.code FROM sample s
     LEFT JOIN sample_atlas sa ON sa.sample_id = s.entity_id LEFT JOIN program p ON p.entity_id = sa.atlas_id
     WHERE s.entity_id = ${id}`,
  ))[0];

describe("a BC sample's county follows its regional district", () => {
  test("is written on printed, settled and old-record samples, county only, and left alone where it must be", async () => {
    const path = await gazetteerWithBc("bc");
    const conn = await store();
    const atlas = { atlas_id: "(SELECT entity_id FROM program WHERE code = 'OBA')" };

    // Printed (an imported specimen is a label on paper), settled, from the old records, stored as the old system spelled it.
    const rdn = await insertCleanSample(conn, { sample_number: "'1'", ...BC, county: "'RDN'", ...settled, ...atlas }, COWICHAN);
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${rdn}, 1)`);
    // An abbreviation the label map knows is written as the district's name too.
    const rdos = await insertCleanSample(conn, { sample_number: "'2'", ...BC, county: "'RDOS'", ...atlas }, OKANAGAN);
    // Recorded as BC, but the point is in Washington: its county, state and atlas stay.
    const washington = await insertCleanSample(conn, { sample_number: "'3'", ...BC, county: "'CxSRD'", ...atlas }, WALLA_WALLA);
    // In no district: the stored county stays.
    const nowhere = await insertCleanSample(conn, { sample_number: "'4'", ...BC, county: "'Skagit'", ...atlas }, NO_DISTRICT);
    // A settled sample (so only the BC rule could write it) whose point may be iNaturalist's random stand-in for an
    // obscured observation, with no trusted point.
    const standIn = await insertCleanSample(conn, { sample_number: "'5'", ...BC, county: "'RDN'", inat_observation_id: "9005", ...settled, ...atlas }, COWICHAN);
    await conn.run(`UPDATE sample_location SET source = 'legacy_import' WHERE sample_id = ${standIn}`);
    await conn.run(
      `INSERT INTO observation_field (inat_id, user_id, user_login, sample_number_raw, specimen_count_raw, observed_on, geoprivacy, viewer_trusted)
       VALUES (9005, 1, 'someone', '5', '1', DATE '${SETTLED_SEASON}-07-14', 'obscured', FALSE)`,
    );
    // Frozen into a run that has not printed: the run holds its label text.
    const frozen = await insertCleanSample(conn, { sample_number: "'6'", ...BC, county: "'RDN'", ...atlas }, COWICHAN);
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${frozen}, 1)`);
    await conn.run(`INSERT INTO print_run (prepared_by) SELECT min(entity_id) FROM person`);
    await conn.run(
      `INSERT INTO printed_label (print_run_id, specimen_id, sheet, cell, location_text, coordinates_text, date_text,
                                  collector_text, method_text, number_text, latitude, longitude, date_start, date_end)
       SELECT (SELECT max(entity_id) FROM print_run), sp.entity_id, 1, 0, 'CAN:BC:RDN', '48.75 -123.7', 'd',
              'c', 'net', 'n', 48.75, -123.7, s.date_start, s.date_end
       FROM specimen sp JOIN sample s ON s.entity_id = sp.sample_id WHERE sp.sample_id = ${frozen}`,
    );
    // An Oregon old record: the rule is for BC, so its county is untouched.
    const oregon = await insertCleanSample(conn, { sample_number: "'7'", county: "'BentonCo'", ...settled, ...atlas }, ALSEA);

    const before = new Map<number, unknown>();
    for (const id of [rdn, rdos, washington, nowhere, standIn, frozen, oregon]) before.set(id, await placeOf(conn, id));

    const r = await deriveAreas(conn, path, { stampCounties: true });
    expect(r.countiesStamped).toBe(2);
    // The county is the gazetteer's name; the country, state and atlas are as they were.
    expect(await placeOf(conn, rdn)).toEqual(["CAN", "BC", "Cowichan Valley", "OBA"]);
    expect(await placeOf(conn, rdos)).toEqual(["CAN", "BC", "Okanagan-Similkameen", "OBA"]);
    for (const id of [washington, nowhere, standIn, frozen, oregon]) expect(await placeOf(conn, id), String(id)).toEqual(before.get(id));
    expect(before.get(rdn)).toEqual(["CAN", "BC", "RDN", "OBA"]);
    // A second run has nothing to change.
    expect((await deriveAreas(conn, path, { stampCounties: true })).countiesStamped).toBe(0);
  });

  test("the change is a history entry credited to the stamp's pass", async () => {
    const path = await gazetteerWithBc("bc-log");
    const conn = await store();
    const id = await insertCleanSample(conn, { sample_number: "'1'", ...BC, county: "'RDN'", ...settled }, COWICHAN);
    const paths = { log: join(dir, "bc-log.csv"), state: join(dir, "bc-state.csv") };
    const reader = duckdbReader(conn);
    await conn.run("INSERT INTO schema_migration (name) VALUES ('0001-a-store-that-was-built.sql')");
    expect((await recordSampleChanges(reader, paths, { source: "reconcile" })).baselined).toBe(true);
    expect((await deriveAreas(conn, path, { stampCounties: true })).countiesStamped).toBe(1);
    expect((await recordSampleChanges(reader, paths, { source: "coordinates" })).baselined).toBe(false);
    const logged = (await readSampleLog(paths.log)).changes;
    expect(logged.map((c) => [c.field, c.old_value, c.new_value, c.source])).toEqual([["county", "RDN", "Cowichan Valley", "coordinates"]]);
    expect(logged[0]?.sample_id).toBe(String(id));
  });

  test("the view names a sample only where its province is BC and its one county is a district", async () => {
    const path = await gazetteerWithBc("bc-view");
    const conn = await store();
    const inDistrict = await insertCleanSample(conn, { sample_number: "'1'", ...BC }, COWICHAN);
    await insertCleanSample(conn, { sample_number: "'2'", ...BC }, WALLA_WALLA);
    await insertCleanSample(conn, { sample_number: "'3'", county: "'BentonCo'" }, ALSEA);
    // Recorded as OR with a point in a BC district: the recorded province decides.
    await insertCleanSample(conn, { sample_number: "'4'" }, COWICHAN);
    await deriveAreas(conn, path);
    expect(await rows(conn, `SELECT sample_id FROM sample_county_follows_district ORDER BY 1`)).toEqual([[inDistrict]]);
  });

  test("the labels read the district's name as the province abbreviates it", () => {
    expect(locationText({ country: "CAN", state_province: "BC", county: "Cowichan Valley", locality: "Duncan" })).toBe("CAN:BC:CVRD Duncan");
    expect(locationText({ country: "CAN", state_province: "BC", county: "Capital", locality: "Victoria" })).toBe("CAN:BC:CAPRD Victoria");
  });
});

describe("the writers of a place refuse a county change on such a sample, and the staff correction accepts a state change", () => {
  async function setup() {
    const { instance, conn } = await createMemoryDb();
    const [[ada]] = (await (await conn.run(`INSERT INTO person (display_name) VALUES ('Ada Adams') RETURNING entity_id`)).getRows()) as [[number]];
    const [[sam]] = (await (await conn.run(`INSERT INTO person (display_name) VALUES ('Sam Staff') RETURNING entity_id`)).getRows()) as [[number]];
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${ada}, 1, 'ada'), (${sam}, 3, 'samstaff')`);
    // From the old records (no observation), recorded as BC with its point in a district: the rule names it.
    const id = await insertCleanSample(conn, { collector_id: String(ada), sample_number: "'B-1'", ...BC, county: "'RDN'", ...settled }, COWICHAN);
    await loadSpatial(conn);
    await conn.run(
      `INSERT INTO area (source, source_id, kind, name, geom, gazetteer_build)
       VALUES ('bc-abms', '2', 'county', 'Cowichan Valley Regional District', ST_MakeEnvelope(-124, 48.5, -123.5, 49), 'test')`,
    );
    await conn.run(`INSERT INTO sample_area (sample_id, area_source, area_source_id) VALUES (${id}, 'bc-abms', '2')`);
    await conn.run(
      `INSERT INTO sample_area_derivation (sample_id, latitude, longitude, gazetteer_build, rule_version, country, state_province, derived_at)
       SELECT sample_id, latitude, longitude, 'test', 1, 'CAN', 'BC', now() FROM sample_location WHERE sample_id = ${id}`,
    );
    const paths = await scratchPaths();
    const deps: CorrectionDeps = {
      db: createKysely(instance),
      conn,
      correctionsPath: paths.correctionsPath,
      sampleOverlayPath: paths.sampleOverlayPath,
      samplePaths: { log: paths.sampleChangesPath, state: paths.sampleStatePath },
      syncJobRunning: () => false,
    };
    const actor = (personId: number, login: string, staff: boolean): Actor => ({ personId, signedInPersonId: personId, login, staff, impersonating: false, via: "api" });
    return { conn, deps, id, collector: actor(ada, "ada", false), staff: actor(sam, "samstaff", true) };
  }

  test("the view names the sample", async () => {
    const s = await setup();
    expect(await rows(s.conn, `SELECT sample_id FROM sample_county_follows_district`)).toEqual([[s.id]]);
  });

  test("the staff correction refuses the county and takes the state", async () => {
    const s = await setup();
    expect(await setSamplePlace(s.deps, s.staff, s.id, { values: { county: "Capital" }, note: "" })).toEqual({ ok: false, refusal: "county_follows_district" });
    expect(await setSamplePlace(s.deps, s.staff, s.id, { values: { state_province: "WA", country: "USA" }, note: "" })).toMatchObject({ ok: true, outcome: "saved" });
    expect((await rows(s.conn, `SELECT county FROM sample WHERE entity_id = ${s.id}`))[0]).toEqual(["RDN"]);
  });

  test("the collector's own edit refuses the county, in a dry run too", async () => {
    const s = await setup();
    const edit = (values: Record<string, string>, dryRun = false) =>
      editSample(s.deps, s.collector, s.id, { values, bases: {}, note: undefined, dryRun, unlistedMethodProblem: (methods) => methods.join(",") });
    expect(await edit({ county: "Capital" })).toEqual({ ok: false, refusal: "county_follows_district" });
    expect(await edit({ county: "Capital" }, true)).toEqual({ ok: false, refusal: "county_follows_district" });
  });

  test("the samples upload predicts the refusal for a county, and not for a state alone", async () => {
    const s = await setup();
    const facts = { id: s.id, number: "B-1", kind: "net" as const, protocol: "net", hasObservation: false, entered: false, methodCode: "net" };
    const file = { country: "CAN", state_province: "BC", county: "Capital" };
    const predict = async (values: Record<string, string>) =>
      (await predictRefusals({ db: s.deps.db, conn: s.conn, messages: en }, facts, [{ unit: "area", values, file }], () => true)).get("area")?.refusal;
    expect(await predict({ county: "Capital" })).toBe(en.record.sample.countyFollowsDistrict);
    expect(await predict({ state_province: "WA" })).toBeNull();
  });
});

describe("the legacy-format export of a BC sample whose county follows its district", { timeout: 120_000 }, () => {
  // Sample 1 of the old-record fixture, whose records aaaa1111, dddd4444 and ffff6666 disagree about the county
  // ('BentonCo' on two, none on the third), so each row would otherwise write its own record's.
  test("writes the sample's county on every row, and the comparison explains the difference with its own kind", async () => {
    const { conn } = await promotedStore("occurrences");
    const [[sample]] = (await rows(conn, `SELECT entity_id FROM sample WHERE sample_number = '1'`)) as [[number]];
    await loadSpatial(conn);
    await conn.run(`UPDATE sample SET state_province = 'BC', country = 'CAN', county = 'Cowichan Valley' WHERE entity_id = ${sample}`);
    await conn.run(
      `INSERT INTO area (source, source_id, kind, name, geom, gazetteer_build)
       VALUES ('bc-abms', '2', 'county', 'Cowichan Valley Regional District', ST_MakeEnvelope(-124, 48.5, -123.5, 49), 'test')`,
    );
    await conn.run(`INSERT INTO sample_area (sample_id, area_source, area_source_id) VALUES (${sample}, 'bc-abms', '2')`);
    await conn.run(
      `INSERT INTO sample_area_derivation (sample_id, latitude, longitude, gazetteer_build, rule_version, country, state_province, derived_at)
       SELECT sample_id, latitude, longitude, 'test', 1, 'CAN', 'BC', now() FROM sample_location WHERE sample_id = ${sample}`,
    );
    expect(await rows(conn, `SELECT sample_id FROM sample_county_follows_district`)).toEqual([[sample]]);

    const out = await mkdtemp(join(tmpdir(), "beeline-bc-export-"));
    const exportPath = join(out, "occurrences.csv");
    await writeLegacyExport(conn, exportPath);
    const exported = await rows(
      conn,
      `SELECT DISTINCT county FROM read_csv('${exportPath}', header = true, all_varchar = true)
       WHERE "fieldNumber" IN (SELECT "fieldNumber" FROM legacy_occurrence WHERE sampleId = '1')`,
    );
    expect(exported).toEqual([["Cowichan Valley"]]);

    const rulings = await readRulings(DEFAULT_RULINGS);
    await compareLegacyExport(conn, exportPath, rulings);
    const ruled = join(out, "ruled.csv");
    await writeDifferences(conn, rulings, ruled);
    const specimens = await rows(conn, `SELECT count(*) FROM specimen WHERE sample_id = ${sample}`);
    const read = `read_csv('${ruled}', header = true, all_varchar = true)`;
    expect(await rows(conn, `SELECT count(DISTINCT field_number) FROM ${read} WHERE "column" = 'county' AND kind = 'bc_district'`)).toEqual(specimens);
    expect(await rows(conn, `SELECT DISTINCT kind, outcome FROM ${read} WHERE kind = 'bc_district'`)).toEqual([["bc_district", "expected"]]);
    // Nothing else about the county is explained by it: a county of another sample keeps its own kind.
    expect(await rows(conn, `SELECT count(*) FROM ${read} WHERE "column" = 'county' AND kind = 'bc_district' AND field_number NOT IN (SELECT field_number FROM specimen WHERE sample_id = ${sample})`)).toEqual([[0n]]);
  });
});
