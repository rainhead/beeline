/**
 * Timing of the steps inside one write, for finding where a slow one spends
 * its time (beeline-j5kx). Off unless BEELINE_TIME_STEPS=1, and then each step
 * is printed to stderr as it ends and kept for `drainSteps`, which the
 * corrections bench reads. When off, `timeStep` only runs the function.
 */
const on = process.env.BEELINE_TIME_STEPS === "1";
/** A running server never drains, so keep only the latest records rather than grow for ever. */
const KEEP_AT_MOST = 10_000;
let kept: { name: string; ms: number }[] = [];

export function noteStep(name: string, ms: number): void {
  if (!on) return;
  kept.push({ name, ms });
  if (kept.length > KEEP_AT_MOST) kept.splice(0, kept.length - KEEP_AT_MOST);
  console.error(`[step] ${name} ${ms.toFixed(1)} ms`);
}

export async function timeStep<T>(name: string, fn: () => Promise<T>): Promise<T> {
  if (!on) return fn();
  const t0 = performance.now();
  try {
    return await fn();
  } finally {
    noteStep(name, performance.now() - t0);
  }
}

/** The steps timed since the last call, oldest first. */
export function drainSteps(): { name: string; ms: number }[] {
  const out = kept;
  kept = [];
  return out;
}
