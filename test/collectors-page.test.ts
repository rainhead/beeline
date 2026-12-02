import { describe, expect, it } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { createKysely } from "../src/db.js";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { en } from "../src/app/messages/en.js";
import { duckdbReader } from "../src/person-change.js";
import { readSampleChanges, recordSampleChanges } from "../src/sample-change.js";
import { createMemoryDb, insertCleanSample, rows, scratchPaths } from "./helpers.js";

/**
 * Staff changing who collected a sample from the Change link on its page
 * (beeline-v0j): who is offered it, what checking a change shows, what saving
 * does, and what each refusal says.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};
const ORIGIN = "http://localhost:3054";
const t = en.collectorsEdit;
/** The text as the page writes it into HTML. */
const esc = (text: string) => text.replaceAll("'", "&#39;");

async function person(conn: DuckDBConnection, name: string, account?: { login: string; userId: number }): Promise<number> {
  const id = (await rows(conn, `INSERT INTO person (display_name) VALUES ('${name}') RETURNING entity_id`))[0]![0] as number;
  if (account !== undefined) await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${id}, ${account.userId}, '${account.login}')`);
  return Number(id);
}

async function setup() {
  const { instance, conn } = await createMemoryDb();
  const alice = await person(conn, "Alice Adams", { login: "alice", userId: 1 });
  const bob = await person(conn, "Bob Brown");
  const cora = await person(conn, "Cora Cole", { login: "cora", userId: 2 });
  const sam = await person(conn, "Sam Staff", { login: "samstaff", userId: 3 });
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${sam})`);
  const sample = await insertCleanSample(conn, { collector_id: String(alice), sample_number: "'7'" });
  // A label on paper naming Alice, so that a change has something to reprint.
  await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${sample}, 1)`);
  const base = await scratchPaths();
  // A store that was built, as production was, with the change log's baseline taken.
  await conn.run("INSERT INTO schema_migration (name) VALUES ('0001-a-store-that-was-built.sql')");
  await recordSampleChanges(duckdbReader(conn), { log: base.sampleChangesPath, state: base.sampleStatePath }, { source: "observation_promotion" });
  const as = (personId: number, login: string, running?: string) => {
    const app = createApp({
      ...base,
      db: createKysely(instance),
      config: { environment: "sandbox" as const, origin: ORIGIN },
      inat: unusedInat,
      resolveSession: async () => ({ personId, login, iconUrl: null }),
      conn,
      printConn: conn,
      jobs: { list: [], start: async () => false, running: () => running ?? null },
    });
    const post = (path: string, fields: [string, string][]) =>
      app.request(path, { method: "POST", headers: { origin: ORIGIN }, body: new URLSearchParams(fields) });
    return { app, post };
  };
  return { conn, sample, base, people: { alice, bob, cora, sam }, as, staff: as(sam, "samstaff"), alice: as(alice, "alice") };
}

const list = async (conn: DuckDBConnection, id: number) =>
  (await rows(conn, `SELECT p.display_name FROM sample_collector c JOIN person p ON p.entity_id = c.person_id WHERE c.sample_id = ${id} ORDER BY c.position`)).map(([n]) => n);

describe("the Change link and page for a sample's collectors", () => {
  it("offers the link to staff only, and the page likewise", async () => {
    const s = await setup();
    const href = `/samples/${s.sample}/collectors`;
    expect(await (await s.staff.app.request(`/samples/${s.sample}`)).text()).toContain(href);
    expect(await (await s.alice.app.request(`/samples/${s.sample}`)).text()).not.toContain(href);
    const form = await s.staff.app.request(href);
    expect(form.status).toBe(200);
    expect(await form.text()).toContain("Alice Adams");
    expect((await s.alice.app.request(href)).status).toBe(404);
    expect((await s.alice.post(href, [["collector", "Bob Brown"]])).status).toBe(404);
    expect(await list(s.conn, s.sample)).toEqual(["Alice Adams"]);
  });

  it("checks a change without saving it, showing the list, the warnings and that nobody can sign in", async () => {
    const s = await setup();
    const res = await s.staff.post(`/samples/${s.sample}/collectors`, [["collector", "Bob Brown"]]);
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).toContain(t.resultHeading);
    expect(text).toContain("Bob Brown would be the first collector, in place of Alice Adams");
    expect(text).toContain("1 label on paper print the old collectors");
    expect(text).toContain(esc(t.nobodySignsIn));
    expect(text).toContain(t.confirm);
    expect(await list(s.conn, s.sample)).toEqual(["Alice Adams"]);
  });

  it("does not say nobody can sign in when a collector who has an account stays, or someone acts for a collector who has none", async () => {
    const s = await setup();
    const kept = await (await s.staff.post(`/samples/${s.sample}/collectors`, [["collector", "Bob Brown"], ["collector", "Cora Cole"]])).text();
    expect(kept).not.toContain(esc(t.nobodySignsIn));
    await s.conn.run(`INSERT INTO person_delegate (person_id, acts_for_id) VALUES (${s.people.cora}, ${s.people.bob})`);
    const acted = await (await s.staff.post(`/samples/${s.sample}/collectors`, [["collector", "Bob Brown"]])).text();
    expect(acted).not.toContain(esc(t.nobodySignsIn));
  });

  it("shows the collectors the preview was worked out from in the form that saves", async () => {
    const s = await setup();
    const text = await (await s.staff.post(`/samples/${s.sample}/collectors`, [["collector", "Bob Brown"]])).text();
    expect(text).toContain(`name="was" value="${s.people.alice}"`);
  });

  it("saves the people the preview showed, even if their name has since moved to someone else", async () => {
    const s = await setup();
    const preview = await (await s.staff.post(`/samples/${s.sample}/collectors`, [["collector", "Bob Brown"]])).text();
    expect(preview).toContain(`name="collector" value="${s.people.bob}"`);
    // Between the preview and the save, Bob is renamed and Cora takes his old name.
    await s.conn.run(`UPDATE person SET display_name = 'Robert Brown' WHERE entity_id = ${s.people.bob}`);
    await s.conn.run(`UPDATE person SET display_name = 'Bob Brown' WHERE entity_id = ${s.people.cora}`);
    await s.staff.post(`/samples/${s.sample}/collectors`, [
      ["confirm", "1"],
      ["collector", String(s.people.bob)],
      ["was", String(s.people.alice)],
    ]);
    expect(await list(s.conn, s.sample)).toEqual(["Robert Brown"]);
  });

  it("saves the confirmed list with a history entry and returns to the sample with a saved message", async () => {
    const s = await setup();
    const res = await s.staff.post(`/samples/${s.sample}/collectors`, [
      ["collector", "Cora Cole"], ["collector", "Alice Adams"], ["was", String(s.people.alice)], ["confirm", "1"], ["note", "Cora led"],
    ]);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/samples/${s.sample}?collectors=saved`);
    expect(await list(s.conn, s.sample)).toEqual(["Cora Cole", "Alice Adams"]);
    // The history entry was written, credited to the staff member with their reason.
    const logged = (await readSampleChanges(s.base.sampleChangesPath)).filter((c) => c.source !== "observation_promotion");
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.map((c) => [c.field, c.author, c.reason])).toContainEqual(["collector", "samstaff", "Cora led"]);
    const back = await (await s.staff.app.request(res.headers.get("location")!)).text();
    expect(back).toContain(t.saved);
    expect(back).toContain("Cora Cole");
    expect(await (await s.staff.app.request(`/samples/${s.sample}`)).text()).not.toContain(t.saved);
  });

  it("refuses a confirmation whose preview was of a different list, and saves nothing", async () => {
    const s = await setup();
    const href = `/samples/${s.sample}/collectors`;
    // The preview showed Bob first; the sample has Alice, as the page said when it was asked.
    const stale = await s.staff.post(href, [["collector", "Cora Cole"], ["was", String(s.people.bob)], ["confirm", "1"]]);
    expect(stale.status).toBe(409);
    expect(await stale.text()).toContain(esc(t.refused.changed));
    // A confirmation naming no list at all is stale too, since the sample has a collector.
    expect((await s.staff.post(href, [["collector", "Cora Cole"], ["confirm", "1"]])).status).toBe(409);
    expect(await list(s.conn, s.sample)).toEqual(["Alice Adams"]);
    // Someone else changes the collectors between the preview and the confirmation.
    await s.conn.run(`UPDATE sample_collector SET person_id = ${s.people.bob} WHERE sample_id = ${s.sample}`);
    const after = await s.staff.post(href, [["collector", "Cora Cole"], ["was", String(s.people.alice)], ["confirm", "1"]]);
    expect(await after.text()).toContain(esc(t.refused.changed));
    expect(await list(s.conn, s.sample)).toEqual(["Bob Brown"]);
  });

  it("says an observation is tied when one finds the sample through an account other than its observer's", async () => {
    const s = await setup();
    const [[start]] = (await rows(s.conn, `SELECT strftime(date_start, '%Y-%m-%d') FROM sample WHERE entity_id = ${s.sample}`)) as [[string]];
    await s.conn.run(`UPDATE sample SET inat_observation_id = 500 WHERE entity_id = ${s.sample}`);
    await s.conn.run(
      `INSERT INTO observation_field (inat_id, user_id, user_login, sample_number_raw, specimen_count_raw, observed_on) VALUES
         (500, 99, 'host', '7', '1', DATE '${start}'), (501, 1, 'alice', '7', '1', DATE '${start}')`,
    );
    const res = await s.staff.post(`/samples/${s.sample}/collectors`, [["collector", "Cora Cole"]]);
    expect(res.status).toBe(409);
    expect(await res.text()).toContain(esc(t.refused.observation_tied));
    expect(await list(s.conn, s.sample)).toEqual(["Alice Adams"]);
  });

  it("says so when nothing would change", async () => {
    const s = await setup();
    expect(await (await s.staff.post(`/samples/${s.sample}/collectors`, [["collector", "Alice Adams"]])).text()).toContain(esc(t.unchanged));
  });

  it("refuses with a sentence and saves nothing, for each way it can be refused", async () => {
    const s = await setup();
    const href = `/samples/${s.sample}/collectors`;
    const unknown = await s.staff.post(href, [["collector", "Nobody Atall"], ["confirm", "1"]]);
    expect(unknown.status).toBe(400);
    expect(await unknown.text()).toContain("Nothing was saved.");
    // Bob already has sample 7 on this day: the number is the first collector's for the day.
    await insertCleanSample(s.conn, { collector_id: String(s.people.bob), sample_number: "'7'" });
    const taken = await s.staff.post(href, [["collector", "Bob Brown"]]);
    expect(taken.status).toBe(409);
    expect(await taken.text()).toContain(esc(t.refused.number_taken));
  });

  it("refuses a sample that a print run which has not printed holds", async () => {
    const s = await setup();
    const href = `/samples/${s.sample}/collectors`;
    await s.conn.run(`INSERT INTO print_run (prepared_by) SELECT min(entity_id) FROM person`);
    await s.conn.run(
      `INSERT INTO printed_label (print_run_id, specimen_id, sheet, cell, location_text, coordinates_text, date_text,
                                  collector_text, method_text, number_text, latitude, longitude, date_start, date_end)
       SELECT (SELECT max(entity_id) FROM print_run), sp.entity_id, 1, 0, 'l', 'c', 'd', 'c', 'm', 'n', 46.0646, -118.343, s.date_start, s.date_end
       FROM specimen sp JOIN sample s ON s.entity_id = sp.sample_id WHERE sp.sample_id = ${s.sample}`,
    );
    const held = await s.staff.post(href, [["collector", "Alice Adams"], ["collector", "Cora Cole"], ["confirm", "1"]]);
    expect(await held.text()).toContain(esc(t.refused.in_print_run));
    expect(await list(s.conn, s.sample)).toEqual(["Alice Adams"]);
  });

  it("says Beeline is busy while a nightly run rewrites samples", async () => {
    const s = await setup();
    const busy = s.as(s.people.sam, "samstaff", "nightly-pipeline");
    const res = await busy.post(`/samples/${s.sample}/collectors`, [["collector", "Bob Brown"], ["confirm", "1"]]);
    expect(await res.text()).toContain(esc(t.refused.busy));
    expect(await list(s.conn, s.sample)).toEqual(["Alice Adams"]);
  });
});
