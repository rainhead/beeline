import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { mkdtemp, readdir, readlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { readFile } from "node:fs/promises";
import { createMemoryDb, insertCleanSample, rows } from "./helpers.js";
import { tinyTiff } from "./tiff.js";
import { clearTileHashCache, deriveElevations, readTuning, tileHashStats, tileKeyFor } from "../src/derive-elevation.js";
import { deriveForObserver } from "../src/app/inat-check.js";
import { fromArrayBuffer } from "geotiff";
import { glo30Url, neededTileKeys, srtmUrl } from "../src/fetch-dem.js";

let conn: DuckDBConnection;
let demDir: string;
let sampleNumber = 0;

/** Each sample needs its own number; location values are SQL literals. */
const gapAt = (latitude: string, longitude: string) =>
  insertCleanSample(
    conn,
    { sample_number: `'${String(++sampleNumber)}'` },
    { latitude, longitude, elevation_m: "NULL" },
  );

// A store of its own per test: derivation writes elevations, sources and
// refusals, and a test must not depend on what another left behind. The tile
// directory is only read, so it is built once.
beforeEach(async () => {
  ({ conn } = await createMemoryDb());
  await conn.run("INSERT INTO person (display_name) VALUES ('Ada Collector')");
});

beforeAll(async () => {
  demDir = await mkdtemp(join(tmpdir(), "beeline-dem-"));

  // n44_w124, SRTM only: 10×10, cell value = row*100 + column, except one
  // void cell at (row 8, col 9) — value -32767.
  const srtm = new Int16Array(100);
  for (let r = 0; r < 10; r++) for (let c = 0; c < 10; c++) srtm[c + 10 * r] = r * 100 + c;
  srtm[9 + 10 * 8] = -32767;
  await writeFile(join(demDir, "n44_w124_1arc_v3.tif"), tinyTiff(srtm, 10, 10));

  // n45_w124 in both datasets, with values that tell them apart.
  await writeFile(join(demDir, "n45_w124_1arc_v3.tif"), tinyTiff(new Int16Array(4).fill(111), 2, 2));
  await writeFile(join(demDir, "n45_w124_glo30.tif"), tinyTiff(new Float32Array(4).fill(222), 2, 2));

  // n60_w136, GLO-30 only. Deliberately not square: north of 50°N GLO-30
  // thins its longitude sampling, so the lookup must use the tile's own
  // dimensions rather than assume a square grid.
  const glo = new Float32Array(72);
  for (let r = 0; r < 12; r++) for (let c = 0; c < 6; c++) glo[c + 6 * r] = r * 100 + c + 0.6;
  glo[5 + 6 * 2] = NaN; // a float no-data cell no comparison would catch
  await writeFile(join(demDir, "n60_w136_glo30.tif"), tinyTiff(glo, 6, 12));
});

describe("elevation derivation", () => {
  test("tile keys floor toward the covering tile, boundary and hemispheres included", () => {
    expect(tileKeyFor(44.5646, -123.262)).toBe("n44_w124");
    expect(tileKeyFor(44.0, -124.0)).toBe("n44_w124");
    expect(tileKeyFor(48.14, -118.99)).toBe("n48_w119");
    expect(tileKeyFor(-38.65, 176.08)).toBe("s39_e176");
    // Both archives zero-pad; an unpadded n5 is simply not a tile they have.
    expect(tileKeyFor(5.2, 36.4)).toBe("n05_e036");
    expect(tileKeyFor(-0.5, -0.5)).toBe("s01_w001");
  });

  test("SRTM object names key off the same corner the tile key does", () => {
    expect(srtmUrl("n44_w123")).toContain("/N44W123.tif");
    expect(srtmUrl("s39_e176")).toContain("/S39E176.tif");
    // The padding is the archive's, not ours to trim: N05E036, never N5E36.
    expect(srtmUrl("n05_e036")).toContain("/N05E036.tif");
  });

  test("GLO-30 object names key off the same corner the tile key does", () => {
    expect(glo30Url("n60_w136")).toContain("Copernicus_DSM_COG_10_N60_00_W136_00_DEM.tif");
    expect(glo30Url("s39_e176")).toContain("Copernicus_DSM_COG_10_S39_00_E176_00_DEM.tif");
  });

  test("fills gaps by nearest pixel, skips voids, reports missing tiles, reuses one source", async () => {
    // lat .55 → row 4; lon frac .15 → col 1 → value 401.
    const filled = await gapAt("44.55", "-123.85");
    // void cell: lat .19 → row 8; lon frac .95 → col 9.
    const voided = await gapAt("44.19", "-123.05");
    // no dataset has n29_w096.
    const missing = await gapAt("29.5", "-95.5");

    const result = await deriveElevations(conn, demDir);
    expect(result).toEqual({ gaps: 3, filled: 1, voids: 1, refused: 0, missingTiles: ["n29_w096"] });

    const state = await rows(
      conn,
      `SELECT loc.sample_id, loc.elevation_m, src.file_name
       FROM sample_location loc
       LEFT JOIN elevation_source src ON src.entity_id = loc.elevation_source_id
       WHERE loc.sample_id IN (${filled}, ${voided}, ${missing})
       ORDER BY loc.sample_id`,
    );
    expect(state).toEqual([
      [filled, 401, "n44_w124_1arc_v3.tif"],
      [voided, null, null],
      [missing, null, null],
    ]);

    // Idempotent: the remaining gaps are the void and the missing-tile row;
    // nothing fills twice and the tile's source row is not duplicated.
    const again = await deriveElevations(conn, demDir);
    expect(again).toMatchObject({ gaps: 2, filled: 0 });
    const [[sources]] = (await rows(
      conn,
      "SELECT count(*) FROM elevation_source WHERE file_name = 'n44_w124_1arc_v3.tif'",
    )) as [[unknown]];
    expect(sources).toBe(1n);
  });

  test("falls back to GLO-30 where SRTM has no tile, and records it as its own source", async () => {
    // lat .5 → row 12 - 6 - 1 = 5; lon frac .5 → col 3 → 503.6, rounded.
    const yukon = await gapAt("60.5", "-135.5");
    await deriveElevations(conn, demDir);

    expect(
      await rows(
        conn,
        `SELECT loc.elevation_m, src.file_name, src.description
         FROM sample_location loc JOIN elevation_source src ON src.entity_id = loc.elevation_source_id
         WHERE loc.sample_id = ${yukon}`,
      ),
    ).toEqual([[504, "n60_w136_glo30.tif", "Copernicus DEM GLO-30, nearest pixel"]]);
  });

  test("a NaN sample is a void, not an elevation", async () => {
    // Settle everything fillable first, so the counts below are this row's
    // doing rather than a void an earlier test left lying around.
    const before = await deriveElevations(conn, demDir);
    // The NaN cell: lat .8 → row 2; lon frac .9 → col 5.
    const nan = await gapAt("60.8", "-135.1");
    const after = await deriveElevations(conn, demDir);
    expect(after).toMatchObject({ voids: before.voids + 1, filled: 0 });
    expect(
      await rows(conn, `SELECT elevation_m FROM sample_location WHERE sample_id = ${nan}`),
    ).toEqual([[null]]);
  });

  test("a moved coordinate re-derives without anyone clearing the elevation", async () => {
    // The bug this guards: elevation_m is a statement about a point, and for
    // one release the only thing keeping it true was that each coordinate
    // writer remembered to null it (beeline-x5c). Here nothing does.
    const moved = await gapAt("44.55", "-123.85");
    await deriveElevations(conn, demDir);
    expect(
      await rows(conn, `SELECT elevation_m FROM sample_location WHERE sample_id = ${moved}`),
    ).toEqual([[401]]);

    // Shove it four rows south, leaving the elevation exactly where it was.
    await conn.run(`UPDATE sample_location SET latitude = 44.95 WHERE sample_id = ${moved}`);
    expect(
      await rows(conn, `SELECT sample_id FROM sample_elevation_stale WHERE sample_id = ${moved}`),
    ).toEqual([[moved]]);

    // lat .95 → row 0; lon frac .15 → col 1 → 1.
    await deriveElevations(conn, demDir);
    expect(
      await rows(
        conn,
        `SELECT elevation_m, elevation_latitude FROM sample_location WHERE sample_id = ${moved}`,
      ),
    ).toEqual([[1, 44.95]]);
    expect(await rows(conn, "SELECT sample_id FROM sample_elevation_stale")).toEqual([]);
  });

  test("a coordinate that only rounds differently is not stale", async () => {
    const nudged = await gapAt("44.55", "-123.85");
    await deriveElevations(conn, demDir);
    // Under the 5e-5 tolerance: the same DEM pixel, so re-reading it would
    // change nothing and 383k legacy rows should not re-derive on a reload.
    await conn.run(`UPDATE sample_location SET latitude = 44.550_02 WHERE sample_id = ${nudged}`);
    expect(
      await rows(conn, `SELECT sample_id FROM sample_elevation_stale WHERE sample_id = ${nudged}`),
    ).toEqual([]);
    expect(await deriveElevations(conn, demDir)).toMatchObject({ filled: 0 });
  });

  test("an elevation with no point behind it is pending on a store that has no CHECK", async () => {
    // Migration 0012 adds elevation_latitude/longitude and cannot add the
    // CHECK pairing them with elevation_m, because DuckDB has no ALTER TABLE
    // ADD CONSTRAINT (ADR 0006) — so it nominates these views as what keeps a
    // deployed store honest instead. They only do that if a row with an
    // elevation and no point is visible to them: `abs(NULL - latitude) >
    // 5e-5` is NULL, which is neither stale nor pending, and the hole would
    // be exactly on the stores that lack the CHECK.
    //
    // So the views are exercised here against the real schema/170 text on a
    // table built without the constraints, which is the shape a migrated
    // store actually has and the shape a fresh build cannot reproduce.
    const bare = await (await DuckDBInstance.create(":memory:")).connect();
    await bare.run(`CREATE TABLE sample_location (
      sample_id INTEGER PRIMARY KEY, latitude DOUBLE, longitude DOUBLE,
      coordinate_uncertainty_m INTEGER,
      elevation_m INTEGER, elevation_source_id INTEGER,
      elevation_latitude DOUBLE, elevation_longitude DOUBLE)`);
    await bare.run(await readFile("schema/170_views_elevation.sql", "utf8"));
    await bare.run(`INSERT INTO sample_location VALUES
      (1, 44.5, -123.2, 30,   72, 1, NULL, NULL),   -- elevation, no point
      (2, 44.9, -123.2, 30,   72, 1, 44.5, -123.2), -- point it moved away from
      (3, 44.5, -123.2, 30,   72, 1, 44.5, -123.2), -- settled
      (4, 44.5, -123.2, 30, NULL, NULL, NULL, NULL)`); // never derived

    expect(await rows(bare, "SELECT sample_id FROM sample_elevation_stale ORDER BY 1")).toEqual([[1], [2]]);
    expect(await rows(bare, "SELECT sample_id FROM sample_elevation_pending ORDER BY 1")).toEqual([
      [1], [2], [4],
    ]);
  });

  test("a coordinate too vague to place is refused, not left as a standing gap", async () => {
    // A DEM lookup answers whatever you hand it: the corpus's worst is a
    // 2,979 km uncertainty carrying a confident 260 m, and an elevation on a
    // printed label is permanent (beeline-6vc). Refused rows leave the
    // pending set entirely rather than being re-attempted every night, so the
    // gap count stays the work that can actually be done — and they are
    // counted separately so the shrinkage is not mistaken for progress.
    const vague = await insertCleanSample(
      conn,
      { sample_number: `'${String(++sampleNumber)}'` },
      { latitude: "44.55", longitude: "-123.85", elevation_m: "NULL", coordinate_uncertainty_m: "5000" },
    );
    const result = await deriveElevations(conn, demDir);
    expect(result.refused).toBe(1);
    expect(
      await rows(conn, `SELECT sample_id FROM sample_elevation_pending WHERE sample_id = ${vague}`),
    ).toEqual([]);
    expect(
      await rows(conn, `SELECT elevation_m FROM sample_location WHERE sample_id = ${vague}`),
    ).toEqual([[null]]);

    // An unstated uncertainty is not the same claim as a vague one: legacy
    // records carry none, and treating absent as unbounded would be a much
    // larger decision than this one.
    const unstated = await insertCleanSample(
      conn,
      { sample_number: `'${String(++sampleNumber)}'` },
      { latitude: "44.55", longitude: "-123.85", elevation_m: "NULL", coordinate_uncertainty_m: "NULL" },
    );
    await deriveElevations(conn, demDir);
    expect(
      await rows(conn, `SELECT elevation_m FROM sample_location WHERE sample_id = ${unstated}`),
    ).toEqual([[401]]);
  });

  test("an elevation already sitting on a vague coordinate is named, not removed", async () => {
    // Every one in the store is a legacy_import value, and 316 of them sit on
    // records that still print. Naming them is this change; removing them is
    // a separate decision with those labels behind it.
    const legacy = await insertCleanSample(
      conn,
      { sample_number: `'${String(++sampleNumber)}'` },
      { latitude: "44.55", longitude: "-123.85", elevation_m: "72", coordinate_uncertainty_m: "5000" },
    );
    expect(
      await rows(conn, `SELECT elevation_m FROM sample_elevation_unsupportable WHERE sample_id = ${legacy}`),
    ).toEqual([[72]]);
    await deriveElevations(conn, demDir);
    expect(
      await rows(conn, `SELECT elevation_m FROM sample_location WHERE sample_id = ${legacy}`),
    ).toEqual([[72]]);
  });

  test("SRTM wins where both datasets have the tile", async () => {
    const both = await gapAt("45.5", "-123.5");
    await deriveElevations(conn, demDir);
    expect(
      await rows(
        conn,
        `SELECT loc.elevation_m, src.file_name FROM sample_location loc
         JOIN elevation_source src ON src.entity_id = loc.elevation_source_id
         WHERE loc.sample_id = ${both}`,
      ),
    ).toEqual([[111, "n45_w124_1arc_v3.tif"]]);
  });
});

describe("neededTileKeys (beeline-67x)", () => {
  test("the fetch set is exactly what derivation will read: a coordinate too vague to place wants no tile", async () => {
    const { conn } = await createMemoryDb();
    await conn.run("INSERT INTO person (display_name) VALUES ('Ada Collector')");
    // A real gap, and beside it the dev store's ocean tile: one sample whose
    // obscured coordinate carries 1,196 km of uncertainty. Derivation refuses
    // it (elevation_derivation_limit), so fetching s08_w122 for it was a
    // download nothing would read and an entry on the unavailable list that
    // was not a real gap.
    await insertCleanSample(conn, {}, { latitude: "44.55", longitude: "-123.85", elevation_m: "NULL" });
    await insertCleanSample(conn, { sample_number: "'2'" }, {
      latitude: "-7.5",
      longitude: "-121.5",
      elevation_m: "NULL",
      coordinate_uncertainty_m: "1196000",
    });
    // And a sample already derived, which wants nothing either.
    await insertCleanSample(conn, { sample_number: "'3'" }, { latitude: "29.5", longitude: "-95.5" });
    expect(await neededTileKeys(conn)).toEqual(["n44_w124"]);
  });
});

describe("reading one pixel of a tile (beeline-j5kx)", () => {
  /** What the whole-raster read gave before: decode everything, index it. */
  async function wholeRasterElevation(file: string, latitude: number, longitude: number): Promise<number | null> {
    const bytes = await readFile(file);
    const buffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buffer).set(bytes);
    const image = await (await fromArrayBuffer(buffer)).getImage();
    const rasters = await image.readRasters();
    const { width, height } = rasters;
    const row = height - Math.floor((latitude - Math.floor(latitude)) * height) - 1;
    const column = Math.floor((longitude - Math.floor(longitude)) * width);
    const value = (rasters[0] as ArrayLike<number>)[column + width * row];
    if (value === undefined || !Number.isFinite(value) || value < -10) return null;
    return Math.round(value);
  }

  test.each([
    ["one pixel at a time", Infinity],
    ["decoding the tile once", 0],
  ])("gives the same elevations as decoding the whole raster, %s, at the edges and across the tile", async (_name, above) => {
    const saved = readTuning.wholeRasterAbove;
    readTuning.wholeRasterAbove = above;
    try {
    const dir = await mkdtemp(join(tmpdir(), "beeline-dem-window-"));
    // A tall SRTM-style tile and a wide GLO-30-style float tile, neither
    // square, every cell distinct.
    const srtm = new Int16Array(7 * 5);
    srtm.forEach((_, i) => (srtm[i] = i * 3 + 1));
    await writeFile(join(dir, "n40_w100_1arc_v3.tif"), tinyTiff(srtm, 7, 5));
    const glo = new Float32Array(6 * 12);
    glo.forEach((_, i) => (glo[i] = i * 7 + 0.4));
    await writeFile(join(dir, "n61_w100_glo30.tif"), tinyTiff(glo, 6, 12));

    const points: Array<[number, number]> = [];
    for (const [tileLat, tileLon] of [
      [40, -100],
      [61, -100],
    ] as const) {
      // lat frac 0 is the last row, .9999 row 0; lon frac 0 column 0, .9999 the last column.
      for (const latFrac of [0, 0.0001, 0.3, 0.5, 0.77, 0.9999]) {
        for (const lonFrac of [0, 0.0001, 0.41, 0.5, 0.93, 0.9999]) {
          points.push([tileLat + latFrac, tileLon + lonFrac]);
        }
      }
    }
    const ids: number[] = [];
    for (const [latitude, longitude] of points) ids.push(await gapAt(String(latitude), String(longitude)));

    await deriveElevations(conn, dir);
    const stored = new Map(
      (await rows(conn, `SELECT sample_id, elevation_m FROM sample_location WHERE sample_id IN (${ids.join(",")})`)).map(
        (r) => [r[0] as number, r[1] as number | null],
      ),
    );
    for (const [i, [latitude, longitude]] of points.entries()) {
      const file = join(dir, latitude < 50 ? "n40_w100_1arc_v3.tif" : "n61_w100_glo30.tif");
      expect(stored.get(ids[i]!), `${latitude}, ${longitude}`).toBe(await wholeRasterElevation(file, latitude, longitude));
    }
    expect(points.length).toBe(72);
      } finally {
      readTuning.wholeRasterAbove = saved;
    }
  });

  test("hashes a tile file once per process, and again when the file changes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "beeline-dem-hash-"));
    const file = join(dir, "n44_w124_1arc_v3.tif");
    await writeFile(file, tinyTiff(new Int16Array(100).fill(50), 10, 10));
    clearTileHashCache();
    const start = tileHashStats.reads;

    await gapAt("44.55", "-123.85");
    await deriveElevations(conn, dir);
    expect(tileHashStats.reads).toBe(start + 1);

    await gapAt("44.65", "-123.75");
    await deriveElevations(conn, dir);
    expect(tileHashStats.reads).toBe(start + 1);

    // A different file under the same name (different size) is hashed again,
    // and recorded as a source of its own.
    await writeFile(file, tinyTiff(new Int16Array(400).fill(60), 20, 20));
    await gapAt("44.75", "-123.65");
    await deriveElevations(conn, dir);
    expect(tileHashStats.reads).toBe(start + 2);
    expect(
      await rows(conn, "SELECT count(*) FROM elevation_source WHERE file_name = 'n44_w124_1arc_v3.tif'"),
    ).toEqual([[2n]]);
  });

  test("a file that is not a TIFF fails the derivation and leaves no descriptor open", async () => {
    const dir = await mkdtemp(join(tmpdir(), "beeline-dem-bad-"));
    const file = join(dir, "n44_w124_1arc_v3.tif");
    await writeFile(file, Buffer.from("this is not a TIFF header, only text"));
    await gapAt("44.55", "-123.85");
    const openOnFile = async () => {
      let count = 0;
      for (const fd of await readdir("/proc/self/fd")) {
        if ((await readlink(`/proc/self/fd/${fd}`).catch(() => "")) === file) count += 1;
      }
      return count;
    };
    expect(await openOnFile()).toBe(0);
    for (let attempt = 0; attempt < 5; attempt++) {
      await expect(deriveElevations(conn, dir)).rejects.toThrow();
    }
    expect(await openOnFile()).toBe(0);
  });

  test("a staff write that names its sample derives that sample's elevation only", async () => {
    const mine = await gapAt("44.55", "-123.85");
    const other = await gapAt("44.65", "-123.75");
    await deriveForObserver(conn, { observerUserId: null, demDir, stampSampleIds: [mine], logTag: "test" });
    expect(await rows(conn, `SELECT sample_id, elevation_m FROM sample_location WHERE sample_id IN (${mine}, ${other}) ORDER BY sample_id`)).toEqual([
      [mine, 401],
      [other, null],
    ]);
    // Unnarrowed (the observer's check, the nightly), the other is read too.
    await deriveForObserver(conn, { observerUserId: null, demDir, logTag: "test" });
    expect(await rows(conn, `SELECT elevation_m FROM sample_location WHERE sample_id = ${other}`)).toEqual([[302]]);
  });
});
