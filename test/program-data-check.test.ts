import { describe, expect, it } from "vitest";
import type { InatClient } from "../src/app/auth.js";
import { ECDYSIS_CHECK_JOB } from "../src/app/ecdysis-upload.js";
import { en } from "../src/app/messages/en.js";
import { createApp } from "../src/app/server.js";
import { rows, scratchPaths } from "./helpers.js";
import { BC, fixture } from "./ecdysis-upload-fixture.js";

/**
 * "Check Ecdysis now" on a program's Data tab (beeline-q8di): a lead cannot open
 * the Jobs page, so the tab starts the job itself, through the same runner, and says
 * whether a check is running and how the last one ended.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};
const TAB = "/programs/BC/data";

async function setup({ running = null, accepts = true, admin = true }: { running?: string | null; accepts?: boolean; admin?: boolean } = {}) {
  const f = await fixture();
  const [[lead]] = (await rows(f.conn, `INSERT INTO person (display_name) VALUES ('Lena Lead') RETURNING entity_id`)) as [[number]];
  await f.conn.run(`INSERT INTO program_lead (program_id, person_id) VALUES ((SELECT entity_id FROM program WHERE code = 'BC'), ${lead})`);
  if (admin) await f.conn.run(`INSERT INTO person_admin (person_id) VALUES (${lead})`);
  await f.cacheArchive(BC, [], { readHoursAgo: 1 });
  const started: string[] = [];
  let live = running;
  const app = createApp({
    ...(await scratchPaths()),
    ecdysisDir: f.dir,
    db: f.db,
    config: { environment: "sandbox" as const, origin: "http://localhost:3054", exportsDir: f.dir },
    inat: unusedInat,
    jobs: { list: [], start: async (name) => (started.push(name), accepts), running: () => live },
    resolveSession: async () => ({ personId: lead, login: "lena", iconUrl: null }),
  });
  const press = () => app.request(`${TAB}/check-ecdysis`, { method: "POST", headers: { origin: "http://localhost:3054" } });
  const run = (name: string, outcome: "succeeded" | "failed", hoursAgo: number, detail: string) =>
    f.conn.run(
      `INSERT INTO job_run (job_name, started_at, completed_at, outcome, detail)
       VALUES ('${name}', now() - INTERVAL '${hoursAgo + 1} hours', now() - INTERVAL '${hoursAgo} hours', '${outcome}', '${detail}')`,
    );
  return { f, app, press, started, run, setRunning: (name: string | null) => (live = name) };
}

describe("the route that starts the check of Ecdysis (the tab no longer has its button, Peter 2026-11-30)", () => {
  it("starts the check once, through the job runner, and goes back to the tab", async () => {
    const s = await setup();
    const res = await s.press();
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(TAB);
    expect(s.started).toEqual([ECDYSIS_CHECK_JOB]);
    expect(ECDYSIS_CHECK_JOB).toBe("ecdysis-read-now");
  });

  it("refuses a program's lead who is not an admin, and starts nothing", async () => {
    const s = await setup({ admin: false });
    const res = await s.press();
    expect(res.status).toBe(403);
    expect(s.started).toEqual([]);
  });

  it("does not start a second check while one is running", async () => {
    const s = await setup({ running: "ecdysis-read-now" });
    const res = await s.press();
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(TAB);
    expect(s.started).toEqual([]);
    // The nightly read is a check too.
    s.setRunning("ecdysis-fetch");
    await s.press();
    expect(s.started).toEqual([]);
  });

  it("goes back with the busy flag when another job is running and the check could not start", async () => {
    const s = await setup({ running: "nightly-pipeline", accepts: false });
    const res = await s.press();
    expect(res.headers.get("location")).toBe(`${TAB}?check=busy`);
    expect(s.started).toEqual([ECDYSIS_CHECK_JOB]);
  });

  it("does not start a check when the last one finished under five minutes ago", async () => {
    const s = await setup();
    await s.run("ecdysis-read-now", "succeeded", 0, "6 records");
    const res = await s.press();
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${TAB}?check=recent`);
    expect(s.started).toEqual([]);
  });

  it("starts a check once the last one, failed or not, ended more than five minutes ago", async () => {
    for (const outcome of ["succeeded", "failed"] as const) {
      const s = await setup();
      await s.run("ecdysis-read-now", outcome, 1, "x");
      expect((await s.press()).headers.get("location"), outcome).toBe(TAB);
      expect(s.started, outcome).toEqual([ECDYSIS_CHECK_JOB]);
    }
  });

  it("does not start a check within five minutes of a failed one either", async () => {
    // A check can fail for one collection after refreshing another, and an immediate retry would download everything again.
    const s = await setup();
    await s.run("ecdysis-read-now", "failed", 0, "ECONNRESET secret-internal-detail");
    const res = await s.press();
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${TAB}?check=recent`);
    expect(s.started).toEqual([]);
  });

  it("is not offered for a program with no Ecdysis collection", async () => {
    const s = await setup();
    await s.f.conn.run(`INSERT INTO program_lead (program_id, person_id) SELECT p.entity_id, l.person_id FROM program p, program_lead l WHERE p.code = 'OBA' LIMIT 1`);
    const res = await s.app.request("/programs/OBA/data/check-ecdysis", { method: "POST", headers: { origin: "http://localhost:3054" } });
    expect(res.status).toBe(404);
    expect(s.started).toEqual([]);
  });
});
