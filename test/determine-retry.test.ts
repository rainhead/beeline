import { afterEach, describe, expect, it, vi } from "vitest";
import { RequestQueue } from "../src/app/islands/determine/queue.js";
import { failureKind, MAX_RETRY_AFTER_MS, retryable, retryAfterMs, Retrier } from "../src/app/islands/determine/retry.js";

describe("telling Beeline being down apart from a refusal (beeline-ipu5)", () => {
  it("counts no answer, and 502, 503 and 504, as Beeline being unavailable", () => {
    for (const status of [null, 502, 503, 504]) expect(failureKind(status)).toBe("unavailable");
  });

  it("counts every other status as a refusal that trying again will not change", () => {
    for (const status of [400, 401, 403, 404, 409, 413, 500]) expect(failureKind(status)).toBe("refused");
  });
});

describe("reading Retry-After (beeline-ipu5)", () => {
  it("reads seconds, as the maintenance responder sends them", () => {
    expect(retryAfterMs("300")).toBe(300_000);
    expect(retryAfterMs(" 5 ")).toBe(5_000);
  });

  it("reads an HTTP date as the time from now until then", () => {
    const now = Date.parse("2026-12-02T20:00:00Z");
    expect(retryAfterMs("Wed, 02 Dec 2026 20:00:30 GMT", now)).toBe(30_000);
    expect(retryAfterMs("Wed, 02 Dec 2026 19:59:00 GMT", now)).toBe(0);
  });

  it("waits no longer than ten minutes, and ignores a header it cannot read", () => {
    expect(retryAfterMs("86400")).toBe(MAX_RETRY_AFTER_MS);
    expect(retryAfterMs("soon")).toBeNull();
    expect(retryAfterMs("-5")).toBeNull();
    expect(retryAfterMs(null)).toBeNull();
  });
});

describe("when the waiting saves are sent again (beeline-ipu5)", () => {
  afterEach(() => void vi.useRealTimers());

  const setup = () => {
    vi.useFakeTimers();
    const tries: number[] = [];
    const retrier = new Retrier(() => tries.push(Date.now()));
    return { retrier, tries, start: Date.now() };
  };

  it("waits 5 s, 15 s, 30 s and then a minute each time while Beeline stays down", () => {
    const { retrier, tries, start } = setup();
    for (let i = 0; i < 6; i++) {
      retrier.failed();
      vi.runOnlyPendingTimers();
    }
    const gaps = tries.map((t, i) => t - (i === 0 ? start : tries[i - 1]!));
    expect(gaps).toEqual([5_000, 15_000, 30_000, 60_000, 60_000, 60_000]);
  });

  it("waits as long as Retry-After asks instead", () => {
    const { retrier, tries, start } = setup();
    retrier.failed(300_000);
    vi.advanceTimersByTime(299_999);
    expect(tries).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(tries).toEqual([start + 300_000]);
  });

  it("keeps the wait already set when another save fails meanwhile", () => {
    const { retrier, tries } = setup();
    retrier.failed();
    retrier.failed();
    retrier.failed(1_000);
    vi.advanceTimersByTime(4_999);
    expect(tries).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(tries.length).toBe(1);
  });

  it("moves the wait later when another save fails and Beeline asks it to wait longer", () => {
    const { retrier, tries, start } = setup();
    retrier.failed();
    vi.advanceTimersByTime(1_000);
    retrier.failed(600_000);
    vi.advanceTimersByTime(600_000 - 1);
    expect(tries).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(tries).toEqual([start + 601_000]);
  });

  it("tries at once when the browser is online again, or a save lands, and starts the schedule over", () => {
    const { retrier, tries, start } = setup();
    retrier.failed();
    vi.runOnlyPendingTimers();
    retrier.failed();
    retrier.now();
    expect(tries).toEqual([start + 5_000, start + 5_000]);
    retrier.failed();
    retrier.succeeded();
    expect(tries.length).toBe(3);
    expect(retrier.scheduled).toBe(false);
    // Beeline answered, so the next failure waits the first step again.
    retrier.failed();
    vi.advanceTimersByTime(5_000);
    expect(tries.length).toBe(4);
  });

  it("does not try when a save lands with nothing waiting, and never after it is stopped", () => {
    const { retrier, tries } = setup();
    retrier.succeeded();
    retrier.failed();
    retrier.stop();
    vi.runAllTimers();
    expect(tries).toEqual([]);
    expect(retrier.scheduled).toBe(false);
  });
});

describe("which saves are sent again (beeline-ipu5)", () => {
  const w = (specimenId: number, name: string) => ({ specimenId, name });

  it("sends the rows waiting for Beeline in the order they failed, and not those Beeline refused", () => {
    const failed = new Map([
      [3, w(3, "Bombus")],
      [1, w(1, "Osmia")],
      [2, w(2, "refused")],
    ]);
    expect(retryable(failed, new Set([1, 3]), new Map())).toEqual([w(3, "Bombus"), w(1, "Osmia")]);
  });

  it("leaves out a row with a newer change on its way, which the old one must not overtake", () => {
    const failed = new Map([
      [1, w(1, "Osmia")],
      [2, w(2, "Bombus")],
    ]);
    expect(retryable(failed, new Set([1, 2]), new Map([[1, w(1, "Osmia, female")]]))).toEqual([w(2, "Bombus")]);
  });

  it("reaches the store after a change asked for before it, through the queue", async () => {
    // A newer change for row 2 is queued while row 1 waits; the retry goes behind it.
    const queue = new RequestQueue();
    const sent: string[] = [];
    let release!: () => void;
    void queue.run(() => new Promise<void>((r) => (release = r)).then(() => void sent.push("row 2, female")));
    const failed = new Map([[1, w(1, "Osmia")]]);
    const retry = queue.run(async () => {
      for (const x of retryable(failed, new Set([1]), new Map())) sent.push(`row ${x.specimenId}, ${x.name}`);
    });
    await new Promise((r) => setTimeout(r, 0));
    release();
    await retry;
    expect(sent).toEqual(["row 2, female", "row 1, Osmia"]);
  });
});
