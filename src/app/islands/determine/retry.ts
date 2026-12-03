/**
 * Saving again on its own when Beeline was down (beeline-ipu5).
 *
 * A save on Identify your specimens can fail two ways. Beeline itself may not
 * answer: in maintenance mode every request gets 503 with Retry-After
 * (src/app/maintenance.ts), and a deploy restarts the one machine for about a
 * minute, while Fly's proxy answers 502 or the request times out. Sent again
 * later, the same save lands. Or Beeline answers and refuses it (400, 403,
 * 409): sent again unchanged, it is refused again. Only the first kind is
 * retried without being asked. Kept apart from the grid so it can be tested
 * without a DOM.
 */

/** Why a request failed: Beeline was not there to answer, or it answered no. */
export type FailureKind = "unavailable" | "refused";

/**
 * Sort a failed request by its status: `null` when there was no answer at
 * all (the network failed, or the request timed out). 502, 503 and 504 are
 * what a proxy or the maintenance responder says while the app is not
 * running; every other status is the app's own answer.
 */
export function failureKind(status: number | null): FailureKind {
  return status === null || status === 502 || status === 503 || status === 504 ? "unavailable" : "refused";
}

/** The longest a Retry-After header is allowed to make the page wait. */
export const MAX_RETRY_AFTER_MS = 10 * 60_000;

/**
 * How long a Retry-After header asks to wait, in milliseconds: a whole
 * number of seconds, or an HTTP date. `null` when there is no header or it
 * cannot be read, so the page's own schedule applies.
 */
export function retryAfterMs(header: string | null, now: number = Date.now()): number | null {
  if (header === null) return null;
  const text = header.trim();
  if (/^\d+$/.test(text)) return Math.min(Number(text) * 1000, MAX_RETRY_AFTER_MS);
  // An HTTP date names its weekday and month; anything else (such as "-5") is not one, though Date.parse may read it.
  if (!/[a-z]/i.test(text)) return null;
  const at = Date.parse(text);
  if (Number.isNaN(at)) return null;
  return Math.min(Math.max(at - now, 0), MAX_RETRY_AFTER_MS);
}

/** The waits between tries when Beeline does not say how long: 5 s, 15 s, 30 s, then every minute. */
export const RETRY_SCHEDULE_MS = [5_000, 15_000, 30_000, 60_000] as const;

/** The timer functions a Retrier uses, so a test can use fake ones. */
export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const browserTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Decides when to try the waiting saves again. The grid tells it each time a
 * save fails because Beeline was unavailable, and each time one succeeds;
 * it calls `retry` when the wait is over. There is only ever one wait: a
 * failure while one is set leaves it as it is, unless Beeline asked that
 * failure to wait longer (Retry-After), when the wait is moved to the later
 * time, so no row is sent before Beeline said it could take it.
 */
export class Retrier {
  #retry: () => void;
  #timers: Timers;
  #handle: unknown = null;
  /** When the wait set ends, in Date.now() milliseconds. */
  #due = 0;
  /** How many tries have failed since Beeline last answered. */
  #attempt = 0;

  constructor(retry: () => void, timers: Timers = browserTimers) {
    this.#retry = retry;
    this.#timers = timers;
  }

  /** Whether a try is set for later. */
  get scheduled(): boolean {
    return this.#handle !== null;
  }

  /** A save failed because Beeline was unavailable: wait as long as it asked, or as the schedule says, then try. */
  failed(retryAfter: number | null = null) {
    if (this.#handle !== null) {
      if (retryAfter !== null && Date.now() + retryAfter > this.#due) {
        this.#cancel();
        this.#wait(retryAfter);
      }
      return;
    }
    const step = RETRY_SCHEDULE_MS[Math.min(this.#attempt, RETRY_SCHEDULE_MS.length - 1)]!;
    this.#attempt++;
    this.#wait(retryAfter ?? step);
  }

  #wait(ms: number) {
    this.#due = Date.now() + ms;
    this.#handle = this.#timers.set(() => this.#fire(), ms);
  }

  /** A save landed, so Beeline is back: the schedule starts over, and anything waiting is tried at once. */
  succeeded() {
    this.#attempt = 0;
    if (this.#handle !== null) this.now();
  }

  /** Try now, without waiting: the browser says it is online again. */
  now() {
    this.#cancel();
    this.#retry();
  }

  /** Nothing is waiting any more, or the page is going: forget the wait. */
  stop() {
    this.#cancel();
    this.#attempt = 0;
  }

  #fire() {
    this.#handle = null;
    this.#retry();
  }

  #cancel() {
    if (this.#handle !== null) this.#timers.clear(this.#handle);
    this.#handle = null;
  }
}

/**
 * The saves to send again: each row's failed write that is waiting for
 * Beeline, in the order the rows failed, leaving out a row with a newer
 * write already on its way. That newer write carries what the failed one
 * did (#next in grid.ts), and sending the failed one after it would put the
 * row back as it was before the newer change.
 */
export function retryable<W>(failed: ReadonlyMap<number, W>, waiting: ReadonlySet<number>, pending: ReadonlyMap<number, unknown>): W[] {
  return [...failed].filter(([id]) => waiting.has(id) && !pending.has(id)).map(([, w]) => w);
}
