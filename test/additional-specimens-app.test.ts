import type { DuckDBConnection } from "@duckdb/node-api";
import { describe, expect, it } from "vitest";
import { createKey, KEY_SCOPES } from "../src/app/api-keys.js";
import type { InatClient } from "../src/app/auth.js";
import { en } from "../src/app/messages/en.js";
import { createApp } from "../src/app/server.js";
import { withPromotionLock } from "../src/app/promotion-lock.js";
import { onSample } from "../src/app/sample-queue.js";
import { createKysely } from "../src/db.js";
import { approveRun, cancelRun, markPrinted, prepareRun } from "../src/print-run.js";
import { createMemoryDb, insertCleanSample, rows, scratchPaths, SETTLED_SEASON } from "./helpers.js";

/**
 * Additional specimens from the sample page and the API (beeline-3vs.10): who
 * is offered the button, what the form and the API save and refuse, and how
 * the page and the listing read the number of specimens while a request is
 * open and once its labels are numbered.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};
const ORIGIN = "http://localhost:3054";
const t = en.record.sample.additionalSpecimens;
const T1 = new Date("2026-09-21T16:00:00Z");

async function person(conn: DuckDBConnection, name: string, login: string, userId: number): Promise<number> {
  const [[id]] = (await (await conn.run(`INSERT INTO person (display_name) VALUES ('${name}') RETURNING entity_id`)).getRows()) as [[number]];
  await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${id}, ${userId}, '${login}')`);
  return Number(id);
}

async function setup() {
  const { instance, conn } = await createMemoryDb();
  let running: string | null = null;
  const alice = await person(conn, "Alice Adams", "alice", 1);
  const bob = await person(conn, "Bob Barnes", "bob", 2);
  const sam = await person(conn, "Sam Staff", "samstaff", 3);
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${sam})`);
  // Alice traps, so she may enter trap samples; Bob only nets, so he may not.
  const trap = await insertCleanSample(conn, { collector_id: String(alice), sample_number: "'T-1'", kind: "'trap'", specimen_count: "2" });
  const net = await insertCleanSample(conn, { collector_id: String(bob), sample_number: "'N-1'", specimen_count: "1" });
  // The declared labels printed, so the sample can take a request.
  const first = (await prepareRun(conn, { atlasId: null, personId: sam, now: T1 }))!.printRunId;
  await approveRun(conn, first, { personId: sam, now: T1 });
  await markPrinted(conn, first, { personId: sam, now: T1 });
  const base = await scratchPaths();
  const db = createKysely(instance);
  const appFor = (personId: number, login: string, uid: number) =>
    createApp({
      ...base,
      db,
      config: { environment: "sandbox" as const, origin: ORIGIN },
      inat: unusedInat,
      resolveSession: async () => ({ personId, login, inatUserId: BigInt(uid), iconUrl: null }),
      conn,
      jobs: { list: [], start: async () => false, running: () => running },
    });
  const apps = { alice: appFor(alice, "alice", 1), bob: appFor(bob, "bob", 2), sam: appFor(sam, "samstaff", 3) };
  const keyFor = async (uid: number, scope: string) => {
    const made = await createKey(db, { inatUserId: uid, name: "test", scope, lifetimeDays: 30, offered: KEY_SCOPES });
    if ("problem" in made) throw new Error(made.problem);
    return made.key;
  };
  return { instance, conn, trap, net, alice, bob, sam, apps, appAs: appFor, keyFor, setRunning: (job: string | null) => (running = job) };
}
type Setup = Awaited<ReturnType<typeof setup>>;

const post = (app: ReturnType<typeof createApp>, path: string, body: Record<string, string>) =>
  app.request(path, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
  });
const pageOf = async (app: ReturnType<typeof createApp>, id: number) => (await app.request(`/samples/${id}`)).text();
const requests = async (s: Setup) =>
  (await rows(s.conn, `SELECT quantity, state, note FROM additional_specimen_request_state ORDER BY request_id`)) as unknown[][];
const openId = async (s: Setup) =>
  Number(((await rows(s.conn, `SELECT request_id FROM additional_specimen_request_state WHERE state = 'open'`)) as [[number]])[0][0]);

describe("the Add additional specimens button", () => {
  it("is offered to a trapper and to staff on a trap sample whose specimens are numbered, and to nobody else", async () => {
    const s = await setup();
    expect(await pageOf(s.apps.alice, s.trap)).toContain(t.open);
    expect(await pageOf(s.apps.sam, s.trap)).toContain(t.open);
    // Bob may not enter trap samples; a net sample takes no request.
    expect(await pageOf(s.apps.bob, s.trap)).not.toContain(t.open);
    expect(await pageOf(s.apps.sam, s.net)).not.toContain(t.open);
    // Declared specimens still to be numbered: change the count instead.
    await s.conn.run(`UPDATE sample SET specimen_count = 3 WHERE entity_id = ${s.trap}`);
    expect(await pageOf(s.apps.sam, s.trap)).not.toContain(t.open);
  });

  it("asks for labels, then shows the request with Change and Take back, and the count with what is pending", async () => {
    const s = await setup();
    const page = await pageOf(s.apps.alice, s.trap);
    expect(page).toMatch(/name="seen" value="2"/);
    const res = await post(s.apps.alice, `/samples/${s.trap}/additional-specimens`, { quantity: "3", seen: "2", note: "found in the sieve" });
    expect(res.status).toBe(302);
    expect(await requests(s)).toEqual([[3, "open", "found in the sieve"]]);
    const after = await pageOf(s.apps.alice, s.trap);
    expect(after).toContain(en.record.sample.specimens.countPending(2, 3));
    expect(after).toContain(t.withdraw);
    expect(after).toContain(t.change);
    expect(after).toContain(t.noteSaid("found in the sieve"));
    // Nothing holds the sample back, so the page does not say the labels wait; a hold makes it say so.
    expect(after).not.toContain(t.waiting);
    await s.conn.run(`INSERT INTO sample_hold (sample_id, reason, held_by) VALUES (${s.trap}, 'check the bottle', ${s.sam})`);
    expect(await pageOf(s.apps.alice, s.trap)).toContain(t.waiting);
    await s.conn.run(`DELETE FROM sample_hold`);
    // The Samples listing reads it the same way.
    const listing = await (await s.apps.sam.request(`/samples?scope=all`)).text();
    expect(listing).toContain(en.listings.filters.specimensPending(3));
    // One open request at a time: the button is gone.
    expect(after).not.toContain(t.open);
    // Someone who may not ask reads the request without the controls.
    const asBob = await pageOf(s.apps.bob, s.trap);
    expect(asBob).toContain(en.record.sample.specimens.countPending(2, 3));
    expect(asBob).not.toContain(t.withdraw);
  });

  it("refuses a person who may not enter trap samples, a count that moved, and a second request", async () => {
    const s = await setup();
    const bob = await post(s.apps.bob, `/samples/${s.trap}/additional-specimens`, { quantity: "1", seen: "2" });
    expect(bob.status).toBe(403);
    expect(await bob.text()).toBe(t.problems.mayNot);
    const moved = await post(s.apps.alice, `/samples/${s.trap}/additional-specimens`, { quantity: "1", seen: "1" });
    expect(moved.status).toBe(409);
    expect(await moved.text()).toBe(t.problems.countChanged(2));
    const bad = await post(s.apps.alice, `/samples/${s.trap}/additional-specimens`, { quantity: "0", seen: "2" });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toBe(t.problems.quantity);
    const net = await post(s.apps.sam, `/samples/${s.net}/additional-specimens`, { quantity: "1", seen: "1" });
    expect(await net.text()).toBe(t.problems.not_trap);
    expect((await post(s.apps.alice, `/samples/${s.trap}/additional-specimens`, { quantity: "1", seen: "2" })).status).toBe(302);
    const second = await post(s.apps.alice, `/samples/${s.trap}/additional-specimens`, { quantity: "1", seen: "2" });
    expect(second.status).toBe(409);
    expect(await second.text()).toBe(t.problems.alreadyAsked);
    expect(await requests(s)).toEqual([[1, "open", null]]);
  });

  it("changes a request, which the page reads as changed from 3 to 5, and takes one back into the folded history", async () => {
    const s = await setup();
    await post(s.apps.alice, `/samples/${s.trap}/additional-specimens`, { quantity: "3", seen: "2" });
    const first = await openId(s);
    expect((await post(s.apps.alice, `/samples/${s.trap}/additional-specimens`, { quantity: "5", replaces: String(first), note: "" })).status).toBe(302);
    const page = await pageOf(s.apps.alice, s.trap);
    expect(page).toContain(t.changedFrom(3, 5));
    expect(page).toContain(en.record.sample.specimens.countPending(2, 5));
    // Bob may not take it back.
    expect((await post(s.apps.bob, `/additional-specimens/${await openId(s)}/withdraw`, {})).status).toBe(403);
    expect((await post(s.apps.sam, `/additional-specimens/${await openId(s)}/withdraw`, {})).status).toBe(302);
    const after = await pageOf(s.apps.alice, s.trap);
    expect(after).toContain(t.history(2));
    expect(after).toContain(t.state.withdrawn("Sam Staff", en.format.day(new Date())));
    expect(after).toContain(t.open);
  });

  it("names the specimens a request made, counts them in the total, and refuses to take back what a run holds", async () => {
    const s = await setup();
    await post(s.apps.alice, `/samples/${s.trap}/additional-specimens`, { quantity: "2", seen: "2" });
    const id = await openId(s);
    const run = await prepareRun(s.conn, { atlasId: null, personId: s.sam });
    const withdraw = await post(s.apps.alice, `/additional-specimens/${id}/withdraw`, {});
    expect(withdraw.status).toBe(409);
    expect(await withdraw.text()).toBe(t.problems.inRun);
    const page = await pageOf(s.apps.alice, s.trap);
    expect(page).toContain(en.record.sample.specimens.count(4));
    expect(page).toContain(t.fromRequest);
    await approveRun(s.conn, run!.printRunId, { personId: s.sam });
    await markPrinted(s.conn, run!.printRunId, { personId: s.sam });
    expect(await pageOf(s.apps.alice, s.trap)).toContain(t.history(1));
    // The Samples listing shows the total.
    const listing = await (await s.apps.sam.request(`/samples?scope=all&sort=specimens&dir=desc`)).text();
    expect(listing).toMatch(/>\s*4 specimens\s*</);
  });

  it("puts the request back when its run is canceled", async () => {
    const s = await setup();
    await post(s.apps.alice, `/samples/${s.trap}/additional-specimens`, { quantity: "2", seen: "2" });
    const run = await prepareRun(s.conn, { atlasId: null, personId: s.sam });
    await cancelRun(s.conn, run!.printRunId, { personId: s.sam });
    expect(await requests(s)).toEqual([[2, "open", null]]);
    expect(await pageOf(s.apps.alice, s.trap)).toContain(en.record.sample.specimens.countPending(2, 2));
  });
});

describe("what the page keeps from some readers and refuses at some times", () => {
  it("withholds a request's note from a reader the sample's location is withheld from", async () => {
    const s = await setup();
    await s.conn.run(`UPDATE sample SET taxon_geoprivacy = 'obscured' WHERE entity_id = ${s.trap}`);
    await post(s.apps.alice, `/samples/${s.trap}/additional-specimens`, { quantity: "1", seen: "2", note: "under the oak by the gate" });
    expect(await pageOf(s.apps.alice, s.trap)).toContain("under the oak by the gate");
    const asBob = await pageOf(s.apps.bob, s.trap);
    expect(asBob).toContain(en.record.sample.specimens.countPending(2, 1));
    expect(asBob).not.toContain("under the oak by the gate");
    const key = await s.keyFor(2, "read");
    const read = await (await s.apps.bob.request(`/api/v1/samples/${s.trap}`, { headers: { authorization: `Bearer ${key}` } })).json();
    expect((read as { additional_specimens: { note: string | null }[] }).additional_specimens).toMatchObject([{ note: null }]);
  });

  it("keeps the note when someone the location is withheld from changes the request", async () => {
    const s = await setup();
    // Cara traps too, so she may enter trap samples, but the sample is Alice's.
    const cara = await person(s.conn, "Cara Cole", "cara", 4);
    await s.conn.run(`UPDATE sample SET taxon_geoprivacy = 'obscured' WHERE entity_id = ${s.trap}`);
    await post(s.apps.alice, `/samples/${s.trap}/additional-specimens`, { quantity: "1", seen: "2", note: "under the oak by the gate" });
    await insertCleanSample(s.conn, { collector_id: String(cara), sample_number: "'C-1'", kind: "'trap'", specimen_count: "1" });
    const asCara = s.appAs(cara, "cara", 4);
    const page = await pageOf(asCara, s.trap);
    expect(page).toContain(t.change);
    expect(page).not.toContain('id="additional-note-change"');
    const id = await openId(s);
    expect((await post(asCara, `/samples/${s.trap}/additional-specimens`, { quantity: "2", replaces: String(id) })).status).toBe(302);
    expect(await requests(s)).toEqual([
      [1, "withdrawn", "under the oak by the gate"],
      [2, "open", "under the oak by the gate"],
    ]);
  });

  it("takes nothing while the nightly runs, from the page as from the API", async () => {
    const s = await setup();
    s.setRunning("nightly-pipeline");
    const asked = await post(s.apps.alice, `/samples/${s.trap}/additional-specimens`, { quantity: "1", seen: "2" });
    expect(asked.status).toBe(409);
    expect(await asked.text()).toBe(t.problems.busy);
    s.setRunning(null);
    await post(s.apps.alice, `/samples/${s.trap}/additional-specimens`, { quantity: "1", seen: "2" });
    s.setRunning("weekly-sweep");
    const back = await post(s.apps.alice, `/additional-specimens/${await openId(s)}/withdraw`, {});
    expect(back.status).toBe(409);
    expect(await back.text()).toBe(t.problems.busy);
    expect(await requests(s)).toEqual([[1, "open", null]]);
  });

  it("refuses a new request while an earlier one's labels are in a run that has not printed", async () => {
    const s = await setup();
    await post(s.apps.alice, `/samples/${s.trap}/additional-specimens`, { quantity: "1", seen: "2" });
    await prepareRun(s.conn, { atlasId: null, personId: s.sam });
    expect(await pageOf(s.apps.alice, s.trap)).not.toContain(t.open);
    const again = await post(s.apps.alice, `/samples/${s.trap}/additional-specimens`, { quantity: "1", seen: "3" });
    expect(again.status).toBe(409);
    expect(await again.text()).toBe(t.problems.printing);
  });
});

// "+ N pending" is what the next run prints for the request: pending_print_sample's
// additional_count, on the page, in the listing and in the API (the Fable review).
describe("what is pending, everywhere it is shown", () => {
  const agree = async (s: Setup, sampleId: number, sampleNumber: string, expected: number) => {
    const [[additional]] = (await rows(s.conn, `SELECT additional_count FROM pending_print_sample WHERE sample_id = ${sampleId}`)) as [[number]];
    expect(additional).toBe(expected);
    const [[total]] = (await rows(s.conn, `SELECT specimen_total FROM sample_specimen_total WHERE sample_id = ${sampleId}`)) as [[number]];
    expect(await pageOf(s.apps.sam, sampleId)).toContain(en.record.sample.specimens.countPending(total, expected));
    const listing = await (await s.apps.sam.request(`/samples?scope=all&q=${sampleNumber}`)).text();
    expect(listing).toContain(en.listings.filters.specimensPending(expected));
    const key = await s.keyFor(3, "staff");
    const read = (await (await s.apps.sam.request(`/api/v1/samples/${sampleId}`, { headers: { authorization: `Bearer ${key}` } })).json()) as {
      sample: { specimens_pending: number; specimen_total: number };
    };
    expect(read.sample).toMatchObject({ specimens_pending: expected, specimen_total: total });
  };

  it("agrees with the next run on a settled sample whose count rose over the whole request", async () => {
    const s = await setup();
    const old = await insertCleanSample(s.conn, {
      collector_id: String(s.alice),
      kind: "'trap'",
      specimen_count: "2",
      sample_number: "'OLD-7'",
      date_start: `DATE '${SETTLED_SEASON}-07-14'`,
      date_end: `DATE '${SETTLED_SEASON}-07-14'`,
    });
    await s.conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${old}, 1, 'OLD-1'), (${old}, 2, 'OLD-2')`);
    expect((await post(s.apps.alice, `/samples/${old}/additional-specimens`, { quantity: "3", seen: "2" })).status).toBe(302);
    await s.conn.run(`UPDATE sample SET specimen_count = 5 WHERE entity_id = ${old}`);
    await agree(s, old, "OLD-7", 3);
  });

  it("agrees with the next run on an active sample whose count rose past the request", async () => {
    const s = await setup();
    expect((await post(s.apps.alice, `/samples/${s.trap}/additional-specimens`, { quantity: "3", seen: "2" })).status).toBe(302);
    await s.conn.run(`UPDATE sample SET specimen_count = 6 WHERE entity_id = ${s.trap}`);
    await agree(s, s.trap, "T-1", 3);
  });
});

describe("additional specimens through the API", () => {
  it("asks, answers with the request, reads it on the sample, and takes it back", async () => {
    const s = await setup();
    const key = await s.keyFor(1, "edit");
    const send = (path: string, body: unknown) =>
      s.apps.alice.request(`/api/v1${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const asked = await send(`/samples/${s.trap}/additional-specimens`, { quantity: 2, seen: 2, note: "a second bottle" });
    expect(asked.status).toBe(200);
    const answer = (await asked.json()) as Record<string, unknown>;
    expect(answer).toMatchObject({ sample_id: s.trap, outcome: "saved", pending: 2 });
    const read = (await (
      await s.apps.alice.request(`/api/v1/samples/${s.trap}`, { headers: { authorization: `Bearer ${key}` } })
    ).json()) as { sample: Record<string, unknown>; additional_specimens: Record<string, unknown>[] };
    expect(read.sample).toMatchObject({ specimen_count: 2, specimen_total: 2, specimens_pending: 2 });
    expect(read.additional_specimens).toMatchObject([{ request_id: answer.request_id, quantity: 2, count_seen: 2, state: "open", note: "a second bottle" }]);
    const twice = await send(`/samples/${s.trap}/additional-specimens`, { quantity: 2, seen: 2 });
    expect(twice.status).toBe(409);
    expect(((await twice.json()) as { error: string }).error).toBe("already_asked");
    const back = await send(`/additional-specimens/${answer.request_id}/withdraw`, {});
    expect(back.status).toBe(200);
    expect(await back.json()).toMatchObject({ sample_id: s.trap, outcome: "removed", pending: 0 });
  });

  it("refuses a key whose holder may not enter trap samples", async () => {
    const s = await setup();
    const key = await s.keyFor(2, "edit");
    const res = await s.apps.bob.request(`/api/v1/samples/${s.trap}/additional-specimens`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ quantity: 1, seen: 2 }),
    });
    expect(res.status).toBe(403);
    expect(await requests(s)).toEqual([]);
  });
});

// CodeRabbit's second round on beeline-3vs.10: each test fails if its concern is real.
describe("questions from review, on the page", () => {
  const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("waits for a promotion in progress, so the count it checks is the one the promotion leaves (Q4)", async () => {
    const s = await setup();
    let asked!: Promise<Response>;
    let doneEarly = false;
    await withPromotionLock(async () => {
      asked = Promise.resolve(post(s.apps.alice, `/samples/${s.trap}/additional-specimens`, { quantity: "1", seen: "2" }));
      void asked.then(() => (doneEarly = true));
      await settle(300);
      // The promotion raises the count while the request waits: places 3 and 4 have no labels.
      await s.conn.run(`UPDATE sample SET specimen_count = 4 WHERE entity_id = ${s.trap}`);
    });
    expect(doneEarly).toBe(false);
    const res = await asked;
    expect(res.status).toBe(400);
    expect(await res.text()).toBe(t.problems.unnumbered);
    expect(await requests(s)).toEqual([]);
  });

  it("answers busy when the nightly starts while the request waits its turn on the sample (b)", async () => {
    const s = await setup();
    let asked!: Promise<Response>;
    await onSample(s.trap, async () => {
      asked = Promise.resolve(post(s.apps.alice, `/samples/${s.trap}/additional-specimens`, { quantity: "1", seen: "2" }));
      await settle(100);
      s.setRunning("nightly-pipeline");
    });
    const res = await asked;
    expect(res.status).toBe(409);
    expect(await res.text()).toBe(t.problems.busy);
    expect(await requests(s)).toEqual([]);
  });
});

// The Fable merge review: the page's reads stay off the print writer, which a freeze holds a transaction open on.
describe("the sample page and the print writer", () => {
  it("asks nothing of the print connection when it shows the button to someone who may ask", async () => {
    const s = await setup();
    const { instance } = s;
    const raw = await instance.connect();
    const used: string[] = [];
    const printConn = new Proxy(raw, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          used.push(String(prop));
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const app = createApp({
      ...(await scratchPaths()),
      db: createKysely(instance),
      config: { environment: "sandbox" as const, origin: ORIGIN },
      inat: unusedInat,
      resolveSession: async () => ({ personId: s.alice, login: "alice", inatUserId: 1n, iconUrl: null }),
      conn: s.conn,
      printConn,
    });
    expect(await pageOf(app, s.trap)).toContain(t.open);
    expect(used).toEqual([]);
    // The write does use it.
    expect((await post(app, `/samples/${s.trap}/additional-specimens`, { quantity: "1", seen: "2" })).status).toBe(302);
    expect(used.length).toBeGreaterThan(0);
  });
});
