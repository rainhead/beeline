import { DuckDBConnection, listValue } from "@duckdb/node-api";
import { openDuckDb } from "./db.js";
import { pathToFileURL } from "node:url";
import { DEFAULT_DB } from "./person-change.js";
import { refreshObservationPlaces } from "./refresh-observation-fields.js";

/**
 * Fill the inat_place cache (schema/065) for every place an observation
 * names and the store has never been told about.
 *
 * An observation carries `place_ids` and nothing else usable: `place_guess`
 * is free text a phone wrote. So the only route from an observation to a
 * state — and therefore to an atlas, since atlas_region keys on the
 * two-letter code — runs through knowing what a place id means (beeline-2yt).
 *
 * Unauthenticated on purpose. Places are public reference data; there is no
 * private projection of a place, so a token would buy nothing and this is
 * the one fetch in the codebase that has no business holding one. (Contrast
 * src/sync-inat.ts, where anonymous is a silent-degradation hazard because it
 * withholds private coordinates.)
 *
 * Incremental by construction: `inat_place_uncached` (schema/107) is the
 * definition of what is missing, and it is a view so the fetcher and anything
 * asking "is the cache complete" read the same one. A cold corpus is ~2,556
 * ids, about 86 requests; in steady state, one request or none.
 *
 * Runs as a step of the nightly pipeline between sync and promote
 * (src/app/jobs/registry.ts, beeline-0oj), so a place a sync introduces is
 * cached before the observation naming it is minted. An id iNat will not
 * return is recorded in `inat_place_absent` rather than asked for again on
 * every run — the view subtracts it, which is what lets the view be empty.
 *
 * A batch that caches a country, state or county also refreshes
 * observation_place and observation_locality (src/refresh-observation-fields.ts),
 * which read the cache. Most nights fetch no batch or one.
 */

/** iNat's own cap on a comma-separated id path is 30 (the API skill's note). */
const IDS_PER_REQUEST = 30;

export interface FetchPlacesOptions {
  fetchImpl?: typeof fetch;
  apiBase?: string;
  /** The public API allows 100 req/min; stay well under, as sync does. */
  requestDelayMs?: number;
  requestTimeoutMs?: number;
  /** Cap the work in one run — the nightly job's SLA, not a correctness knob. */
  maxRequests?: number;
  /** Checked before every request, the way the sync's paging loop does: a
   *  shutdown stops the fetch at a batch boundary (beeline-fth). */
  signal?: AbortSignal;
}

export interface FetchPlacesResult {
  missing: number;
  requested: number;
  cached: number;
  /** Ids asked for on THIS run that iNat did not return — merged or deleted
   *  upstream. Recorded in inat_place_absent, so a later run does not ask
   *  again and does not report them again. */
  unresolved: number[];
}

interface InatPlace {
  id: number;
  name?: string;
  admin_level?: number | null;
  ancestor_place_ids?: number[] | null;
}

export async function fetchPlaces(
  conn: DuckDBConnection,
  opts: FetchPlacesOptions = {},
): Promise<FetchPlacesResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const apiBase = opts.apiBase ?? "https://api.inaturalist.org/v1";
  const delay = opts.requestDelayMs ?? 1_100;

  const missingRows = (await (
    await conn.run("SELECT inat_place_id FROM inat_place_uncached ORDER BY inat_place_id")
  ).getRows()) as Array<[bigint | number]>;
  const missing = missingRows.map(([id]) => Number(id));

  const batches: number[][] = [];
  for (let i = 0; i < missing.length; i += IDS_PER_REQUEST) {
    batches.push(missing.slice(i, i + IDS_PER_REQUEST));
  }
  const planned = opts.maxRequests === undefined ? batches : batches.slice(0, opts.maxRequests);

  let cached = 0;
  const unresolved: number[] = [];
  for (const [n, batch] of planned.entries()) {
    if (n > 0 && delay > 0) await new Promise((r) => setTimeout(r, delay));
    // After the delay, not before it: a shutdown that lands during the pause
    // must not start one more request.
    if (opts.signal?.aborted) break;
    const url = `${apiBase}/places/${batch.join(",")}`;
    const response = await fetchImpl(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(opts.requestTimeoutMs ?? 30_000),
    });
    if (!response.ok) {
      throw new Error(`iNat API ${response.status} on /places for ${batch.length} ids starting ${batch[0]}`);
    }
    const body = (await response.json()) as { results?: unknown };
    if (!Array.isArray(body.results)) {
      // The same stance sync takes: a malformed page is a failure, never
      // "zero places" — silently caching nothing would leave every sample
      // in the batch stateless with no error to explain it.
      throw new Error(`iNat API returned no results array on /places starting ${batch[0]}`);
    }
    const places = body.results as InatPlace[];
    // What iNat RETURNED, as distinct from what could be cached: a result
    // with an id and no usable name is answered, not absent. Recording it as
    // gone would hide it from the view until somebody deleted the verdict,
    // and if it was the observation's only usable place id, the state and
    // the atlas with it (CodeRabbit on PR #54).
    const returned = new Set<number>();
    for (const place of places) if (typeof place.id === "number") returned.add(place.id);
    // One transaction per batch: a run interrupted halfway has cached what it
    // fetched, and the next run asks for the rest — the view is the ledger.
    await conn.run("BEGIN TRANSACTION");
    try {
      for (const place of places) {
        if (typeof place.id !== "number" || typeof place.name !== "string") continue;
        await conn.run(
          `INSERT INTO inat_place (inat_place_id, name, admin_level, ancestor_place_ids)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (inat_place_id) DO UPDATE SET
             name = excluded.name,
             admin_level = excluded.admin_level,
             ancestor_place_ids = excluded.ancestor_place_ids,
             fetched_at = now()`,
          [
            place.id,
            place.name,
            place.admin_level ?? null,
            // DuckDB binds a LIST as a value, not a JS array.
            place.ancestor_place_ids ? listValue(place.ancestor_place_ids) : null,
          ],
        );
        cached += 1;
      }
      // An id iNat will not resolve is recorded rather than retried forever:
      // places get merged and deleted upstream, and an observation keeps
      // naming the old id — iNat answers with 200 and the id simply missing
      // from results. Recorded as absent, never cached as a place: a
      // placeholder in inat_place would let observation_place answer
      // confidently about a place that is gone. In the same transaction as
      // the batch, so a run interrupted here leaves the verdicts it earned.
      for (const id of batch) {
        if (returned.has(id)) continue;
        await conn.run(
          `INSERT INTO inat_place_absent (inat_place_id) VALUES ($1)
           ON CONFLICT (inat_place_id) DO UPDATE SET asked_at = now()`,
          [id],
        );
        unresolved.push(id);
      }
      // A place of admin level 0, 10 or 20 is what observation_place reads
      // (schema/107), so only a batch that cached one can change it or the
      // locality that reads it. Inside the batch's transaction, so the stored
      // copies and the cache agree at every commit, as a sync keeps the
      // fields and the loads (beeline-amdt.8). The fields are not refreshed:
      // no load changed.
      if (places.some((p) => typeof p.id === "number" && typeof p.name === "string" && [0, 10, 20].includes(p.admin_level as number))) {
        await refreshObservationPlaces(conn);
      }
      await conn.run("COMMIT");
    } catch (err) {
      await conn.run("ROLLBACK");
      throw err;
    }
  }

  return { missing: missing.length, requested: planned.length, cached, unresolved };
}

// CLI: pnpm inat:fetch-places [db]
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const dbPath = process.argv[2] ?? DEFAULT_DB;
  const instance = await openDuckDb(dbPath);
  const conn = await instance.connect();
  const result = await fetchPlaces(conn);
  conn.closeSync();
  console.log(JSON.stringify(result, null, 2));
  if (result.unresolved.length > 0) {
    console.warn(
      `${result.unresolved.length} place ids iNaturalist did not return (merged or deleted upstream), recorded in inat_place_absent: ` +
        result.unresolved.slice(0, 20).join(", ") +
        (result.unresolved.length > 20 ? ", …" : ""),
    );
  }
}
