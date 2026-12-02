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
      `INSERT INTO sample_area_derivation (sample_id, latitude, longitude, gazetteer_build, rule_version, country, state_province, county_inside, derived_at)
       SELECT sample_id, latitude, longitude, 'test', 1, 'CAN', 'BC', TRUE, now() FROM sample_location WHERE sample_id = ${id}`,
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

async function bcExportStore() {
  const { conn } = await promotedStore("occurrences");
    const [[sample]] = (await rows(conn, `SELECT entity_id FROM sample WHERE sample_number = '1'`)) as [[number]];
    await loadSpatial(conn);
    await conn.run(`UPDATE sample SET state_province = 'BC', country = 'CAN', county = 'Cowichan Valley' WHERE entity_id = ${sample}`);
    await conn.run(
      `INSERT INTO area (source, source_id, kind, name, geom, gazetteer_build)
       VALUES ('bc-abms', '2', 'county', 'Cowichan Valley Regional District', ST_MakeEnvelope(-124, 48.5, -123.5, 49), 'test')`,
    );
    await conn.run(`INSERT INTO sample_area (sample_id, area_source, area_source_id) VALUES (${sample}, 'bc-abms', '2')`);
    // Its observation says it was where the imported point is, so that point is not taken for a stand-in.
    await conn.run(
      `INSERT INTO observation_field (inat_id, user_id, user_login, sample_number_raw, specimen_count_raw, observed_on, latitude, longitude)
       SELECT s.inat_observation_id, 1, 'someone', '1', '1', DATE '${SETTLED_SEASON}-07-14', l.latitude, l.longitude
       FROM sample s JOIN sample_location l ON l.sample_id = s.entity_id WHERE s.entity_id = ${sample}
       ON CONFLICT DO NOTHING`,
    );
    await conn.run(
      `INSERT INTO sample_area_derivation (sample_id, latitude, longitude, gazetteer_build, rule_version, country, state_province, county_inside, derived_at)
       SELECT sample_id, latitude, longitude, 'test', 1, 'CAN', 'BC', TRUE, now() FROM sample_location WHERE sample_id = ${sample}`,
    );
    expect(await rows(conn, `SELECT sample_id FROM sample_county_follows_district`)).toEqual([[sample]]);
  return { conn, sample };
}

describe("the legacy-format export of a BC sample whose county follows its district", { timeout: 120_000 }, () => {
  // Sample 1 of the old-record fixture, whose records aaaa1111, dddd4444 and ffff6666 disagree about the county
  // ('BentonCo' on two, none on the third), so each row would otherwise write its own record's.
  test("writes the sample's county on every row, and the comparison explains the difference with its own kind", async () => {
    const { conn, sample } = await bcExportStore();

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

describe("the edges of the rule", () => {
  const standInOf = async (conn: DuckDBConnection, number: string, county = "RDN") => {
    const id = await insertCleanSample(conn, { sample_number: `'${number}'`, ...BC, county: `'${county}'`, inat_observation_id: `900${number}`, ...settled }, COWICHAN);
    await conn.run(`UPDATE sample_location SET source = 'legacy_import' WHERE sample_id = ${id}`);
    return id;
  };
  const observation = (inatId: number, extra: string) =>
    `INSERT INTO observation_field (inat_id, user_id, user_login, sample_number_raw, specimen_count_raw, observed_on, ${extra.split("|")[0]})
     VALUES (${inatId}, 1, 'someone', '1', '1', DATE '${SETTLED_SEASON}-07-14', ${extra.split("|")[1]})`;

  test("a sample that follows its point as well is stamped once and counted once", async () => {
    const path = await gazetteerWithBc("bc-both");
    const conn = await store();
    // Unprinted, in an active season, with an observation: the first rule takes it, and the second must not take it again.
    const id = await insertCleanSample(conn, { sample_number: "'1'", ...BC, county: "'RDN'", inat_observation_id: "9101" }, COWICHAN);
    expect((await deriveAreas(conn, path, { stampCounties: true })).countiesStamped).toBe(1);
    expect(await placeOf(conn, id)).toEqual(["CAN", "BC", "Cowichan Valley", null]);
  });

  test("an imported point is trusted only where the observation's own point agrees with it", async () => {
    const path = await gazetteerWithBc("bc-standin");
    const conn = await store();
    // Obscured, but the observation's true point is known and is this one: stamped.
    const trusted = await standInOf(conn, "1");
    await conn.run(observation(9001, "geoprivacy, private_latitude, private_longitude, viewer_trusted|'obscured', 48.75, -123.70, TRUE"));
    // The observation has not been read at all.
    const unread = await standInOf(conn, "2");
    // The observation's own point is 1.1 km away: whichever is true, the stored county stays.
    const moved = await standInOf(conn, "3");
    await conn.run(observation(9003, "latitude, longitude|48.76, -123.70"));
    const before = new Map<number, unknown>();
    for (const id of [unread, moved]) before.set(id, await placeOf(conn, id));
    expect((await deriveAreas(conn, path, { stampCounties: true })).countiesStamped).toBe(1);
    expect((await placeOf(conn, trusted))?.[2]).toBe("Cowichan Valley");
    for (const id of [unread, moved]) expect(await placeOf(conn, id), String(id)).toEqual(before.get(id));
  });

  test("a point the shore allowance gave its district keeps its stored county", async () => {
    const path = await gazetteerWithBc("bc-shore");
    const conn = await store();
    // About 330 m north of the district's edge, in no outline.
    const id = await insertCleanSample(conn, { sample_number: "'1'", ...BC, county: "'RDN'", ...settled }, { latitude: "49.003", longitude: "-123.70" });
    await deriveAreas(conn, path);
    expect(await rows(conn, `SELECT county_inside FROM sample_area_derivation WHERE sample_id = ${id}`)).toEqual([[false]]);
    expect((await deriveAreas(conn, path, { stampCounties: true })).countiesStamped).toBe(0);
    expect((await placeOf(conn, id))?.[2]).toBe("RDN");
  });

  test("asked about some samples only, the second rule writes those and no others", async () => {
    const path = await gazetteerWithBc("bc-ids");
    const conn = await store();
    const a = await insertCleanSample(conn, { sample_number: "'1'", ...BC, county: "'RDN'", ...settled }, COWICHAN);
    const b = await insertCleanSample(conn, { sample_number: "'2'", ...BC, county: "'RDN'", ...settled }, COWICHAN);
    expect((await deriveAreas(conn, path, { stampSampleIds: [a] })).countiesStamped).toBe(1);
    expect((await placeOf(conn, a))?.[2]).toBe("Cowichan Valley");
    expect((await placeOf(conn, b))?.[2]).toBe("RDN");
  });
});

describe("a save that makes a sample BC, and a collector's edit of the state alone", () => {
  async function setup() {
    const { instance, conn } = await createMemoryDb();
    const [[ada]] = (await (await conn.run(`INSERT INTO person (display_name) VALUES ('Ada Adams') RETURNING entity_id`)).getRows()) as [[number]];
    const [[sam]] = (await (await conn.run(`INSERT INTO person (display_name) VALUES ('Sam Staff') RETURNING entity_id`)).getRows()) as [[number]];
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${ada}, 1, 'ada'), (${sam}, 3, 'samstaff')`);
    await loadSpatial(conn);
    await conn.run(
      `INSERT INTO area (source, source_id, kind, name, geom, gazetteer_build)
       VALUES ('bc-abms', '2', 'county', 'Cowichan Valley Regional District', ST_MakeEnvelope(-124, 48.5, -123.5, 49), 'test')`,
    );
    const place = async (number: string, state: string, country: string) => {
      const id = await insertCleanSample(conn, { collector_id: String(ada), sample_number: `'${number}'`, country: `'${country}'`, state_province: `'${state}'`, county: "'Walla Walla'", ...settled }, COWICHAN);
      await conn.run(`INSERT INTO sample_area (sample_id, area_source, area_source_id) VALUES (${id}, 'bc-abms', '2')`);
      await conn.run(
        `INSERT INTO sample_area_derivation (sample_id, latitude, longitude, gazetteer_build, rule_version, country, state_province, county_inside, derived_at)
         SELECT sample_id, latitude, longitude, 'test', 1, 'CAN', 'BC', TRUE, now() FROM sample_location WHERE sample_id = ${id}`,
      );
      return id;
    };
    // The table promotion would have made, empty: the edit finds no old records behind the sample.
    await conn.run(`CREATE TABLE IF NOT EXISTS legacy_specimen_number (_id TEXT, sample_id INTEGER)`);
    await conn.run(
      `CREATE TABLE IF NOT EXISTS legacy_occurrence (_id TEXT, locality TEXT, country TEXT, "stateProvince" TEXT, county TEXT, "samplingProtocol" TEXT)`,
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
    return { conn, deps, place, collector: actor(ada, "ada", false), staff: actor(sam, "samstaff", true) };
  }

  test("the staff save of BC with a county is refused for the county, on a sample recorded WA", async () => {
    const s = await setup();
    const id = await s.place("W-1", "WA", "USA");
    expect(await rows(s.conn, `SELECT sample_id FROM sample_county_follows_district`)).toEqual([]);
    expect(await setSamplePlace(s.deps, s.staff, id, { values: { state_province: "BC", country: "CAN", county: "Capital" }, note: "" })).toEqual({
      ok: false,
      refusal: "county_follows_district",
    });
    // The state alone is accepted, and the sample then follows its district.
    expect(await setSamplePlace(s.deps, s.staff, id, { values: { state_province: "BC", country: "CAN" }, note: "" })).toMatchObject({ ok: true, outcome: "saved" });
    expect(await rows(s.conn, `SELECT sample_id FROM sample_county_follows_district`)).toEqual([[id]]);
  });

  test("a lower-case province is not BC to the view, so a county saved with it is not refused by this rule", async () => {
    const s = await setup();
    const wa = await s.place("W-3", "WA", "USA");
    const toBc = (values: Record<string, string>) =>
      editSample(s.deps, s.collector, wa, { values, bases: {}, note: undefined, dryRun: true, unlistedMethodProblem: (methods) => methods.join(",") });
    expect(await toBc({ state_province: "bc", county: "Capital" })).toEqual({ ok: false, refusal: "no_staging" });
    expect(await toBc({ state_province: "BC", county: "Capital" })).toEqual({ ok: false, refusal: "county_follows_district" });
  });

  test("the samples upload predicts what the correction will refuse, for the state the file sets", async () => {
    const s = await setup();
    const wa = await s.place("W-4", "WA", "USA");
    const bc = await s.place("B-4", "BC", "CAN");
    const predict = async (id: number, state: string) =>
      (
        await predictRefusals(
          { db: s.deps.db, conn: s.conn, messages: en },
          { id, number: "x", kind: "net", protocol: "net", hasObservation: false, entered: false, methodCode: "net" },
          [{ unit: "area", values: { state_province: state, county: "Capital" }, file: { country: "CAN", state_province: state, county: "Capital" } }],
          () => true,
        )
      ).get("area")?.refusal;
    expect(await predict(wa, "BC")).toBe(en.record.sample.countyFollowsDistrict);
    expect(await predict(bc, "WA")).toBeNull();
  });

  test("a collector's edit of the state alone is not refused for the county", async () => {
    const s = await setup();
    const id = await s.place("B-1", "BC", "CAN");
    const edit = (values: Record<string, string>) =>
      editSample(s.deps, s.collector, id, { values, bases: {}, note: undefined, dryRun: true, unlistedMethodProblem: (methods) => methods.join(",") });
    expect(await edit({ county: "Capital" })).toEqual({ ok: false, refusal: "county_follows_district" });
    // No old records stand behind the fixture, so a state change reaches that check, which a county would not have.
    expect(await edit({ state_province: "WA" })).toEqual({ ok: false, refusal: "no_staging" });
    // The state set to BC with a county, on a sample recorded WA.
    const wa = await s.place("W-2", "WA", "USA");
    const toBc = (values: Record<string, string>) =>
      editSample(s.deps, s.collector, wa, { values, bases: {}, note: undefined, dryRun: true, unlistedMethodProblem: (methods) => methods.join(",") });
    expect(await toBc({ state_province: "BC", county: "Capital" })).toEqual({ ok: false, refusal: "county_follows_district" });
  });
  const exportCounty = async (conn: DuckDBConnection, out: string) => {
    const exportPath = join(out, "occurrences.csv");
    await writeLegacyExport(conn, exportPath);
    return exportPath;
  };
  const kindsOf = async (conn: DuckDBConnection, exportPath: string, out: string) => {
    const rulings = await readRulings(DEFAULT_RULINGS);
    await compareLegacyExport(conn, exportPath, rulings);
    const ruled = join(out, "ruled.csv");
    await writeDifferences(conn, rulings, ruled);
    return rows(conn, `SELECT field_number, kind FROM read_csv('${ruled}', header = true, all_varchar = true) WHERE "column" = 'county'`);
  };

  test("keeps each record's own county where the old records also disagree about the point, and does not call it bc_district", async () => {
    const { conn, sample } = await bcExportStore();
    await conn.run(`UPDATE legacy_occurrence SET "decimalLatitude" = '45.5' WHERE _id = 'ffff6666'`);
    const out = await mkdtemp(join(tmpdir(), "beeline-bc-export-"));
    const exportPath = await exportCounty(conn, out);
    const exported = await rows(
      conn,
      `SELECT DISTINCT county FROM read_csv('${exportPath}', header = true, all_varchar = true)
       WHERE "fieldNumber" IN (SELECT "fieldNumber" FROM legacy_occurrence WHERE sampleId = '1')`,
    );
    expect(exported).not.toContainEqual(["Cowichan Valley"]);
    const kinds = await kindsOf(conn, exportPath, out);
    const fields = (await rows(conn, `SELECT field_number FROM specimen WHERE sample_id = ${sample}`)).map((r) => String(r[0]));
    expect(kinds.filter(([f]) => fields.includes(String(f))).map(([, k]) => k)).not.toContain("bc_district");
  });

  const countiesExported = async (conn: DuckDBConnection, exportPath: string) =>
    rows(
      conn,
      `SELECT DISTINCT county FROM read_csv('${exportPath}', header = true, all_varchar = true)
       WHERE "fieldNumber" IN (SELECT "fieldNumber" FROM legacy_occurrence WHERE sampleId = '1') ORDER BY 1`,
    );

  test("rows that agree on the county and disagree about the point still keep their own county", async () => {
    const { conn } = await bcExportStore();
    await conn.run(`UPDATE legacy_occurrence SET county = 'Capital' WHERE sampleId = '1'`);
    await conn.run(`UPDATE legacy_occurrence SET "decimalLatitude" = '45.5' WHERE _id = 'ffff6666'`);
    const out = await mkdtemp(join(tmpdir(), "beeline-bc-export-"));
    expect(await countiesExported(conn, await exportCounty(conn, out))).toEqual([["Capital"]]);
  });

  test("rows that disagree about the point on a sample whose point is iNaturalist's write the sample's county", async () => {
    const { conn, sample } = await bcExportStore();
    await conn.run(`UPDATE sample_location SET source = 'inat_public' WHERE sample_id = ${sample}`);
    await conn.run(`UPDATE legacy_occurrence SET county = 'Capital' WHERE sampleId = '1'`);
    await conn.run(`UPDATE legacy_occurrence SET "decimalLatitude" = '45.5' WHERE _id = 'ffff6666'`);
    const out = await mkdtemp(join(tmpdir(), "beeline-bc-export-"));
    expect(await countiesExported(conn, await exportCounty(conn, out))).toEqual([["Cowichan Valley"]]);
  });

  test("the same point written two ways is one point, so the sample's county is written", async () => {
    const { conn } = await bcExportStore();
    await conn.run(`UPDATE legacy_occurrence SET "decimalLatitude" = '44.5', "decimalLongitude" = '-123.2' WHERE sampleId = '1'`);
    await conn.run(`UPDATE legacy_occurrence SET "decimalLatitude" = '44.5000', "decimalLongitude" = '-123.20' WHERE _id = 'ffff6666'`);
    await conn.run(`UPDATE legacy_occurrence SET county = 'Capital' WHERE _id = 'ffff6666'`);
    const out = await mkdtemp(join(tmpdir(), "beeline-bc-export-"));
    expect(await countiesExported(conn, await exportCounty(conn, out))).toEqual([["Cowichan Valley"]]);
  });

  test("a county whose exported value is neither the old one nor the sample's is not bc_district", async () => {
    const { conn, sample } = await bcExportStore();
    const out = await mkdtemp(join(tmpdir(), "beeline-bc-export-"));
    const exportPath = await exportCounty(conn, out);
    // The sample's county changes after the file was written, so the file's value is no longer the sample's.
    await conn.run(`UPDATE sample SET county = 'Capital' WHERE entity_id = ${sample}`);
    const fields = (await rows(conn, `SELECT field_number FROM specimen WHERE sample_id = ${sample}`)).map((r) => String(r[0]));
    const kinds = (await kindsOf(conn, exportPath, out)).filter(([f]) => fields.includes(String(f))).map(([, k]) => k);
    expect(kinds.length).toBeGreaterThan(0);
    expect(kinds).not.toContain("bc_district");
  });
});
