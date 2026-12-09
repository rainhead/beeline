import { timeStep } from "../step-timing.js";
import type { DuckDBConnection } from "@duckdb/node-api";
import type { Kysely } from "kysely";
import type { Database } from "../model.js";
import { deriveElevations } from "../derive-elevation.js";
import { deriveLocalities } from "../derive-locality.js";
import { deriveAreas } from "../derive-area.js";
import { promoteObservations } from "../promote-observations.js";
import { syncINat } from "../sync-inat.js";
import { refreshPlaces } from "./jobs/registry.js";
import { withPromotionLock } from "./promotion-lock.js";

/**
 * "Check iNaturalist now" on the dashboard (beeline-yso): a volunteer who has
 * just fixed an observation on iNaturalist reads it back at once instead of at
 * 2am. Peter and Nora asked for it reviewing the dashboard on 2026-09-16.
 *
 * What it reads: every observation the person made in the active seasons
 * (this one, and last season until 1 March; schema/102), in each
 * synced project, whatever iNaturalist says changed — Peter does not trust
 * iNaturalist's updated_at to catch every edit (2026-10-16), so this is not
 * the nightly's "updated since" read narrowed to one person. A fix to a
 * settled season's observation still waits for the nightly. Each project is
 * read separately, as the nightly reads them, because trust is per project:
 * the true coordinates come back only when the query names exactly one.
 *
 * Then the nightly's own promotion, whole-store, on the app's promotion
 * connection behind the lock the unclaimed screen uses, so the two never
 * share a transaction. Skips the observation_field refresh, since each sync
 * refreshed it inside its own transaction. Then, as the nightly does next,
 * elevations from the tiles on disk and localities named from the
 * coordinates, for this person's samples (deriveAfterCheck).
 *
 * Each run records whose observations it read (sync_run.observer_user_id),
 * which is what keeps it from moving the nightly's watermark or proving
 * anybody else's observations gone (schema/120).
 */

/** How often one observer may be checked; a refusal says when they can check again. */
export const CHECK_INTERVAL_MS = 60_000;

// The last attempt per iNaturalist user, success or not, so a failing
// iNaturalist cannot be hammered either. In memory: a restart forgetting it
// costs one extra check, and when a person last checked is durable in
// sync_run. Keyed by the observer checked, so a delegate and the person they
// act for share one allowance.
const lastAttempt = new Map<string, number>();

/** When this observer may next be checked, or null if now. */
export function nextCheckAt(userId: number | bigint, now = Date.now()): Date | null {
  const at = lastAttempt.get(String(userId));
  if (at === undefined || now - at >= CHECK_INTERVAL_MS) return null;
  return new Date(at + CHECK_INTERVAL_MS);
}

/** Forget every attempt; for tests. */
export function resetCheckAttempts(): void {
  lastAttempt.clear();
}

export interface CheckOutcome {
  /** Observations read, across the projects. */
  fetched: number;
  /** Of those, how many differed from what Beeline held. */
  changed: number;
  /** Time spent reading from iNaturalist, and promoting; logged to size the interval. */
  fetchMs: number;
  promoteMs: number;
}

export interface CheckOptions {
  userId: number;
  projects: readonly number[];
  token: () => Promise<string>;
  sampleOverlayPath?: string;
  fetchImpl?: typeof fetch;
  /** Between pages of one project; the sync's own default otherwise. */
  pageDelayMs?: number;
  now?: () => number;
  /** The DEM tiles on disk, to derive elevations from; absent, none are derived. */
  demDir?: string;
  /** The gazetteer localities are named from; absent, none are named. */
  gazetteerPath?: string;
  /**
   * Whether the nightly or the weekly sweep is running now. They derive the
   * same rows, and the check writing them meanwhile would make the job's own
   * derive step lose a write conflict and fail the run, so the check leaves
   * them to it.
   */
  jobRunning?: () => boolean;
}

/** A check that found the nightly or the weekly sweep running once its turn came. */
export class SyncJobRunning extends Error {
  constructor() {
    super("a sync job is running");
  }
}

export async function checkObserver(conn: DuckDBConnection, opts: CheckOptions): Promise<CheckOutcome> {
  lastAttempt.set(String(opts.userId), (opts.now ?? Date.now)());
  // Waiting for a promotion already under way (the nightly's, or another
  // check's) is part of what the person waits for, so it is measured too.
  const asked = Date.now();
  return withPromotionLock(async () => {
    // The route asked before queueing here, but a job can have started while
    // this waited for a promotion already under way. Carrying on would put
    // each of this check's runs behind one of the job's (src/sync-inat.ts),
    // minutes for a sweep and holding the promotion lock throughout, and its
    // last run could be loading while the job's promotion rewrites
    // observation_field. The attempt is not counted against the person.
    if (opts.jobRunning?.()) {
      lastAttempt.delete(String(opts.userId));
      throw new SyncJobRunning();
    }
    const started = Date.now();
    const waitedMs = started - asked;
    const [[seasonStart]] = (await (
      await conn.run("SELECT CAST(active_since AS VARCHAR) FROM season")
    ).getRows()) as [[string]];
    const token = await opts.token();
    const tokenMs = Date.now() - started;
    let fetched = 0;
    let changed = 0;
    let requestMs = 0;
    let refreshMs = 0;
    for (const projectId of opts.projects) {
      // And between projects: a job that started during the last run has
      // its own run queued ahead of this one. What this check has read so
      // far is committed, and the job promotes it.
      if (opts.jobRunning?.()) throw new SyncJobRunning();
      const r = await syncINat(conn, {
        projectId,
        userId: opts.userId,
        d1: seasonStart,
        token,
        fetchImpl: opts.fetchImpl,
        pageDelayMs: opts.pageDelayMs,
        // A click is waiting: fail in seconds, not the nightly's minute.
        requestTimeoutMs: 20_000,
      });
      fetched += r.fetched;
      changed += r.newLoads;
      requestMs += r.requestMs;
      refreshMs += r.refreshMs;
    }
    const placesStarted = Date.now();
    // A new observation can name a place the cache has never seen, and
    // minting it before the fetch would give it no state (registry.ts).
    await refreshPlaces(conn, { fetchImpl: opts.fetchImpl });
    const read = Date.now();
    const placesMs = read - placesStarted;
    // Short retries: someone is waiting, and the nightly's 1, 5 and 15 s
    // would hold the page for 21 s on a conflict with a sample edit.
    await promoteObservations(conn, {
      sampleOverlayPath: opts.sampleOverlayPath,
      refreshFields: false,
      retry: { delaysMs: [1_000, 3_000] },
    });
    const outcome = { fetched, changed, fetchMs: read - started, promoteMs: Date.now() - read };
    const derived = Date.now();
    await deriveAfterCheck(conn, opts);
    console.log(
      `[inat check] user ${opts.userId}: ${fetched} read, ${changed} changed; ` +
        // "JWT", not "token": redact() reads "token" and a number as a
        // credential and blanks the number (beeline-87rn).
        `waited ${waitedMs} ms for the promotion lock, JWT ${tokenMs} ms, requests ${requestMs} ms, field refresh ${refreshMs} ms, places ${placesMs} ms, ` +
        `promotion ${outcome.promoteMs} ms, elevations and localities ${Date.now() - derived} ms`,
    );
    return outcome;
  });
}

/**
 * What the nightly does next for a new or moved point, done here too so a
 * sample the check just made is whole when the page comes back: an elevation
 * from the tiles already on disk (fetching tiles stays the nightly's, being
 * network-bound), the areas the point lies inside (beeline-9jd4), and a
 * locality named from the coordinates, for this person's samples only, so
 * "Use this locality" is there at once (beeline-7i6). None is a QC finding
 * or blocks printing, so none may fail the check: a failure is logged and
 * the nightly tries again.
 */
async function deriveAfterCheck(conn: DuckDBConnection, opts: CheckOptions): Promise<void> {
  await deriveForObserver(conn, { ...opts, observerUserId: opts.userId, logTag: "inat check" });
}

/**
 * The nightly's steps for moved points, for one observer's samples: also
 * what staff taking a printed sample's observation's location runs
 * (beeline-1kb.17.1), since a reprint prepared before the nightly would
 * otherwise print the elevation and county of the point the sample moved
 * from. Never throws; a step that fails is logged and left to the nightly.
 * Says whether every sample in stampSampleIds now has its point's country,
 * state and county, so the page can say when that has to wait.
 */
export async function deriveForObserver(
  conn: DuckDBConnection,
  opts: {
    /** Whose samples the locality step names; null skips it, since unnarrowed it would take the whole store. */
    observerUserId: number | null;
    demDir?: string;
    gazetteerPath?: string;
    jobRunning?: () => boolean;
    /** Find these samples' areas and write their place from the point (src/derive-area.ts), whoever collected them. */
    stampSampleIds?: readonly number[];
    logTag: string;
  },
): Promise<{ placeSettled: boolean }> {
  // A nightly that started meanwhile does it all.
  if (opts.jobRunning?.()) return { placeSettled: false };
  if (opts.demDir !== undefined) {
    try {
      const demDir = opts.demDir;
      await timeStep("derive: deriveElevations", () => deriveElevations(conn, demDir, opts.stampSampleIds));
    } catch (err) {
      console.warn(`[${opts.logTag}] elevations not derived: ${(err as Error).message}`);
    }
  }
  let placeSettled = opts.stampSampleIds === undefined;
  if (opts.gazetteerPath !== undefined) {
    const narrowed = opts.stampSampleIds !== undefined || opts.observerUserId !== null;
    if (narrowed) {
      try {
        const gazetteerPath = opts.gazetteerPath;
        const found = await timeStep("derive: deriveAreas", () =>
          deriveAreas(conn, gazetteerPath, {
            observerUserId: opts.stampSampleIds === undefined ? (opts.observerUserId ?? undefined) : undefined,
            stampSampleIds: opts.stampSampleIds,
          }),
        );
        if (opts.stampSampleIds !== undefined) {
          placeSettled = found.gazetteerBuild !== null && !found.outdated && (found.unsettled ?? []).length === 0;
        }
      } catch (err) {
        console.warn(`[${opts.logTag}] areas not found: ${(err as Error).message}`);
      }
    }
    if (opts.observerUserId !== null) {
      try {
        const gazetteerPath = opts.gazetteerPath;
        const observerUserId = opts.observerUserId;
        await timeStep("derive: deriveLocalities", () => deriveLocalities(conn, gazetteerPath, { observerUserId }));
      } catch (err) {
        console.warn(`[${opts.logTag}] localities not named: ${(err as Error).message}`);
      }
    }
  }
  return { placeSettled };
}

/** When this observer was last checked from the dashboard, if ever. */
export async function lastChecked(db: Kysely<Database>, userId: number | bigint): Promise<Date | null> {
  const row = await db
    .selectFrom("sync_run")
    .select(({ fn }) => fn.max("completed_at").as("at"))
    .where("observer_user_id", "=", BigInt(userId))
    .executeTakeFirst();
  return row?.at ?? null;
}
