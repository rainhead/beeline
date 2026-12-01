import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { createKysely } from "../src/db.js";
import { insertCleanSample, scratchPaths } from "./helpers.js";
import { createMemoryDb } from "./helpers.js";
import { createApp } from "../src/app/server.js";
import { readOverlay, type PersonOverlayRow } from "../src/person-overlay.js";
import { readChanges } from "../src/person-change.js";
import { EMPTY_ROSTER_QUERY, listRoster } from "../src/app/roster.js";
import { applyPersonOverlay } from "../src/apply-person-overlay.js";
import { seedAdmins } from "../src/app/db.js";
import type { InatClient } from "../src/app/auth.js";

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};

/**
 * The roster screen. Sandbox, not development, because development makes
 * everyone an admin and the gate is half of what these tests check.
 */
async function rosterApp(signedIn: { personId: number; admin: boolean }) {
  const { instance, conn } = await createMemoryDb();
  await conn.run(`INSERT INTO person (entity_id, display_name, given_name, family_name)
                  VALUES (1, 'Ada Collector', 'Ada', 'Collector'),
                         (2, 'Bo Netter', 'Bo', 'Netter'),
                         (3, 'Staff Person', 'Staff', 'Person')`);
  await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login)
                  VALUES (1, 111, 'adacollects'), (3, 333, 'staffer')`);
  if (signedIn.admin) await conn.run(`INSERT INTO person_admin (person_id) VALUES (${signedIn.personId})`);

  const dir = await mkdtemp(join(tmpdir(), "roster-"));
  const overlayPath = join(dir, "person-overlay.csv");
  const changesPath = join(dir, "person-change.csv");
  const db = createKysely(instance);
  const app = createApp({
    ...(await scratchPaths()),
    db,
    config: { environment: "sandbox" as const, origin: "http://localhost:3054" },
    inat: unusedInat,
    resolveSession: async () => ({ personId: signedIn.personId, login: "whoever", iconUrl: null }),
    personOverlayPath: overlayPath,
    // Never the real log: the default is the developer's own file, and a test
    // that appended to it would be writing history nobody asked for.
    personChangesPath: changesPath,
    conn,
  });
  return { app, db, conn, overlayPath, changesPath };
}

const post = (app: Awaited<ReturnType<typeof rosterApp>>["app"], path: string, body: Record<string, string>) =>
  app.request(path, {
    method: "POST",
    headers: { origin: "http://localhost:3054", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
  });

describe("the roster screen", () => {
  let ctx: Awaited<ReturnType<typeof rosterApp>>;
  beforeEach(async () => {
    ctx = await rosterApp({ personId: 3, admin: true });
  });

  it("is admin-only, like the rest of the staff surface", async () => {
    const volunteer = await rosterApp({ personId: 1, admin: false });
    expect((await volunteer.app.request("/people")).status).toBe(403);
    expect((await volunteer.app.request("/people/1")).status).toBe(403);
    expect((await post(volunteer.app, "/people/1/admin", { admin: "yes" })).status).toBe(403);
    // And a volunteer is not invited: the nav does not offer it.
    expect(await (await volunteer.app.request("/glossary")).text()).not.toContain(`href="/people"`);
  });

  it("lists everyone, including the people who cannot sign in", async () => {
    const body = await (await ctx.app.request("/people")).text();
    expect(body).toContain("Ada Collector");
    expect(body).toContain("Bo Netter");
    expect(body).toContain("adacollects");
    // Bo has no account, which is the whole reason to show them.
    expect(body).toContain("No account");
  });

  it("is a listing of people, with no column about our own checking", async () => {
    // beeline-eyk: 'Evidence' meant something to the one person doing the
    // checking and nothing to anyone else. The columns are about people.
    const body = await (await ctx.app.request("/people")).text();
    expect(body).not.toContain("Evidence");
    expect(body).not.toContain("binding");
    // Each heading's menu is named for what it holds and no more: a column
    // that only sorts does not promise a screen-reader user a filter.
    for (const label of [
      "Person: sort",
      "iNaturalist account: sort",
      "Samples: sort",
      "Last sample: sort and filter",
      "Last seen: sort",
      "Belongs to: sort and filter",
      "Admin: filter",
      "Leads: filter",
    ]) {
      expect(body).toContain(`aria-label="${label}"`);
    }
  });

  it("draws its column menus through the same component as the record listings", async () => {
    const body = await (await ctx.app.request("/people")).text();
    const menus = body.match(/<details class="menu col-menu">/g) ?? [];
    expect(menus).toHaveLength(8);
    expect(body.match(/d="m19\.5 8\.25-7\.5 7\.5-7\.5-7\.5"/g)).toHaveLength(8);
    // Ordered by samples, highest first, by default — and says so.
    expect(body).toContain(`<th aria-sort="descending">`);
    expect(body).toMatch(/class="col-filter">.*?<button type="submit">Apply<\/button>/s);
  });

  it("never leaves a value cell empty, and says what each absence is", async () => {
    const body = await (await ctx.app.request("/people")).text();
    expect(body).not.toMatch(/<td><\/td>|<td class="nowrap"><\/td>/);
    // A bare em dash said nothing; each one now carries its meaning.
    expect(body).toContain(`<span class="visually-hidden">never</span>`);
    expect(body).toContain(`<span class="visually-hidden">Not recorded</span>`);
    expect(body).toContain(`<span class="visually-hidden">No admin rights</span>`);
    // No account is the exception, and what a reader acts on: written out.
    expect(body).toContain(`<span class="meta absent">No account</span>`);
  });

  it("prints the login and not the user id, which made every row taller", async () => {
    const body = await (await ctx.app.request("/people?q=Ada")).text();
    expect(body).toContain("<code>adacollects</code>");
    expect(body).not.toContain("111</");
  });

  it("is a listing like the others: a search box, pills, a count, a download", async () => {
    const body = await (await ctx.app.request("/people?q=Ada")).text();
    expect(body).toContain(`<input type="search" name="q" value="Ada"`);
    expect(body).toContain("Search: Ada");
    expect(body).toContain(`<span class="results-count">1 person</span>`);
    expect(body).toContain(`href="/people.csv?q=Ada"`);
    const csv = await ctx.app.request("/people.csv?q=Ada");
    expect(csv.status).toBe(200);
    const [header, row] = (await csv.text()).split("\n");
    expect(header).toBe("display_name,login,inat_user_id,samples,last_sample,last_visit,last_login,membership,atlas,admin,leads");
    expect(row).toContain("Ada Collector,adacollects,111,");
  });

  it("sorts by a column, either way", async () => {
    const asc = await (await ctx.app.request("/people?sort=name")).text();
    expect(asc.indexOf("Ada Collector")).toBeLessThan(asc.indexOf("Bo Netter"));
    const desc = await (await ctx.app.request("/people?sort=name&dir=desc")).text();
    expect(desc.indexOf("Staff Person")).toBeLessThan(desc.indexOf("Ada Collector"));
  });

  describe("active in the last 12 months (beeline-caa)", () => {
    it("counts a recent sample, and its absence", async () => {
      await insertCleanSample(ctx.conn, { collector_id: "1", date_start: "current_date - 30", date_end: "current_date - 30" });
      await insertCleanSample(ctx.conn, { collector_id: "2", date_start: "DATE '2019-06-01'", date_end: "DATE '2019-06-01'" });
      const active = await (await ctx.app.request("/people?active=active")).text();
      expect(active).toContain("Ada Collector");
      expect(active).not.toContain("Bo Netter");
      expect(active).toContain("Active: Active in the last 12 months");
      const inactive = await (await ctx.app.request("/people?active=inactive")).text();
      expect(inactive).not.toContain(">Ada Collector<");
      expect(inactive).toContain("Bo Netter");
      // Never collected and never here: not active.
      expect(inactive).toContain("Staff Person");
    });

    it("means twelve calendar months, not 360 days", async () => {
      // 362 days ago is inside the last year and outside twelve thirties.
      await insertCleanSample(ctx.conn, { collector_id: "2", date_start: "current_date - 362", date_end: "current_date - 362" });
      const active = await (await ctx.app.request("/people?active=active")).text();
      expect(active).toContain("Bo Netter");
    });

    it("counts a visit as well as a sample", async () => {
      const ctx = await rosterApp({ personId: 3, admin: true });
      await ctx.conn.run(`INSERT INTO person_activity (inat_user_id, last_seen_at) VALUES (111, now())`);
      const active = await (await ctx.app.request("/people?active=active")).text();
      expect(active).toContain("Ada Collector");
      expect(active).not.toContain("Bo Netter");
    });
  });

  it("filters by where they belong, and to the admins", async () => {
    await ctx.conn.run(`INSERT INTO person_membership (person_id, program_id)
                        VALUES (1, (SELECT entity_id FROM program WHERE code = 'OBA')), (2, (SELECT entity_id FROM program WHERE code = 'MM'))`);
    const oba = await (await ctx.app.request("/people?member=OBA")).text();
    expect(oba).toContain("Ada Collector");
    expect(oba).not.toContain("Bo Netter");
    expect(oba).toContain("Belongs to: Oregon Bee Atlas");
    const program = await (await ctx.app.request("/people?member=program")).text();
    expect(program).toContain("Bo Netter");
    expect(program).not.toContain(">Ada Collector<");
    const unrecorded = await (await ctx.app.request("/people?member=unrecorded")).text();
    expect(unrecorded).toContain("Staff Person");
    expect(unrecorded).not.toContain(">Ada Collector<");
    const admins = await (await ctx.app.request("/people?admin=1")).text();
    expect(admins).toContain("Staff Person");
    expect(admins).not.toContain(">Ada Collector<");
  });

  it("drops the checking apparatus entirely when there is nothing to check against", async () => {
    // No legacy staging — which is also this screen after cutover. Not a
    // banner explaining that verdicts are unavailable: no verdicts, no
    // filter, nothing but people.
    const body = await (await ctx.app.request("/people")).text();
    expect(body).not.toContain("Only accounts that look wrong");
    expect(body).not.toContain("do not match");
  });

  /**
   * With staging attached there is something to weigh an account against, and
   * the two shapes of wrong have to be visible without a column of their own.
   */
  describe("when an account can be weighed against the records behind it", () => {
    beforeEach(async () => {
      await ctx.conn.run(`CREATE TABLE legacy_person_map AS
        SELECT * FROM (VALUES (1, 'Ada', 'Collector'), (3, 'Staff', 'Person'))
        t(person_id, fn, ln)`);
      // Ada's account is the one her records use. Staff Person is bound to an
      // account one record mentions while forty use another — the Andony shape
      // (beeline-eft), and the whole reason this screen weighs anything.
      await ctx.conn.run(`CREATE TABLE legacy_occurrence AS
        SELECT * FROM (VALUES
          ('Ada', 'Collector', 'adacollects', '111', 5),
          ('Staff', 'Person', 'staffer', '333', 1),
          ('Staff', 'Person', 'busierlogin', '999', 40))
        t(firstName, lastName, userLogin, userId, copies),
        LATERAL range(copies)`);
    });

    it("says so on the row that is wrong, and says nothing on the ones that are not", async () => {
      const body = await (await ctx.app.request("/people")).text();
      expect(body).toContain("probably the wrong account");
      // Ada's binding is fine, and a listing of people is quiet about that.
      expect(body).not.toContain("backed");
      expect(body.match(/probably the wrong account/g)).toHaveLength(1);
    });

    it("counts them above the table, since the listing no longer sorts them first", async () => {
      // Ordered as a roster, so a wrong account on page 8 would otherwise be
      // invisible to anyone who did not already know to go looking.
      const body = await (await ctx.app.request("/people")).text();
      expect(body).toContain("1 person has an account that does not match");
      expect(body).toContain(`href="/people?suspect=1"`);
    });

    it("filters to exactly those, and stops counting once it has", async () => {
      const body = await (await ctx.app.request("/people?suspect=1")).text();
      expect(body).toContain("Staff Person");
      expect(body).not.toContain(">Ada Collector<");
      expect(body).not.toContain("does not match"); // the invitation, once taken
    });

    it("spells the doubt out where somebody acts on it", async () => {
      // The row carries a chip; the person's own page carries the sentence,
      // with the number that makes it a judgement rather than an assertion.
      const body = await (await ctx.app.request("/people/3")).text();
      expect(body).toContain("Only 1 of their records uses this account. 40 use busierlogin instead.");
    });
  });

  /**
   * A household shares one iNaturalist login, and inat_user_id is unique, so
   * only one of them can hold it. The other's row is blank where the truth is
   * "signs in as the other one" — Robert Pederson, 1,087 samples and no way
   * in, beside Gretchen who holds pandg (beeline-eyk).
   */
  it("says whose account an unbound person's records point at", async () => {
    await ctx.conn.run(`INSERT INTO person (entity_id, display_name) VALUES (4, 'Partner Pederson')`);
    await ctx.conn.run(`CREATE TABLE legacy_person_map AS
      SELECT * FROM (VALUES (1, 'Ada', 'Collector'), (4, 'Partner', 'Pederson')) t(person_id, fn, ln)`);
    await ctx.conn.run(`CREATE TABLE legacy_occurrence AS
      SELECT * FROM (VALUES ('Partner', 'Pederson', 'adacollects', '111', 9)) t(firstName, lastName, userLogin, userId, copies),
      LATERAL range(copies)`);

    const body = await (await ctx.app.request("/people?q=Partner")).text();
    expect(body).toContain("No account");
    expect(body).toContain("Their records use adacollects, which is Ada Collector&#39;s.");

    // And at length where somebody would act on it.
    const person = await (await ctx.app.request("/people/4")).text();
    expect(person).toContain("9 of their records use adacollects, which is Ada Collector&#39;s");
    expect(person).toContain("a shared login only one person can hold");
  });

  it("shows when they last collected and when they were last here", async () => {
    // Two readings of the same question — is this person still active — and
    // neither is derivable from the other: somebody can collect for years
    // without signing in, and sign in without having collected since 2019.
    await insertCleanSample(ctx.conn, {
      collector_id: "1",
      date_start: "DATE '2025-08-12'",
      date_end: "DATE '2025-08-12'",
    });
    const body = await (await ctx.app.request("/people?q=Ada")).text();
    expect(body).toContain(`aria-label="Last sample: sort and filter"`);
    expect(body).toContain(`aria-label="Last seen: sort"`);
    expect(body).toContain("Aug 12, 2025");
  });

  /**
   * "Last seen" answers from two sources of different strength, and used to
   * print them as one date. Sessions are destroyed for ordinary reasons — an
   * expiry purge, an account rebind, the beeline-ten rekey — and each one
   * silently dropped the column back to the sign-in, which for a non-expiring
   * iNat token can be months behind somebody who has been here every week
   * (beeline-dji). So the weak answer now says that it is the weak one.
   */
  describe("last seen says which evidence it is", () => {
    const visited = async (when: string) => {
      const ctx = await rosterApp({ personId: 3, admin: true });
      await ctx.conn.run(`INSERT INTO person_activity (inat_user_id, last_seen_at)
                          VALUES (111, TIMESTAMP '${when}')`);
      return ctx;
    };
    const signedIn = async (when: string) => {
      const ctx = await rosterApp({ personId: 3, admin: true });
      await ctx.conn.run(`INSERT INTO inat_sign_in (inat_user_id, login, last_login_at)
                          VALUES (111, 'adacollects', TIMESTAMP '${when}')`);
      return ctx;
    };

    it("prints a visit plain", async () => {
      const ctx = await visited("2026-03-04 09:00:00");
      const body = await (await ctx.app.request("/people?q=Ada")).text();
      expect(body).toContain("Mar 4, 2026");
      expect(body).not.toContain("sign-in only");
    });

    it("says so when all it has is a sign-in", async () => {
      const ctx = await signedIn("2026-03-04 09:00:00");
      const body = await (await ctx.app.request("/people?q=Ada")).text();
      expect(body).toContain("Mar 4, 2026");
      expect(body).toContain("sign-in only");
    });

    it("prefers the visit, and stops qualifying once there is one", async () => {
      // The sign-in is the older fact here, which is the normal shape: people
      // sign in once and then keep turning up.
      const ctx = await visited("2026-03-04 09:00:00");
      await ctx.conn.run(`INSERT INTO inat_sign_in (inat_user_id, login, last_login_at)
                          VALUES (111, 'adacollects', TIMESTAMP '2025-11-01 09:00:00')`);
      const body = await (await ctx.app.request("/people?q=Ada")).text();
      expect(body).toContain("Mar 4, 2026");
      expect(body).not.toContain("Nov 1, 2025");
      expect(body).not.toContain("sign-in only");
    });

    it("still says never when neither happened", async () => {
      const ctx = await rosterApp({ personId: 3, admin: true });
      const body = await (await ctx.app.request("/people?q=Ada")).text();
      expect(body).not.toContain("sign-in only");
      expect(body).toContain(`aria-label="Last seen: sort"`);
    });
  });

  it("has no answer for last seen rather than a wrong one, for somebody never here", async () => {
    // An em dash, not a crash and not today's date.
    const body = await (await ctx.app.request("/people?q=Bo")).text();
    expect(body).toContain(`aria-label="Last seen: sort"`);
    expect((await ctx.app.request("/people")).status).toBe(200);
  });

  it("searches by name and by login", async () => {
    expect(await (await ctx.app.request("/people?q=netter")).text()).toContain("Bo Netter");
    expect(await (await ctx.app.request("/people?q=netter")).text()).not.toContain(">Ada Collector<");
    expect(await (await ctx.app.request("/people?q=adacollects")).text()).toContain("Ada Collector");
  });

  it("reads a typed % or _ as the character itself (beeline-2k2s)", async () => {
    for (const q of ["_", "%", "a_a", "b%o"]) {
      const body = await (await ctx.app.request(`/people?q=${encodeURIComponent(q)}`)).text();
      expect(body, q).not.toContain(">Ada Collector<");
      expect(body, q).not.toContain("Bo Netter");
    }
  });

  /**
   * A person is reachable by login as well as by entity_id, and links prefer
   * the login. Neither handle is permanent, but an entity_id is a per-store
   * sequence draw (ADR 0002) that a rebuild redraws — /people/722436 was Steve
   * Lang in one promotion of the sandbox and Robert Pederson in the next —
   * while a login changes only when its owner changes it (beeline-eyk).
   */
  describe("addressing a person", () => {
    it("resolves a login, and the numeric id still works", async () => {
      const byLogin = await ctx.app.request("/people/adacollects");
      expect(byLogin.status).toBe(200);
      expect(await byLogin.text()).toContain("Ada Collector");
      // Old links keep working; nothing about this is a migration.
      const byId = await ctx.app.request("/people/1");
      expect(byId.status).toBe(200);
      expect(await byId.text()).toContain("Ada Collector");
    });

    it("matches a login case-insensitively, since a typed URL will not be cased", async () => {
      expect((await ctx.app.request("/people/AdaCollects")).status).toBe(200);
    });

    it("links to the login where there is one, and to the id where there is not", async () => {
      const body = await (await ctx.app.request("/people")).text();
      expect(body).toContain(`href="/people/adacollects"`);
      // Bo Netter has no account, so there is no login to prefer.
      expect(body).toContain(`href="/people/2"`);
    });

    it("posts back to the handle the page was asked for", async () => {
      // Rebinding an account can change the handle underneath the form, so the
      // action has to be the one the URL used, not the one it will become.
      const body = await (await ctx.app.request("/people/adacollects")).text();
      expect(body).toContain(`action="/people/adacollects/account"`);
      const res = await post(ctx.app, "/people/adacollects/admin", { admin: "yes", reason: "by login" });
      expect(res.status).toBe(200);
      const admins = await ctx.db.selectFrom("person_admin").select("person_id").execute();
      expect(admins.map((a) => a.person_id)).toContain(1);
    });

    it("404s an unknown login rather than falling back to somebody", async () => {
      expect((await ctx.app.request("/people/nobodyhere")).status).toBe(404);
    });
  });

  it("returns 404 for a person who is not there, rather than an empty page", async () => {
    expect((await ctx.app.request("/people/9999")).status).toBe(404);
  });

  it("records every decision in the overlay AND applies it, in that order", async () => {
    const res = await post(ctx.app, "/people/1/admin", { admin: "yes", reason: "runs the atlas" });
    expect(res.status).toBe(200);

    // Applied to the store...
    const admins = await ctx.db.selectFrom("person_admin").select("person_id").execute();
    expect(admins.map((a) => a.person_id)).toContain(1);

    // ...and durable, keyed by a name a rebuild reproduces rather than by the
    // entity_id, which is a per-store sequence draw.
    const saved = await readOverlay(ctx.overlayPath);
    expect(saved).toEqual([
      { person_ref: "name:Ada Collector", field: "admin", value: "yes", author: "whoever", reason: "runs the atlas" },
    ]);
  });

  /**
   * The change log (beeline-o22). The overlay above keeps one current row per
   * field, so what it cannot answer — when, what it was before, that it
   * changed twice — is what these check.
   */
  describe("and the history of it", () => {
    it("records what a decision changed, who made it, and why", async () => {
      await post(ctx.app, "/people/1/admin", { admin: "yes", reason: "runs the atlas" });

      const logged = await readChanges(ctx.changesPath);
      expect(logged).toEqual([
        expect.objectContaining({
          person_ref: "name:Ada Collector",
          field: "admin",
          old_value: "no",
          new_value: "yes",
          author: "whoever",
          source: "app",
          reason: "runs the atlas",
        }),
      ]);
      expect(Date.parse(logged[0]!.at)).not.toBeNaN();
    });

    it("keeps both edits to one field, where the overlay keeps only the last", async () => {
      await post(ctx.app, "/people/1/admin", { admin: "yes", reason: "runs the atlas" });
      await post(ctx.app, "/people/1/admin", { admin: "no", reason: "stepped back" });

      expect((await readOverlay(ctx.overlayPath)).filter((r) => r.field === "admin")).toHaveLength(1);
      expect((await readChanges(ctx.changesPath)).map((c) => [c.old_value, c.new_value, c.reason])).toEqual([
        ["no", "yes", "runs the atlas"],
        ["yes", "no", "stepped back"],
      ]);
    });

    it("records nothing for a save that changed nothing", async () => {
      // The whole form, as the screen posts it: every name field re-submitted
      // with the value it already had.
      await post(ctx.app, "/people/1/names", {
        display_name: "Ada Collector",
        given_name: "Ada",
        family_name: "Collector",
        label_name: "",
        reason: "no change",
      });
      expect(await readChanges(ctx.changesPath)).toEqual([]);
    });

    it("shows it on the person's own page", async () => {
      await post(ctx.app, "/people/1/admin", { admin: "yes", reason: "runs the atlas" });
      const body = await (await ctx.app.request("/people/adacollects")).text();
      expect(body).toContain("History");
      expect(body).toContain("runs the atlas");
    });

    it("follows a rename, so the history does not stay behind with the old name", async () => {
      await post(ctx.app, "/people/1/admin", { admin: "yes", reason: "runs the atlas" });
      await post(ctx.app, "/people/1/names", {
        display_name: "Ada Collector-Smith",
        given_name: "Ada",
        family_name: "Collector",
        label_name: "",
        reason: "married",
      });

      const body = await (await ctx.app.request("/people/adacollects")).text();
      expect(body).toContain("Ada Collector-Smith");
      expect(body).toContain("runs the atlas");
    });

    it("does not hand a namesake somebody else's history", async () => {
      // Two people called Ada Collector are two people. The one screen staff
      // use to untangle a household must not answer both their pages with the
      // entries filed under the name.
      await post(ctx.app, "/people/1/admin", { admin: "yes", reason: "runs the atlas" });
      await ctx.conn.run(`INSERT INTO person (entity_id, display_name) VALUES (4, 'Ada Collector')`);

      const twin = await (await ctx.app.request("/people/4")).text();
      expect(twin).toContain("History");
      expect(twin).not.toContain("runs the atlas");
    });

    it("says so rather than recording a clearing, when a change leaves nobody to name", async () => {
      // Unbinding the account of somebody who shares a display name: they are
      // still here, and it is the log that can no longer name them.
      await ctx.conn.run(`INSERT INTO person (entity_id, display_name) VALUES (4, 'Ada Collector')`);
      await post(ctx.app, "/people/1/account", { inat_user_id: "", reason: "wrong person" });

      expect(await readChanges(ctx.changesPath)).toEqual([]);
    });

    it("shows the newest entries on the roster, but not under a filter", async () => {
      await post(ctx.app, "/people/1/admin", { admin: "yes", reason: "runs the atlas" });

      expect(await (await ctx.app.request("/people")).text()).toContain("Recent changes");
      // A search for one person answered with somebody else's history reads
      // as a filter that leaked.
      expect(await (await ctx.app.request("/people?q=netter")).text()).not.toContain("Recent changes");
    });
  });

  it("records who granted admin, not the mechanism that carried it", async () => {
    await post(ctx.app, "/people/1/admin", { admin: "yes", reason: "runs the atlas" });
    const grant = await ctx.db.selectFrom("person_admin").where("person_id", "=", 1).selectAll().executeTakeFirst();
    expect(grant!.granted_by).toBe("whoever"); // the signed-in author, not 'overlay'
  });

  it("rebinds an account, keeping the login beside the id in the record", async () => {
    await post(ctx.app, "/people/1/account", {
      inat_user_id: "429964",
      login: "amelathopoulos",
      reason: "3,019 records file under it",
    });
    const account = await ctx.db.selectFrom("inat_account").where("person_id", "=", 1).selectAll().executeTakeFirst();
    expect(Number(account!.inat_user_id)).toBe(429964);
    expect(account!.login).toBe("amelathopoulos");
    expect((await readOverlay(ctx.overlayPath))[0]!.value).toBe("429964 amelathopoulos");
  });

  it("refuses a binding another person holds, and says why instead of failing quietly", async () => {
    // A binding already recorded, which the refused one must not replace.
    await post(ctx.app, "/people/1/account", { inat_user_id: "111", login: "adacollects", reason: "confirmed" });
    const res = await post(ctx.app, "/people/1/account", { inat_user_id: "333", login: "staffer", reason: "" });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("already bound");
    // Person 1 keeps the account they had.
    const account = await ctx.db.selectFrom("inat_account").where("person_id", "=", 1).selectAll().executeTakeFirst();
    expect(Number(account!.inat_user_id)).toBe(111);
    // And so does the file: the decision is written before it is applied,
    // and a refused one used to replace the good row for good, so the next
    // rebuild unbound them.
    expect((await readOverlay(ctx.overlayPath)).filter((r) => r.field === "inat_user_id").map((r) => r.value)).toEqual([
      "111 adacollects",
    ]);
  });

  it("unbinds, which is how someone stops being able to sign in", async () => {
    await post(ctx.app, "/people/1/account", { inat_user_id: "", reason: "wrong person" });
    expect(await ctx.db.selectFrom("inat_account").where("person_id", "=", 1).selectAll().executeTakeFirst()).toBeUndefined();
  });

  it("sets a home atlas, and refuses a code no atlas has", async () => {
    expect(await (await ctx.app.request("/people/1")).text()).not.toContain('class="atlas-mark"');
    await post(ctx.app, "/people/1/membership", { home_atlas: "WaBA", reason: "" });
    const home = await ctx.db
      .selectFrom("person_membership as pm")
      .innerJoin("program as a", "a.entity_id", "pm.program_id")
      .where("pm.person_id", "=", 1)
      .select("a.code")
      .executeTakeFirst();
    expect(home?.code).toBe("WaBA");
    // Their page carries the mark of the atlas they now belong to.
    expect(await (await ctx.app.request("/people/1")).text()).toContain(
      '<img class="atlas-mark" src="/static/atlas/WaBA.jpg" alt="Washington Bee Atlas"',
    );
    const bad = await post(ctx.app, "/people/1/membership", { home_atlas: "ZZ", reason: "" });
    expect(await bad.text()).toContain("no program with code");
  });

  // Absence has to keep meaning one thing: clearing is "nobody has said",
  // and the program is somebody saying "no member atlas" (beeline-lcl).
  it("records belonging to the program itself, which is not the same as clearing it", async () => {
    await post(ctx.app, "/people/1/membership", { home_atlas: "program", reason: "collects in Nevada" });
    // Membership names the program: Master Melittology itself, code MM.
    const row = await ctx.db
      .selectFrom("person_membership as pm")
      .innerJoin("program as pr", "pr.entity_id", "pm.program_id")
      .where("pm.person_id", "=", 1)
      .select("pr.code")
      .executeTakeFirst();
    expect(row).toEqual({ code: "MM" });

    await post(ctx.app, "/people/1/membership", { home_atlas: "", reason: "asked too soon" });
    expect(
      await ctx.db.selectFrom("person_membership").where("person_id", "=", 1).selectAll().executeTakeFirst(),
    ).toBeUndefined();
  });

  it("saves name parts, and clears the label override with a blank", async () => {
    await post(ctx.app, "/people/1/names", {
      display_name: "Ada Collector",
      given_name: "Ada",
      family_name: "Collector-Smith",
      label_name: "",
      reason: "married",
    });
    const person = await ctx.db.selectFrom("person").where("entity_id", "=", 1).selectAll().executeTakeFirst();
    expect(person!.family_name).toBe("Collector-Smith");
    expect(person!.label_name).toBeNull();
  });

  it("revoking your own admin rights takes effect on the next request", async () => {
    // The roster is the one screen that can lock its user out; better that it
    // simply works than that it pretends to and leaves a stale session admin.
    await post(ctx.app, "/people/3/admin", { admin: "no", reason: "stepping back" });
    expect((await ctx.app.request("/people")).status).toBe(403);
  });

  it("writes a file promotion can replay verbatim", async () => {
    await post(ctx.app, "/people/1/admin", { admin: "yes", reason: "" });
    const text = await readFile(ctx.overlayPath, "utf8");
    expect(text.split("\n")[0]).toBe("person_ref,field,value,author,reason");
  });
});

describe("the admin bootstrap seed", () => {
  const store = async () => {
    const { instance, conn } = await createMemoryDb();
    await conn.run(`INSERT INTO person (entity_id, display_name) VALUES (1, 'Ada Collector')`);
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (1, 111, 'adacollects')`);
    return { db: createKysely(instance), conn };
  };
  const decision = (field: string, value = "no", ref = "name:Ada Collector"): PersonOverlayRow =>
    ({ person_ref: ref, field, value, author: "staffer", reason: "" }) as PersonOverlayRow;

  it("lets a store nobody has granted anything in", async () => {
    const { db } = await store();
    expect(await seedAdmins(db, ["adacollects"], [])).toBe(1);
  });

  it("leaves someone who already holds it alone, and says so by seeding nobody", async () => {
    const { db, conn } = await store();
    await conn.run(`INSERT INTO person_admin (person_id) VALUES (1)`);
    expect(await seedAdmins(db, ["adacollects"], [])).toBe(0);
  });

  it("does not resurrect a revocation of this person", async () => {
    // The table alone cannot tell "never granted" from "deliberately revoked".
    // The overlay can, because every decision lands there first — so revoking
    // someone on the checked-in list stays revoked across a restart.
    const { db } = await store();
    expect(await seedAdmins(db, ["adacollects"], [decision("admin")])).toBe(0);
    expect(await seedAdmins(db, ["adacollects"], [decision("admin", "no", "inat:111")])).toBe(0);
  });

  it("is not put off by decisions about anything else", async () => {
    const { db } = await store();
    expect(await seedAdmins(db, ["adacollects"], [decision("home_atlas")])).toBe(1);
  });

  it("skips a login with no account rather than failing the boot", async () => {
    const { db } = await store();
    expect(await seedAdmins(db, ["adacollects", "nobody-here"], [])).toBe(1);
  });

  // What locked the sandbox out on 2026-08-28. db:reseed does not carry
  // person_admin, so a reseeded store rebuilds the roster from the overlay
  // alone — and the only admin decision anyone had written was a grant to one
  // new staff member. Her row alone made the table non-empty and the overlay
  // non-silent, which under the old all-or-nothing guard disabled the
  // bootstrap for everyone who had only ever been in it.
  it("re-grants the checked-in list after a reseed leaves somebody else's grant standing", async () => {
    const { db, conn } = await store();
    await conn.run(`INSERT INTO person (entity_id, display_name) VALUES (2, 'Nora Jacobi')`);
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (2, 222, 'norajacobi')`);
    // Promotion applied her grant; nobody else has a row.
    await conn.run(`INSERT INTO person_admin (person_id, granted_by) VALUES (2, 'rainhead')`);
    expect(await seedAdmins(db, ["adacollects"], [decision("admin", "yes", "name:Nora Jacobi")])).toBe(1);
    const rows = await db.selectFrom("person_admin").select("person_id").orderBy("person_id").execute();
    expect(rows.map((r) => r.person_id)).toEqual([1, 2]);
  });

  // The same bug's quietest symptom: an account backfilled after the seed ran
  // meant that person was never an admin at all, because the roster was no
  // longer empty and the seed refused to top it up.
  it("tops up someone whose account arrived after the first seed", async () => {
    const { db, conn } = await store();
    await conn.run(`INSERT INTO person_admin (person_id, granted_by) VALUES (1, 'seed')`);
    await conn.run(`INSERT INTO person (entity_id, display_name) VALUES (3, 'Caleb Lankford')`);
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (3, 333, 'clankford')`);
    expect(await seedAdmins(db, ["adacollects", "clankford"], [])).toBe(1);
    const rows = await db.selectFrom("person_admin").select("person_id").orderBy("person_id").execute();
    expect(rows.map((r) => r.person_id)).toEqual([1, 3]);
  });
});

// beeline-oyl. Staff grant it, not the person represented — who by definition
// cannot sign in, which is the whole reason the grant exists.
describe("granting one person reach over another", () => {
  let ctx: Awaited<ReturnType<typeof rosterApp>>;
  beforeEach(async () => {
    ctx = await rosterApp({ personId: 3, admin: true });
  });

  it("keeps the grant that stood, in the store and in the file, when a later one is refused", async () => {
    await post(ctx.app, "/people/adacollects/delegate", { acts_for: "name:Bo Netter", reason: "one household" });
    const res = await post(ctx.app, "/people/adacollects/delegate", { acts_for: "name:Nobody At All", reason: "" });
    expect(await res.text()).toContain("no person named");
    const grants = await (await ctx.conn.run(`SELECT count(*) FROM person_delegate WHERE person_id = 1`)).getRows();
    expect(grants).toEqual([[1n]]);
    // The decision is written before it is applied, and the refused row used
    // to replace the one that stood under the same key, so the next rebuild
    // replayed the refusal and the grant was gone.
    expect((await readOverlay(ctx.overlayPath)).filter((r) => r.field === "acts_for").map((r) => r.value)).toEqual([
      "name:Bo Netter",
    ]);
  });

  it("leaves nothing in the file when a first grant is refused, so no rebuild replays the refusal", async () => {
    const res = await post(ctx.app, "/people/adacollects/delegate", { acts_for: "name:Nobody At All", reason: "" });
    expect(await res.text()).toContain("no person named");
    const grants = await (await ctx.conn.run(`SELECT count(*) FROM person_delegate WHERE person_id = 1`)).getRows();
    expect(grants).toEqual([[0n]]);
    // With no earlier row to put back, the refused row itself has to go, or
    // every rebuild would replay and refuse it again (CodeRabbit, this branch).
    expect((await readOverlay(ctx.overlayPath)).filter((r) => r.field === "acts_for")).toEqual([]);
  });

  it("records the grant in the overlay and applies it to the store", async () => {
    const res = await post(ctx.app, "/people/adacollects/delegate", {
      acts_for: "name:Bo Netter",
      reason: "one household, one login",
    });
    expect(res.status).toBe(200);

    const written = await readOverlay(ctx.overlayPath);
    expect(written).toContainEqual(
      expect.objectContaining({
        person_ref: "name:Ada Collector",
        field: "acts_for",
        value: "name:Bo Netter",
        author: "whoever",
        reason: "one household, one login",
      }) as unknown as PersonOverlayRow,
    );
    const applied = await ctx.conn.run(
      `SELECT p.display_name FROM person_delegate d JOIN person p ON p.entity_id = d.acts_for_id
       WHERE d.person_id = 1`,
    );
    expect((await applied.getRows()).flat()).toEqual(["Bo Netter"]);
  });

  it("shows the current grant back in the form, in the words the overlay uses", async () => {
    await post(ctx.app, "/people/adacollects/delegate", { acts_for: "name:Bo Netter", reason: "" });
    const page = await (await ctx.app.request("/people/adacollects")).text();
    expect(page).toContain('value="name:Bo Netter"');
  });

  it("revokes every grant on an empty field", async () => {
    await post(ctx.app, "/people/adacollects/delegate", { acts_for: "name:Bo Netter", reason: "" });
    await post(ctx.app, "/people/adacollects/delegate", { acts_for: "", reason: "moved out" });
    const rows = await (await ctx.conn.run(`SELECT count(*) FROM person_delegate`)).getRows();
    expect(rows.flat()).toEqual([0n]);
  });

  it("reports a reference that names nobody instead of guessing", async () => {
    const res = await post(ctx.app, "/people/adacollects/delegate", {
      acts_for: "name:Nobody At All",
      reason: "",
    });
    // The apostrophes come back HTML-escaped, which is the point of rendering
    // the reason rather than interpolating it.
    expect(await res.text()).toContain("no person named &#39;Nobody At All&#39;");
  });
});

describe("recording who leads a program", () => {
  let ctx: Awaited<ReturnType<typeof rosterApp>>;
  beforeEach(async () => {
    ctx = await rosterApp({ personId: 3, admin: true });
  });

  /** The dropdown's form, and a pill's ×: one change each, as the page sends it. */
  const change = (person: string, change: "add" | "remove", program: string, reason = "") =>
    post(ctx.app, `/people/${person}/leads`, { change, program, reason });
  const add = (person: string, ...programs: string[]) =>
    programs.reduce<Promise<unknown>>((done, code) => done.then(() => change(person, "add", code)), Promise.resolve());

  const ledBy = async (code: string) =>
    (
      await (
        await ctx.conn.run(
          `SELECT p.display_name FROM program_lead pl
           JOIN program pr ON pr.entity_id = pl.program_id
           JOIN person p ON p.entity_id = pl.person_id
           WHERE pr.code = '${code}' ORDER BY 1`,
        )
      ).getRows()
    ).flat();

  it("knows every atlas as a program, and the two programs that are not atlases", async () => {
    // An atlas is a program with a region, which the view atlas lists.
    const programs = await (
      await ctx.conn.run(`SELECT code, EXISTS (SELECT 1 FROM atlas_region r WHERE r.atlas_id = program.entity_id) FROM program ORDER BY code`)
    ).getRows();
    expect(programs).toEqual([
      ["BC", true],
      ["BLM", false],
      ["ID", true],
      ["MM", false],
      ["NM", true],
      ["NWR", false],
      ["OBA", true],
      ["WaBA", true],
    ]);
  });

  it("records the whole set in the overlay, sorted, and applies it", async () => {
    await add("adacollects", "WaBA");
    const res = await change("adacollects", "add", "MM", "also runs the program volunteers");
    expect(res.status).toBe(200);
    expect(await readOverlay(ctx.overlayPath)).toContainEqual(
      expect.objectContaining({
        person_ref: "name:Ada Collector",
        field: "leads",
        value: "MM;WaBA",
        author: "whoever",
      }) as unknown as PersonOverlayRow,
    );
    expect(await ledBy("WaBA")).toEqual(["Ada Collector"]);
    expect(await ledBy("MM")).toEqual(["Ada Collector"]);
  });

  it("lets a program have several leads, and a removal touches only this person's", async () => {
    await add("adacollects", "WaBA");
    await add("staffer", "WaBA", "OBA");
    await change("staffer", "remove", "WaBA", "handed Washington back");
    expect(await ledBy("WaBA")).toEqual(["Ada Collector"]);
    expect(await ledBy("OBA")).toEqual(["Staff Person"]);
  });

  it("removing the last program leaves them leading nothing", async () => {
    await add("adacollects", "WaBA");
    await change("adacollects", "remove", "WaBA", "stepped down");
    expect((await (await ctx.conn.run(`SELECT count(*) FROM program_lead`)).getRows()).flat()).toEqual([0n]);
    const leads = (await readOverlay(ctx.overlayPath)).filter((r) => r.field === "leads");
    expect(leads.map((r) => [r.value, r.reason])).toEqual([["", "stepped down"]]);
  });

  it("refuses a code no program has, and changes nothing — the overlay included", async () => {
    await add("adacollects", "WaBA");
    const res = await change("adacollects", "add", "XX");
    expect(await res.text()).toContain("no program with code &#39;XX&#39;");
    expect(await ledBy("WaBA")).toEqual(["Ada Collector"]);
    // The last good decision is still the one a rebuild would replay.
    const leads = (await readOverlay(ctx.overlayPath)).filter((r) => r.field === "leads");
    expect(leads.map((r) => r.value)).toEqual(["WaBA"]);
  });

  it("keeps a lead it already holds when the overlay is replayed", async () => {
    await add("adacollects", "WaBA");
    await ctx.conn.run(`UPDATE program_lead SET granted_at = TIMESTAMPTZ '2026-01-01 00:00:00Z'`);
    await applyPersonOverlay(ctx.conn, await readOverlay(ctx.overlayPath));
    const kept = await ctx.conn.run(
      `SELECT granted_at = TIMESTAMPTZ '2026-01-01 00:00:00Z' FROM program_lead`,
    );
    expect((await kept.getRows()).flat()).toEqual([true]);
  });

  it("shows what they lead as pills, and offers only the rest in the dropdown", async () => {
    const none = await (await ctx.app.request("/people/adacollects")).text();
    expect(none).toContain("Leads no program");
    await add("adacollects", "NM", "BLM");
    const page = await (await ctx.app.request("/people/adacollects")).text();
    expect(page).not.toContain("Leads no program");
    expect(page).toContain('aria-label="Stop leading New Mexico Bee Atlas"');
    expect(page).toContain('aria-label="Stop leading BLM surveys"');
    const dropdown = page.slice(page.indexOf('<select id="program"'), page.indexOf("</select>", page.indexOf('<select id="program"')));
    expect(dropdown).toContain('value="WaBA"');
    expect(dropdown).not.toContain('value="NM"');
    expect(dropdown).not.toContain('value="BLM"');
  });

  it("says what changed in the person's history", async () => {
    await change("adacollects", "add", "WaBA", "new lead");
    expect(await readChanges(ctx.changesPath)).toContainEqual(
      expect.objectContaining({ field: "leads", old_value: "", new_value: "WaBA", author: "whoever", reason: "new lead" }),
    );
  });

  it("shows leads in the roster, filters to one program's or anyone's, and puts them in the CSV", async () => {
    await add("adacollects", "WaBA", "MM");
    await add("staffer", "OBA");
    const all = await (await ctx.app.request("/people")).text();
    // The column says WABA, as the atlas writes it; the filter below still takes the code (beeline-uiar).
    expect(all).toContain("<td>MM, WABA</td>");
    const washington = await (await ctx.app.request("/people?lead=WaBA")).text();
    expect(washington).toContain(">Ada Collector<");
    expect(washington).not.toContain(">Staff Person<");
    expect(washington).toContain("Washington Bee Atlas");
    const anyLead = await (await ctx.app.request("/people?lead=any")).text();
    expect(anyLead).toContain(">Ada Collector<");
    expect(anyLead).toContain(">Staff Person<");
    expect(anyLead).not.toContain(">Bo Netter<");
    // A code that names no program is no filter, not an empty roster.
    expect(await (await ctx.app.request("/people?lead=XX")).text()).toContain(">Bo Netter<");
    const csv = await (await ctx.app.request("/people.csv?lead=WaBA")).text();
    expect(csv).toContain(",MM;WaBA");
  });
});

describe("what a person's page says they collected (beeline-q1hx)", () => {
  /** A sample with `printed` specimen rows, collected by the people named in order. */
  async function sampleOf(ctx: Awaited<ReturnType<typeof rosterApp>>, number: string, collectors: number[], printed: number, count = printed) {
    const id = await insertCleanSample(ctx.conn, {
      sample_number: `'${number}'`,
      specimen_count: String(count),
      collector_id: String(collectors[0]),
    });
    for (const [i, person] of collectors.slice(1).entries()) {
      await ctx.conn.run(`INSERT INTO sample_collector (sample_id, person_id, position) VALUES (${id}, ${person}, ${i + 2})`);
    }
    for (let n = 1; n <= printed; n++) {
      await ctx.conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${id}, ${n})`);
    }
    return id;
  }

  async function fixture() {
    const ctx = await rosterApp({ personId: 3, admin: true });
    await sampleOf(ctx, "1", [1], 2); // Ada alone
    await sampleOf(ctx, "2", [2, 1], 3); // Bo's, with Ada second
    await sampleOf(ctx, "3", [2], 4); // Bo alone
    await sampleOf(ctx, "4", [1], 0, 5); // Ada's, five specimens counted and none printed yet
    return ctx;
  }

  it("counts specimens, not samples, on any position of the collector list, and links to the listing that shows the same number", async () => {
    const ctx = await fixture();
    const body = await (await ctx.app.request("/people/adacollects")).text();
    // 2 + 3 printed rows; the unprinted sample's count of 5 is not a specimen yet.
    expect(body).toContain(`>5 specimens collected</a>`);
    expect(body).toContain(`href="/specimens?scope=all&amp;collector=adacollects"`);
    expect(body).toContain("from 3 samples, 2 as primary collector");
    const listing = await (await ctx.app.request("/specimens?scope=all&collector=adacollects")).text();
    expect(listing).toContain("5 specimens");
  });

  it("links to the iNaturalist profile by login", async () => {
    const ctx = await fixture();
    const body = await (await ctx.app.request("/people/adacollects")).text();
    expect(body).toContain(`href="https://www.inaturalist.org/people/adacollects"`);
  });

  it("gives a person with no login the count by their own collector rows, and neither link", async () => {
    const ctx = await fixture();
    const body = await (await ctx.app.request("/people/2")).text();
    expect(body).toContain("7 specimens collected");
    expect(body).not.toContain(`>7 specimens collected</a>`);
    expect(body).not.toContain("inaturalist.org/people");
  });
});

describe("paging through people who tie on every sort key", () => {
  it("shows each person exactly once, because the order ends in the person's id", async () => {
    const { instance, conn } = await createMemoryDb();
    // 120 people with the same name and the same number of samples (none): without a last key the order among them is the engine's to choose, and a page boundary can repeat one and skip another.
    const values = Array.from({ length: 120 }, (_, i) => `(${1000 + i}, 'Same Name', 'Same', 'Name')`).join(", ");
    await conn.run(`INSERT INTO person (entity_id, display_name, given_name, family_name) VALUES ${values}`);
    const db = createKysely(instance);
    const seen: number[] = [];
    for (const sort of ["samples", "name"] as const) {
      seen.length = 0;
      for (let page = 1; page <= 3; page++) {
        const listed = await listRoster(db, { ...EMPTY_ROSTER_QUERY, sort, dir: "desc", page });
        seen.push(...listed.rows.map((r) => r.person_id));
      }
      expect(seen).toHaveLength(120);
      expect(new Set(seen).size).toBe(120);
      // Everyone ties on the sort keys, so the id alone decides the order.
      expect(seen).toEqual([...seen].sort((a, b) => a - b));
    }
  });
});
