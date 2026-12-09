import { DuckDBConnection } from "@duckdb/node-api";
import { openDuckDb } from "./db.js";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { access, open, stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { GeoTIFF } from "geotiff";

/**
 * Derive missing elevations for believed-true coordinates (beeline-bqz).
 * Fills the sample_location rows sample_elevation_pending names — never
 * derived, or derived from a point the coordinates have since moved away
 * from (schema/170, beeline-x5c) — from DEM GeoTIFF
 * tiles in data/dem/ — SRTM 1-arc-second first, so re-derived values stay
 * comparable with the legacy ones, falling back to Copernicus GLO-30 where
 * the SRTM archive has no tile (beeline-zjd). Each tile used gets one
 * elevation_source row (file name + sha256 + which dataset it is), reused
 * across runs; the CHECK on sample_location guarantees no elevation lands
 * without it, and a second CHECK guarantees it never lands without the
 * coordinates it was read at. Idempotent: a settled row is not pending, so a
 * re-run is a no-op — and a coordinate that moved schedules its own
 * re-derivation without any writer having to remember to clear anything.
 * Values < -10 are DEM voids (reference rule) and stay NULL.
 *
 * A coordinate too vague to deserve an elevation is never a gap at all: the
 * pending view drops it, so it cannot sit in the backlog forever being
 * re-attempted. Those are counted separately and reported (beeline-6vc).
 */

export interface ElevationResult {
  gaps: number;
  filled: number;
  voids: number;
  /** Coordinates too vague to deserve an elevation (schema/170). Reported so
   * a shrinking gap count is not read as work quietly going undone. */
  refused: number;
  /** Tile keys (n44_w124) no dataset in data/dem covers — those gaps stay NULL. */
  missingTiles: string[];
}

/** A DEM we read tiles from: how its files are named, and how an
 * elevation_source row describes them. Both datasets are 1°×1° tiles on the
 * same key, so a tile key resolves in either. */
export interface DemDataset {
  suffix: string;
  description: string;
}

export const SRTM: DemDataset = {
  suffix: "_1arc_v3.tif",
  description: "SRTM 1 Arc-Second Global v3, nearest pixel",
};

/** Fallback for tiles outside the legacy archive, including north of 60°N
 * where SRTM simply stops. GLO-30 thins its longitude sampling toward the
 * poles (3600 px wide below 50°, then 2400, then 1800), which the lookup
 * below already accommodates by reading each tile's own raster dimensions. */
export const GLO30: DemDataset = {
  suffix: "_glo30.tif",
  description: "Copernicus DEM GLO-30, nearest pixel",
};

/** Preference order: SRTM is what the existing rows were derived from. */
export const DEM_DATASETS: DemDataset[] = [SRTM, GLO30];

/** DEM tile key for a coordinate: n{floor(lat)}_w{-floor(lon)}, the
 * southwest corner both datasets name their tiles by. Floor (not truncation)
 * so an exact boundary like -124.0 maps to the tile whose pixel grid the
 * lookup math actually indexes into. Degrees are zero-padded to the width
 * each archive uses — 2 for latitude, 3 for longitude — so a coordinate
 * within 10° of the equator asks for n05, not the n5 that simply 404s. */
export function tileKeyFor(latitude: number, longitude: number): string {
  const lat = Math.floor(latitude);
  const lon = Math.floor(longitude);
  const ns = `${lat < 0 ? "s" : "n"}${String(Math.abs(lat)).padStart(2, "0")}`;
  const ew = `${lon < 0 ? "w" : "e"}${String(Math.abs(lon)).padStart(3, "0")}`;
  return `${ns}_${ew}`;
}

/** A dataset's file name for a tile key — the same name the legacy archive
 * uses and the name it lands under in demDir. */
export function tileFileName(key: string, dataset: DemDataset): string {
  return `${key}${dataset.suffix}`;
}

/** The tile on disk for this key — which dataset holds it and under what
 * file name — or null if no dataset does. */
export async function locateTile(
  demDir: string,
  key: string,
): Promise<{ dataset: DemDataset; fileName: string } | null> {
  for (const dataset of DEM_DATASETS) {
    const fileName = tileFileName(key, dataset);
    try {
      await access(`${demDir}/${fileName}`);
      return { dataset, fileName };
    } catch {
      // next dataset
    }
  }
  return null;
}

/**
 * `sampleIds` narrows the work to those samples (a print run reads again only
 * the ones it is about to print, beeline-trl9); absent, every pending sample
 * is read, as the nightly and the observer's "Check iNaturalist now" do. A
 * staff coordinates write names its own sample, so it reads one pixel of one
 * tile and nothing else.
 */
export async function deriveElevations(
  conn: DuckDBConnection,
  demDir = "data/dem",
  sampleIds?: readonly number[],
): Promise<ElevationResult> {
  const only = sampleIds === undefined ? null : new Set(sampleIds.map(Number));
  const gaps = (
    (await (await conn.run(`SELECT sample_id, latitude, longitude FROM sample_elevation_pending`)).getRows()) as Array<
      [number, number, number]
    >
  ).filter((row) => only === null || only.has(Number(row[0])));

  const byTile = new Map<string, Array<[number, number, number]>>();
  for (const row of gaps) {
    const key = tileKeyFor(row[1], row[2]);
    if (!byTile.has(key)) byTile.set(key, []);
    byTile.get(key)!.push(row);
  }

  const [[refused]] = (await (
    await conn.run(
      `SELECT count(*) FROM sample_location
        WHERE elevation_m IS NULL
          AND coordinate_uncertainty_m >
              (SELECT coordinate_uncertainty_m FROM elevation_derivation_limit)`,
    )
  ).getRows()) as [[bigint]];
  const result: ElevationResult = {
    gaps: gaps.length,
    filled: 0,
    voids: 0,
    refused: Number(refused),
    missingTiles: [],
  };
  await conn.run("BEGIN TRANSACTION");
  try {
    for (const [key, rows] of byTile) {
      const found = await locateTile(demDir, key);
      if (found === null) {
        result.missingTiles.push(key);
        continue;
      }
      const { dataset, fileName } = found;
      const path = `${demDir}/${fileName}`;
      const hash = await tileHash(path);
      const sourceId = await findOrCreateSource(conn, fileName, hash, dataset.description);
      // A file-backed reader fetches byte ranges, so each sample costs one
      // pixel's strip or tile and the 14-20 MB raster is never decoded whole.
      // Opened here, not by geotiff's fromFile, so the handle is closed even when the header does not parse.
      const handle = await open(path, "r");
      try {
        const tiff = await GeoTIFF.fromSource(fileHandleSource(handle, (await handle.stat()).size));
        const image = await tiff.getImage();
        const width = image.getWidth();
        const height = image.getHeight();
        // Past this many samples on one tile, decoding it once is cheaper than a read each.
        const whole =
          rows.length > readTuning.wholeRasterAbove ? ((await image.readRasters())[0] as ArrayLike<number>) : null;
        for (const [sampleId, latitude, longitude] of rows) {
          const { row, column } = pixelOf(latitude, longitude, width, height);
          let elevation: number | undefined;
          if (whole !== null) elevation = whole[column + width * row];
          else if (column >= 0 && column < width && row >= 0 && row < height) {
            const window = (await image.readRasters({ window: [column, row, column + 1, row + 1] })) as ArrayLike<
              ArrayLike<number>
            >;
            elevation = window[0]?.[0];
          }
          // GLO-30 samples are floats, so a no-data cell can also arrive as NaN,
          // which no comparison would catch.
          if (elevation === undefined || !Number.isFinite(elevation) || elevation < -10) {
            result.voids += 1;
            continue;
          }
          // The coordinates go down with the elevation, not the ones the row
          // happens to hold when someone next reads it: those are the same
          // today and the whole point of the column tomorrow.
          await conn.run(
            `UPDATE sample_location
              SET elevation_m = $1, elevation_source_id = $2,
                  elevation_latitude = $3, elevation_longitude = $4
            WHERE sample_id = $5`,
            [Math.round(elevation), sourceId, latitude, longitude, sampleId],
          );
          result.filled += 1;
        }
      } finally {
        await handle.close();
      }
    }
    await conn.run("COMMIT");
    result.missingTiles.sort();
    return result;
  } catch (err) {
    await conn.run("ROLLBACK");
    throw err;
  }
}

/** A geotiff source that reads byte ranges from a file handle the caller owns, so closing it is a no-op. */
function fileHandleSource(handle: FileHandle, size: number) {
  const read = async ({ offset, length }: { offset: number; length: number }): Promise<ArrayBuffer> => {
    const bytes = new Uint8Array(length);
    const { bytesRead } = await handle.read(bytes, 0, length, offset);
    return bytes.buffer.slice(0, bytesRead) as ArrayBuffer;
  };
  return {
    fetch: (slices: Array<{ offset: number; length: number }>) => Promise.all(slices.map(read)),
    async fetchSlice(slice: { offset: number; length: number }) {
      return { ...slice, data: await read(slice) };
    },
    get fileSize() {
      return size;
    },
    async close() {},
  };
}

/** Reference semantics: nearest pixel by floor, rows from the bottom.
 * Deliberately the legacy ElevationService's arithmetic, so re-derived
 * SRTM values stay comparable with the ones it produced. Both datasets
 * are point-registered, but GLO-30 spans the degree in 3600 rows where
 * SRTM uses 3601, so on a GLO-30 tile this lands one row (~30 m) north
 * of centre — immaterial for an elevation, and not worth two dialects
 * of the same lookup. */
function pixelOf(latitude: number, longitude: number, width: number, height: number): { row: number; column: number } {
  return {
    row: height - Math.floor((latitude - Math.floor(latitude)) * height) - 1,
    column: Math.floor((longitude - Math.floor(longitude)) * width),
  };
}

/** A tile with more pending samples than `wholeRasterAbove` is decoded once;
 * fewer are read one pixel at a time. Measured on a 3601x3601 SRTM tile
 * (512-pixel blocks): a whole decode 480 ms, a one-pixel read 3.8 ms, so the
 * two cost the same at about 125 samples. Exported so a test can force a path. */
export const readTuning = { wholeRasterAbove: 100 };

/** The sha256 of each tile file, by path, size and modification time, so a
 * tile is read through a hash once per process and again only if it changed.
 * `reads` counts the files actually hashed (for the tests). */
const tileHashes = new Map<string, string>();
export const tileHashStats = { reads: 0 };
export function clearTileHashCache(): void {
  tileHashes.clear();
}

async function tileHash(path: string): Promise<string> {
  const { size, mtimeMs } = await stat(path);
  const cacheKey = `${path}\0${size}\0${mtimeMs}`;
  const known = tileHashes.get(cacheKey);
  if (known !== undefined) return known;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  tileHashStats.reads += 1;
  const digest = hash.digest("hex");
  tileHashes.set(cacheKey, digest);
  return digest;
}

async function findOrCreateSource(
  conn: DuckDBConnection,
  fileName: string,
  fileHash: string,
  description: string,
): Promise<number> {
  const existing = (await (
    await conn.run(`SELECT entity_id FROM elevation_source WHERE file_name = $1 AND file_hash = $2`, [
      fileName,
      fileHash,
    ])
  ).getRows()) as Array<[number]>;
  if (existing[0]) return Number(existing[0][0]);
  const [[id]] = (await (
    await conn.run(
      `INSERT INTO elevation_source (description, file_name, file_hash)
       VALUES ($1, $2, $3) RETURNING entity_id`,
      [description, fileName, fileHash],
    )
  ).getRows()) as [[number]];
  return Number(id);
}

// CLI: pnpm elevation:derive [db] [demDir]
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const dbPath = process.argv[2] ?? "beeline.duckdb";
  const instance = await openDuckDb(dbPath);
  const conn = await instance.connect();
  const result = await deriveElevations(conn, process.argv[3] ?? "data/dem");
  conn.closeSync();
  console.log(JSON.stringify(result, null, 2));
}
