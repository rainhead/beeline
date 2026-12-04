import type { DuckDBConnection } from "@duckdb/node-api";
import { withPrintRunLock } from "./print-run.js";

/**
 * Additional specimens (beeline-3vs.10; the tables are schema/035, their
 * meaning schema/117). Someone who may enter trap samples asks for labels for
 * bees found in a trap sample's bottle after it was counted. A request means
 * "labels for places count_seen + 1 .. count_seen + quantity", where
 * count_seen is the sample's number of specimens as the page showed it
 * (sample_specimen_total): the next print run prints the ones nothing has
 * numbered as the request's, whatever the declared count does meanwhile, so
 * a count that rises takes the request in only in that nothing is minted
 * past its place. Nothing here writes `sample.specimen_count`.
 *
 * Every writer runs behind the print runs' lock, as reprint requests do, so
 * a request is wholly before or wholly after any freeze. Who may ask is the
 * caller's to decide (src/app/additional-specimens.ts).
 */

/** Why a request was not taken, for the catalog to word. */
export type AdditionalRequestRefusal =
  | { ok: false; refusal: "not_found" }
  /** Only a trap sample's bottle can turn up more bees (Peter, 2026-12-03). */
  | { ok: false; refusal: "not_trap" }
  /** The sample declares no specimens: set its count instead. */
  | { ok: false; refusal: "no_count" }
  /** Declared specimens have no label yet: change the count instead, and they print together. */
  | { ok: false; refusal: "unnumbered" }
  /** Specimens are numbered past the declared count, not by a request (an old record): correct the count first. */
  | { ok: false; refusal: "past_count" }
  /** The number of specimens is not the one the form showed (`now`): look again. Also what stops a second press. */
  | { ok: false; refusal: "count_changed"; now: number }
  /** A request for this sample is open already: change that one. */
  | { ok: false; refusal: "already_asked" }
  /**
   * Some of the sample's labels are new in a run that has not printed, an
   * earlier request's or the declared ones': ask once it has. Cancelling that
   * run would otherwise leave two requests open over the same places, or the
   * request's specimens above places nothing numbers.
   */
  | { ok: false; refusal: "printing" }
  /** Not a whole number of 1 or more, or it would number past 999999. */
  | { ok: false; refusal: "quantity" };

export type AdditionalRequestResult = { ok: true; requestId: number; sampleId: number; through: number } | AdditionalRequestRefusal;

/** Why a withdrawal or change was not made. */
export type AdditionalWithdrawRefusal =
  | { ok: false; refusal: "not_found" }
  /** A run that is live holds its labels: cancel the run first. */
  | { ok: false; refusal: "in_run" }
  /** Withdrawn already, printed, or taken in by a raised count. */
  | { ok: false; refusal: "closed" };

export interface AdditionalRequestInput {
  sampleId: number;
  quantity: number;
  /** The sample's number of specimens as the form showed it (sample_specimen_total). */
  seen: number;
  note: string | null;
  personId: number;
  now?: Date;
}

const MAX_PLACE = 999999;

async function rows<T>(conn: DuckDBConnection, sql: string, params: unknown[] = []): Promise<T[]> {
  const reader = await conn.runAndReadAll(sql, params as never);
  return reader.getRowObjectsJS() as T[];
}

async function inTransaction<T>(conn: DuckDBConnection, fn: () => Promise<T>): Promise<T> {
  await conn.run("BEGIN TRANSACTION");
  try {
    const result = await fn();
    await conn.run("COMMIT");
    return result;
  } catch (err) {
    await conn.run("ROLLBACK");
    throw err;
  }
}

/**
 * Why the sample cannot take a request now, or null when it can, with its
 * number of specimens. The one statement of the rule: the writer below asks
 * it, and the sample page asks it to decide whether to offer the button. The
 * cheap questions come first, so a net sample's page never counts its
 * specimens (about 18 ms for a sample of 2,252 on production's store).
 */
export async function additionalRequestBlocker(
  conn: DuckDBConnection,
  sampleId: number,
): Promise<{ blocker: Exclude<AdditionalRequestRefusal["refusal"], "count_changed" | "quantity"> | null; total: number }> {
  const [found] = await rows<{ kind: string; specimen_count: number; total: number; asked: boolean; printing: boolean }>(
    conn,
    `SELECT s.kind, s.specimen_count, t.specimen_total AS total,
            EXISTS (SELECT 1 FROM additional_specimen_request_state q
                     WHERE q.sample_id = s.entity_id AND q.state = 'open') AS asked,
            EXISTS (SELECT 1 FROM specimen sp
                      JOIN printed_label pl ON pl.specimen_id = sp.entity_id
                      JOIN minted_field_number m ON m.print_run_id = pl.print_run_id AND m.field_number = pl.number_text
                      JOIN print_run r ON r.entity_id = pl.print_run_id
                     WHERE sp.sample_id = s.entity_id AND r.canceled_at IS NULL AND r.printed_at IS NULL) AS printing
     FROM sample s JOIN sample_specimen_total t ON t.sample_id = s.entity_id
     WHERE s.entity_id = $1`,
    [sampleId],
  );
  if (found === undefined) return { blocker: "not_found", total: 0 };
  const total = Number(found.total);
  const count = Number(found.specimen_count);
  if (found.kind !== "trap") return { blocker: "not_trap", total };
  if (count <= 0) return { blocker: "no_count", total };
  if (found.asked) return { blocker: "already_asked", total };
  if (found.printing) return { blocker: "printing", total };
  // Every declared place numbered, and none numbered past the count but by a
  // request: an old record numbered past its count would put the request's
  // places on specimens that exist, so its count is corrected first.
  const [held] = await rows<{ declared: bigint; past: bigint }>(
    conn,
    `SELECT count(*) FILTER (WHERE i.specimen_number <= $2) AS declared,
            count(*) FILTER (WHERE i.specimen_number > $2
                               AND NOT EXISTS (SELECT 1 FROM specimen_from_request r WHERE r.specimen_id = i.specimen_id)) AS past
     FROM individuated_specimen i WHERE i.sample_id = $1`,
    [sampleId, count],
  );
  if (Number(held?.declared ?? 0) < count) return { blocker: "unnumbered", total };
  if (Number(held?.past ?? 0) > 0) return { blocker: "past_count", total };
  return { blocker: null, total };
}

const wholeQuantity = (quantity: number, seen: number) =>
  Number.isSafeInteger(quantity) && quantity >= 1 && seen + quantity <= MAX_PLACE;

/** Ask for labels for `quantity` additional specimens, places `seen + 1` through `seen + quantity`. */
export const requestAdditionalSpecimens = (conn: DuckDBConnection, input: AdditionalRequestInput): Promise<AdditionalRequestResult> =>
  withPrintRunLock(async () => {
    const { blocker, total } = await additionalRequestBlocker(conn, input.sampleId);
    if (blocker !== null) return { ok: false, refusal: blocker };
    if (input.seen !== total) return { ok: false, refusal: "count_changed", now: total };
    if (!wholeQuantity(input.quantity, total)) return { ok: false, refusal: "quantity" };
    const [made] = await rows<{ entity_id: number }>(
      conn,
      `INSERT INTO additional_specimen_request (sample_id, quantity, count_seen, requested_by, requested_at, note)
       VALUES ($1, $2, $3, $4, CAST($5 AS TIMESTAMPTZ), $6) RETURNING entity_id`,
      [input.sampleId, input.quantity, total, input.personId, (input.now ?? new Date()).toISOString(), blankToNull(input.note)],
    );
    return { ok: true, requestId: Number(made!.entity_id), sampleId: input.sampleId, through: total + input.quantity };
  });

const blankToNull = (note: string | null) => (note === null || note.trim() === "" ? null : note.trim());

/** The request's state and sample, read under the lock by the two writers below. */
async function openRequest(
  conn: DuckDBConnection,
  requestId: number,
): Promise<{ sample_id: number; count_seen: number } | AdditionalWithdrawRefusal> {
  const [found] = await rows<{ sample_id: number; count_seen: number; state: string }>(
    conn,
    `SELECT sample_id, count_seen, state FROM additional_specimen_request_state WHERE request_id = $1`,
    [requestId],
  );
  if (found === undefined) return { ok: false, refusal: "not_found" };
  if (found.state === "printing") return { ok: false, refusal: "in_run" };
  if (found.state !== "open") return { ok: false, refusal: "closed" };
  return { sample_id: Number(found.sample_id), count_seen: Number(found.count_seen) };
}

const withdrawSql = `UPDATE additional_specimen_request SET withdrawn_by = $2, withdrawn_at = CAST($3 AS TIMESTAMPTZ) WHERE entity_id = $1`;

/** Take back an open request. One a live run has taken is refused: cancel the run first, which puts it back. */
export const withdrawAdditionalSpecimens = (
  conn: DuckDBConnection,
  input: { requestId: number; personId: number; now?: Date },
): Promise<{ ok: true; sampleId: number } | AdditionalWithdrawRefusal> =>
  withPrintRunLock(async () => {
    const found = await openRequest(conn, input.requestId);
    if ("ok" in found) return found;
    await conn.run(withdrawSql, [input.requestId, input.personId, (input.now ?? new Date()).toISOString()] as never);
    return { ok: true, sampleId: found.sample_id };
  });

/**
 * Change how many an open request asks for: it is withdrawn and asked again
 * in one transaction, from the same count it was asked from, so the page can
 * say "changed from 4 to 6" and the earlier row stays as it was.
 */
export const changeAdditionalSpecimens = (
  conn: DuckDBConnection,
  input: { requestId: number; quantity: number; note: string | null; personId: number; now?: Date },
): Promise<AdditionalRequestResult | AdditionalWithdrawRefusal> =>
  withPrintRunLock(async () => {
    const found = await openRequest(conn, input.requestId);
    if ("ok" in found) return found;
    if (!wholeQuantity(input.quantity, found.count_seen)) return { ok: false, refusal: "quantity" };
    const at = (input.now ?? new Date()).toISOString();
    const id = await inTransaction(conn, async () => {
      await conn.run(withdrawSql, [input.requestId, input.personId, at] as never);
      const [made] = await rows<{ entity_id: number }>(
        conn,
        `INSERT INTO additional_specimen_request (sample_id, quantity, count_seen, requested_by, requested_at, note, replaces_id)
         VALUES ($1, $2, $3, $4, CAST($5 AS TIMESTAMPTZ), $6, $7) RETURNING entity_id`,
        [found.sample_id, input.quantity, found.count_seen, input.personId, at, blankToNull(input.note), input.requestId],
      );
      return Number(made!.entity_id);
    });
    return { ok: true, requestId: id, sampleId: found.sample_id, through: found.count_seen + input.quantity };
  });
