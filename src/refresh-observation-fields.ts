import type { DuckDBConnection } from "@duckdb/node-api";

/**
 * Refreshing `observation_field` — the stored form of the projection
 * `observation_current_fields` defines (schema/060, schema/105).
 *
 * Shredding the JSON is expensive and its input is not, and three QC rules
 * read it — which is why the whole `qc_finding` union cost ~670 ms and the
 * flagship page, both listings, printability and the record pages each paid
 * it once. Storing the shred takes the union to ~205 ms (beeline-2c3.36).
 *
 * It is expensive in memory as well as time, and that is what to watch when
 * changing the view: a refresh reads every observation, not one night's. On
 * the production store of 2026-11-07 (65,939 observations) the refresh raised
 * the process's peak memory by about 1.1 GB, most of it outside DuckDB's
 * memory_limit, because the view parsed each load once per field it read.
 * It now parses each load once and adds about 120 MB in 0.3 s (beeline-dmoi;
 * schema/105 has the measurements).
 *
 * The rule, in three parts that are not the same rule twice:
 *
 * 1. Whatever changes `observation_load` (today only a sync run,
 *    src/sync-inat.ts) refreshes this in the same transaction, and the
 *    places fetch refreshes in each batch that caches a place the place and
 *    locality read. That is what makes "the loads and their shredded form
 *    agree" true at every commit boundary, which is in turn what lets
 *    `observation_field_stale` (schema/105) be a real alarm rather than
 *    something that cries wolf for the minutes between a sync and a
 *    promotion.
 * 2. Promotion refreshes before it reads (src/promote-observations.ts),
 *    because promotion is the entry point for every store whose loads
 *    arrived some other way: `pnpm db:reseed` carries `observation_load`
 *    across and tells you to promote, a test stages loads by hand, someone
 *    rebuilds and re-promotes. Reading a stale projection there would not
 *    merely show an old flag: promotion writes believed-true coordinates
 *    onto samples from it, and an empty table writes none at all, silently.
 * 3. `pnpm db:migrate` refreshes on every run except `--baseline`, even when
 *    no migration was pending, because a migration can change what the
 *    derivations read without touching them, and a refresh that failed
 *    after an earlier run is retried by the next one.
 *
 * So the second is not redundancy to delete. It costs one extra shred in a
 * night-window job and removes the whole class of "the store looked fine and
 * had promoted nothing".
 *
 * Every row is compared, but only changed rows are written. A load can
 * change any row and deletion detection means rows also go away, so the
 * refresh reads the whole projection each time; the bookkeeping an
 * incremental refresh would need buys nothing and could be wrong. What it
 * writes is another matter. Deleting every row and inserting them again
 * while a page request holds a read transaction open leaves about 3.4 MB
 * (12 to 16 blocks of 256 KB) in use in the file that no checkpoint frees,
 * on every refresh: production's store grew about 21 MB a day (beeline-kh13).
 * Measured on the backup of 2026-11-22 (66,047 rows): four refreshes under an
 * open reader with nothing changed took the blocks in use from 1,440 to 1,496
 * that way, and left them at 1,440 with MERGE, which also took about 280 ms
 * against about 600 ms.
 */
export async function refreshObservationFields(conn: DuckDBConnection): Promise<number> {
  // MERGE rather than DELETE + INSERT (see above), and rather than CREATE OR
  // REPLACE TABLE, which would drop the QC rule views that depend on this
  // table. `f IS DISTINCT FROM s` compares the two rows as structs, field by
  // field in column order, and treats NULL as equal to NULL, so a row is
  // rewritten only when some column differs, including a change from NULL to a
  // value. `UPDATE SET *` and `INSERT *` match columns by name; the struct
  // comparison still goes by position, which is why new columns go last and in
  // the same order in both places (schema/060, schema/105).
  await conn.run(
    `MERGE INTO observation_field f USING observation_current_fields s ON f.inat_id = s.inat_id
     WHEN MATCHED AND f IS DISTINCT FROM s THEN UPDATE SET *
     WHEN NOT MATCHED THEN INSERT *
     WHEN NOT MATCHED BY SOURCE THEN DELETE`,
  );
  const [[n]] = (await (await conn.run("SELECT count(*) FROM observation_field")).getRows()) as [[bigint | number]];
  return Number(n);
}

/**
 * Refresh everything stored from the observation loads: the fields, then the
 * place, then the locality, in that order because each reads the one before
 * (`observation_current_place` reads the loads, `observation_current_locality`
 * reads the stored fields and the stored place). Returns the number of
 * observation_field rows, as `refreshObservationFields` does.
 *
 * The place and the locality also read `inat_place`, which the places fetch
 * writes, and `atlas_region` and the street-suffix macro, which only a
 * migration changes. So there are four writers, each refreshing inside its own
 * transaction: a sync, a batch of the places fetch, promotion's head and
 * `pnpm db:migrate` (beeline-amdt.8). All three tables change by MERGE, for
 * the reason given above, and only rows that differ are written.
 */
export async function refreshObservationDerivations(conn: DuckDBConnection): Promise<number> {
  const fields = await refreshObservationFields(conn);
  await refreshObservationPlaces(conn);
  return fields;
}

/**
 * Refresh `observation_place`, then `observation_locality`, from their
 * definitions (`observation_current_place`, schema/107; and
 * `observation_current_locality`, schema/108). The order matters: the
 * locality's definition reads the stored place. Call it after
 * `refreshObservationFields` has made the fields current, or use
 * `refreshObservationDerivations`.
 */
export async function refreshObservationPlaces(conn: DuckDBConnection): Promise<void> {
  // The same MERGE shape as the fields above, for the same reasons, and the
  // same whole-row comparison by position (schema/065 gives the table the
  // definition's columns in its order).
  await conn.run(
    `MERGE INTO observation_place t USING observation_current_place s ON t.inat_id = s.inat_id
     WHEN MATCHED AND t IS DISTINCT FROM s THEN UPDATE SET *
     WHEN NOT MATCHED THEN INSERT *
     WHEN NOT MATCHED BY SOURCE THEN DELETE`,
  );
  await conn.run(
    `MERGE INTO observation_locality t USING observation_current_locality s ON t.inat_id = s.inat_id
     WHEN MATCHED AND t IS DISTINCT FROM s THEN UPDATE SET *
     WHEN NOT MATCHED THEN INSERT *
     WHEN NOT MATCHED BY SOURCE THEN DELETE`,
  );
}

async function staleIds(conn: DuckDBConnection, view: string): Promise<string> {
  const rows = (await (await conn.run(`SELECT inat_id FROM ${view} ORDER BY inat_id`)).getRows()) as [bigint | number][];
  if (rows.length === 0) return "";
  const shown = rows.slice(0, 5).map(([id]) => String(id));
  return `${rows.length} observation(s) (iNaturalist ids ${shown.join(", ")}${rows.length > shown.length ? ", ..." : ""})`;
}

/**
 * Fail when the stored `observation_place` disagrees with its definition, by
 * naming `observation_place_stale` (schema/107). The nightly runs it after
 * fetching places and before promotion, which would repair the copy, as it
 * runs `checkObservationFields`. Throws with the number of
 * observations and up to five of their iNaturalist ids.
 */
export async function checkObservationPlaces(conn: DuckDBConnection): Promise<void> {
  const found = await staleIds(conn, "observation_place_stale");
  if (found !== "") throw new Error(`${found} have a stored place that disagrees with their latest load and the cached places`);
}

/**
 * The same for `observation_locality`, by naming `observation_locality_stale`
 * (schema/108).
 */
export async function checkObservationLocalities(conn: DuckDBConnection): Promise<void> {
  const found = await staleIds(conn, "observation_locality_stale");
  if (found !== "") throw new Error(`${found} have a stored locality that disagrees with their place guess`);
}

/**
 * Fail when the stored `observation_field` disagrees with what shredding the
 * latest loads gives, by naming `observation_field_stale` (schema/105). The
 * nightly runs it after fetching places and before promotion, which would
 * repair the table (src/app/jobs/registry.ts, `pipelineTail`):
 * nothing else reads the view on production, and an unrefreshed table is not
 * a visibly broken one (see above). Throws with the number of observations and
 * up to five of their iNaturalist ids; returns normally when the table agrees.
 */
export async function checkObservationFields(conn: DuckDBConnection): Promise<void> {
  const rows = (await (await conn.run("SELECT inat_id FROM observation_field_stale ORDER BY inat_id")).getRows()) as [bigint | number][];
  if (rows.length === 0) return;
  const shown = rows.slice(0, 5).map(([id]) => String(id));
  throw new Error(
    `${rows.length} observation(s) have stored fields that disagree with their latest load` +
      ` (iNaturalist ids ${shown.join(", ")}${rows.length > shown.length ? ", ..." : ""})`,
  );
}
