import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { KEY_SCOPES, createKey } from "../src/app/api-keys.js";
import { duckdbReader } from "../src/person-change.js";
import { drainSteps } from "../src/step-timing.js";
import { recordSampleChanges } from "../src/sample-change.js";
import { args, environment, openBench, rows, sessionFor, summarize, table, timed, writeResult, ORIGIN, type Bench, type Summary } from "./lib.js";

/**
 * What a correction to a sample costs, and what it does to everyone else
 * while it runs (beeline-j5bd).
 *
 *   pnpm bench:corrections [store.duckdb] [--n=10] [--authored=<dir>] [--out=file.json] [--compare=baseline.json]
 *
 * Every correction ends by recording the change in the sample's history
 * (`recordSampleChanges`, src/sample-change.ts). Before beeline-j5bd that read
 * and rewrote the snapshot file of every sample on the Node event loop; now it
 * writes the changed rows and the entries in one transaction, and then appends
 * to the journal file. So the cost has two
 * parts: how long the correction takes, and how long the whole app stops
 * answering. A cost that only slows the correction hides behind an idle machine,
 * so each case reports both: the event loop's own delay, and a pinger that
 * asks `/healthz` every 100 ms through the same in-process app, standing in for
 * every other visitor.
 *
 * It needs the authored files of the store being copied, because the cost was
 * the size of the snapshot and the frozen old log is what a sample's history
 * reads first. By default they are taken from `authored/` beside
 * the store, where an extracted backup keeps them (bench/README.md); `--authored`
 * names another folder. Without them the snapshot starts empty and the first
 * pass writes a baseline, which is a different and much cheaper job, so this
 * script refuses to run on a store with none.
 *
 * Every case runs on different samples chosen by rule from the store, never by id
 * written here, and results name no sample, person or place.
 *
 * Run it unthrottled, and again with the process held to a share of a core
 * (`systemd-run --user --scope -p CPUQuota=12% pnpm bench:corrections …`), which
 * is what production's shared CPU is once its burst balance is spent. Unthrottled
 * timings hid this cost.
 */

const PING_EVERY_MS = 100;

interface Ping {
  /** When the ping was due, in `performance.now()` milliseconds. */
  due: number;
  /** From when it was due to when its answer arrived: a stalled loop shows here as the stall. */
  ms: number;
}

/** Asks /healthz on a schedule until stopped. A slot missed during a stall is skipped, not made up, so a stall counts once. */
function startPinger(bench: Bench) {
  const pings: Ping[] = [];
  // Set by stop(): a ping due at or before it is still sent and recorded, and none is scheduled after it.
  let cutoff = Infinity;
  const done = (async () => {
    let due = performance.now();
    while (due <= cutoff) {
      const wait = due - performance.now();
      if (wait > 0) await sleep(wait);
      const res = await bench.app.request("/healthz", { headers: { origin: ORIGIN } });
      await res.arrayBuffer();
      const now = performance.now();
      pings.push({ due, ms: Math.max(0, now - due) });
      due = Math.max(due + PING_EVERY_MS, now);
    }
  })();
  return {
    pings,
    async stop() {
      cutoff = performance.now();
      await done;
    },
  };
}

interface Step {
  ms: number;
  status: number;
}

interface CaseResult extends Summary {
  name: string;
  path: string;
  statuses: Record<string, number>;
  /** Every timing as taken. */
  ms: number[];
  /** The event loop's delay over the case's steps, in milliseconds. */
  loopDelay: { max: number; p99: number };
  /** The pinger's latencies for the pings due while a step ran. */
  healthz: Summary;
  healthzMs: number[];
}

const round = (x: number) => Math.round(x * 10) / 10;

/**
 * Runs `steps` one after the other, each a timed unit of work, and measures what the app did meanwhile. Between steps
 * (choosing the next sample, say) nothing is measured.
 */
async function measure(
  bench: Bench,
  name: string,
  path: string,
  count: number,
  step: (i: number) => Promise<Step>,
): Promise<CaseResult> {
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  const pinger = startPinger(bench);
  const windows: [number, number][] = [];
  const timings: Step[] = [];
  try {
    for (let i = 0; i < count; i++) {
      histogram.enable();
      const from = performance.now();
      const t = await step(i);
      windows.push([from, performance.now()]);
      // The histogram samples on a timer: let one tick pass, so a stall at the very end of the step is seen.
      await sleep(20);
      histogram.disable();
      timings.push(t);
    }
  } finally {
    histogram.disable();
    await pinger.stop();
  }
  const inside = pinger.pings.filter((p) => windows.some(([a, b]) => p.due >= a && p.due <= b));
  const statuses: Record<string, number> = {};
  for (const t of timings) statuses[t.status] = (statuses[t.status] ?? 0) + 1;
  return {
    name,
    path,
    ...summarize(timings.map((t) => t.ms)),
    statuses,
    ms: timings.map((t) => round(t.ms)),
    loopDelay: { max: round(histogram.max / 1e6), p99: round(histogram.percentile(99) / 1e6) },
    healthz: summarize(inside.map((p) => p.ms)),
    healthzMs: inside.map((p) => round(p.ms)),
  };
}

const { positional, flags } = args(process.argv.slice(2));
const source = positional[0] ?? "beeline.duckdb";
const n = Number(flags.n ?? 10);
if (!Number.isInteger(n) || n < 1) {
  console.error(`--n must be a positive whole number, not "${flags.n}"`);
  process.exit(2);
}
// Read and checked before the run, so a wrong file cannot throw after the measurements are taken.
let baseline: Map<string, CaseResult> | null = null;
if (flags.compare !== undefined) {
  let parsed: { results?: unknown };
  try {
    parsed = JSON.parse(await readFile(flags.compare, "utf8"));
  } catch (err) {
    console.error(`--compare: cannot read ${flags.compare} as JSON: ${(err as Error).message}`);
    process.exit(2);
  }
  if (!Array.isArray(parsed?.results)) {
    console.error(`--compare: ${flags.compare} is not a result file: it has no "results" array`);
    process.exit(2);
  }
  baseline = new Map((parsed.results as CaseResult[]).map((r) => [r.name, r]));
}

const authored = flags.authored ?? join(dirname(source), "authored");
try {
  await stat(join(authored, "sample-change.csv"));
} catch {
  console.error(`no authored files at ${authored}: extract a backup and keep authored/ beside the store, or give --authored=<dir>`);
  process.exit(2);
}

const bench = await openBench(source, { authored });
try {
  const env = await environment(bench, source);
  const authoredBytes: Record<string, number> = {};
  for (const f of ["sample-state.csv", "sample-change.csv", "sample-overlay.csv", "corrections.csv", "person-overlay.csv"]) {
    const found = await stat(join(authored, f)).catch(() => stat(join(authored, `${f}.imported`)).catch(() => null));
    if (found !== null) authoredBytes[f] = found.size;
  }
  const paths = bench.samplePaths;
  const made = await createKey(bench.db, { inatUserId: bench.staff.inatUserId, name: "bench", scope: "staff", lifetimeDays: 30, offered: KEY_SCOPES });
  if ("problem" in made) throw new Error(`could not make a staff key: ${made.problem}`);
  const staffKey = made.key;
  const results: CaseResult[] = [];

  // A printed sample with an observation, whose observation yields a locality and which is the only sample on it, in
  // an order that spreads over the store rather than starting at the first; one more than a case needs, for the
  // warm-up that is not counted.
  const printed = (await rows<{ id: number }>(
    bench.jobConn,
    `SELECT s.entity_id AS id FROM sample s
       JOIN printed_sample ps ON ps.sample_id = s.entity_id
       JOIN observation_locality loc ON loc.inat_id = s.inat_observation_id
      WHERE s.inat_observation_id IS NOT NULL AND loc.locality IS NOT NULL
        AND (SELECT count(*) FROM sample o WHERE o.inat_observation_id = s.inat_observation_id) = 1
      ORDER BY hash(s.entity_id) LIMIT ${n + 1}`,
  )).map((r) => Number(r.id));
  if (printed.length < n + 1) throw new Error(`only ${printed.length} printed samples with an observation: need ${n + 1}`);

  // (a) and (b) together: each iteration corrects a sample's locality and then opens its page, as staff do. They are
  // two cases, so each has its own latency and its own stall, but the page follows the write it is meant to follow.
  // The first sample is a warm-up whose result is thrown away, so neither case measures a cold page or a cold query.
  const locality = (i: number) => `Bench locality ${i}`;
  const post = async (id: number, i: number) =>
    timed(bench, bench.staff, `/api/v1/samples/${id}/locality`, {
      method: "POST",
      headers: { authorization: `Bearer ${staffKey}`, "content-type": "application/json", cookie: "" },
      body: JSON.stringify({ locality: locality(i), note: "bench" }),
    });
  const page = (id: number) => timed(bench, bench.staff, `/samples/${id}`);
  const warm = await post(printed[0]!, 0);
  if (warm.status !== 200) throw new Error(`the locality correction answered ${warm.status}: ${warm.error ?? "no detail"}`);
  await page(printed[0]!);

  const ids = printed.slice(1);
  const a = await measure(bench, "staff locality correction, printed sample with observation", "POST /api/v1/samples/:id/locality", n, (i) => post(ids[i]!, i + 1));
  results.push(a);
  // The pages come after all the writes in a run of this script, not between them, so the second case measures the
  // sample page with the history of its own correction, which is the page a correcting member of staff opens next.
  results.push(await measure(bench, "sample page after its correction", "GET /samples/:id", n, async (i) => page(ids[i]!)));

  // (a2) a staff coordinates correction on a sample the old Beeline printed that has an observation: each is set to
  // its observation's own point, as staff do through "take the observation's location", sent as the API's coordinates
  // correction (beeline-j5kx). Chosen by the rule sample_location_label_diverged states: a label on paper, no staff
  // point yet, an observation more than 100 m away; and the only sample on its observation. With BEELINE_TIME_STEPS=1
  // each step inside the write is timed (src/step-timing.ts) and summarized below the table.
  const pickDiverged = (view: string, moved: number) =>
    rows<{ id: number; lat: number; lon: number; unc: number | null }>(
      bench.jobConn,
      `SELECT d.sample_id AS id, d.observation_latitude + ${moved} AS lat, d.observation_longitude - ${moved} AS lon, d.observation_uncertainty_m AS unc
         FROM ${view} d JOIN sample s ON s.entity_id = d.sample_id
        WHERE (SELECT count(*) FROM sample o WHERE o.inat_observation_id = s.inat_observation_id) = 1
          AND NOT EXISTS (SELECT 1 FROM sample_location_override o WHERE o.sample_id = d.sample_id)
          AND NOT EXISTS (SELECT 1 FROM sample_label_in_progress p WHERE p.sample_id = d.sample_id)
          AND NOT EXISTS (SELECT 1 FROM specimen_on_paper sp JOIN printed_label pl ON pl.specimen_id = sp.specimen_id WHERE sp.sample_id = d.sample_id)
        ORDER BY hash(d.sample_id) LIMIT ${n + 1}`,
    );
  let diverged = await pickDiverged("sample_location_label_diverged", 0);
  if (diverged.length < n + 1) {
    // Too few for the view to offer: a store from before migration 0145, whose view counted only labels Beeline
    // printed, or one where staff have taken most of them already. Printed samples with an observation and no staff
    // point are then sent a point 0.2 degrees from their observation's, which is a different county often enough, so
    // the write does what it does for a real one.
    console.error(`only ${diverged.length} printed samples whose observation is over 100 m away: using printed old-system samples with an observation, moved 0.2 degrees from its point`);
    diverged = await pickDiverged(
      `(SELECT s.entity_id AS sample_id, ol.latitude AS observation_latitude, ol.longitude AS observation_longitude, ol.coordinate_uncertainty_m AS observation_uncertainty_m
          FROM sample s JOIN observation_location ol ON ol.inat_id = s.inat_observation_id
         WHERE EXISTS (SELECT 1 FROM printed_sample ps WHERE ps.sample_id = s.entity_id))`,
      0.2,
    );
  }
  if (diverged.length >= 2) {
    const setPoint = (c: (typeof diverged)[number]) =>
      timed(bench, bench.staff, `/api/v1/samples/${c.id}/coordinates`, {
        method: "POST",
        headers: { authorization: `Bearer ${staffKey}`, "content-type": "application/json", cookie: "" },
        body: JSON.stringify({ latitude: String(c.lat), longitude: String(c.lon), ...(c.unc === null ? {} : { uncertainty: String(c.unc) }), note: "bench" }),
      });
    const warmed = await setPoint(diverged[0]!);
    if (warmed.status !== 200) throw new Error(`the coordinates correction answered ${warmed.status}: ${warmed.error ?? "no detail"}`);
    drainSteps();
    const rest = diverged.slice(1);
    const stepsAt: { name: string; ms: number }[][] = [];
    results.push(
      await measure(bench, "staff coordinates correction, printed old-system sample with observation", "POST /api/v1/samples/:id/coordinates", rest.length, async (i) => {
        const t = await setPoint(rest[i]!);
        stepsAt.push(drainSteps());
        return t;
      }),
    );
    const byName = new Map<string, number[]>();
    for (const run of stepsAt) for (const s of run) byName.set(s.name, [...(byName.get(s.name) ?? []), s.ms]);
    if (byName.size > 0) {
      console.log("\nsteps inside the coordinates correction (ms):");
      console.log(
        table(
          ["step", "runs", "p50", "max"],
          [...byName].map(([name, ms]) => {
            const sm = summarize(ms);
            return [name, ms.length, sm.p50, sm.max];
          }),
        ),
      );
    }
  } else {
    console.error(`only ${diverged.length} printed old-system samples whose observation is over 100 m away: the coordinates case is skipped`);
  }

  // (c) a full pass, as the boot and the nightly make it: no `where`, so every sample is read, compared and the
  // snapshot restated.
  results.push(
    await measure(bench, "full pass of recordSampleChanges", "recordSampleChanges (no narrowing)", n, async () => {
      const t0 = performance.now();
      const recorded = await recordSampleChanges(duckdbReader(bench.jobConn), paths, { source: "reconcile" });
      // A refused pass does nothing, and its time is not a recording's: count it as a failure.
      return { ms: performance.now() - t0, status: recorded.refused === null ? 200 : 503 };
    }),
  );

  // (d) a different correction that records history, to show the cost is shared: a collector saving an edit to a
  // sample that has no observation (the page route; the API route is the same function).
  const [ed] = await rows<{ person_id: number; inat_user_id: number }>(
    bench.jobConn,
    `SELECT a.person_id, a.inat_user_id FROM sample s
       JOIN sample_collector sc ON sc.sample_id = s.entity_id
       JOIN inat_account a ON a.person_id = sc.person_id
      WHERE s.inat_observation_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM person_admin pa WHERE pa.person_id = a.person_id)
      GROUP BY ALL ORDER BY count(*) DESC, a.person_id LIMIT 1`,
  );
  if (ed !== undefined) {
    const who = await sessionFor(bench, { personId: Number(ed.person_id), inatUserId: Number(ed.inat_user_id) });
    const editable = await rows<{ id: number; locality: string | null }>(
      bench.jobConn,
      `SELECT s.entity_id AS id, s.locality FROM sample s
         JOIN sample_collector sc ON sc.sample_id = s.entity_id
        WHERE sc.person_id = ${ed.person_id} AND s.inat_observation_id IS NULL
        ORDER BY s.entity_id LIMIT ${n + 1}`,
    );
    if (editable.length >= 2) {
      const save = (s: { id: number; locality: string | null }) =>
        timed(bench, who, `/samples/${s.id}/edit`, {
          method: "POST",
          body: new URLSearchParams({ locality: `${s.locality ?? ""} (bench)`.trim(), note: "bench" }),
        });
      await save(editable[0]!);
      const rest = editable.slice(1);
      results.push(await measure(bench, "volunteer saves a sample edit", "POST /samples/:id/edit", rest.length, (i) => save(rest[i]!)));
    }
  }

  const bad = results.filter((r) => Object.keys(r.statuses).some((s) => !["200", "302"].includes(s)));
  for (const r of bad) console.error(`! ${r.name} answered ${JSON.stringify(r.statuses)}`);

  const change = (r: CaseResult) => {
    const was = baseline?.get(r.name);
    if (!was || was.p50 === 0) return "";
    const pct = Math.round(((r.p50 - was.p50) / was.p50) * 100);
    return `${pct > 0 ? "+" : ""}${pct}%`;
  };

  console.log(`\n${env.host} · ${env.cpu} · duckdb ${env.duckdb}, ${env.duckdbThreads} threads, ${env.duckdbMemoryLimit}`);
  console.log(`${env.storeMb} MB store · ${env.rows.sample} samples · snapshot ${authoredBytes["sample-state.csv"] === undefined ? "in the store" : `${Math.round(authoredBytes["sample-state.csv"] / 1e5) / 10} MB`} · commit ${env.commit}${env.dirty ? "+" : ""} · n=${n}\n`);
  console.log(
    table(
      ["case", "p50", "p95", "max", "loop max", "loop p99", "healthz p50", "healthz p95", "healthz max", ...(baseline ? ["vs baseline p50"] : [])],
      results.map((r) => [r.name, r.p50, r.p95, r.max, r.loopDelay.max, r.loopDelay.p99, r.healthz.p50, r.healthz.p95, r.healthz.max, ...(baseline ? [change(r)] : [])]),
    ),
  );
  console.log(`\n(milliseconds) → ${await writeResult("corrections", { env, n, authoredBytes, results }, flags.out)}`);
} finally {
  await bench.close();
}
