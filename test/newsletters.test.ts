import { existsSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { createKysely } from "../src/db.js";
import type { InatClient } from "../src/app/auth.js";
import { createKey } from "../src/app/api-keys.js";
import { MAX_IMAGE_BYTES, MAX_ISSUE_BODY_BYTES, MAX_ISSUE_IMAGES } from "../src/app/api-newsletters.js";
import { sha256Hex } from "../src/app/newsletter-files.js";
import { mayReadNewsletter, pacificDay } from "../src/app/newsletters.js";
import { IMPERSONATING_COOKIE } from "../src/app/acting.js";
import { en } from "../src/app/messages/en.js";
import { createApp } from "../src/app/server.js";
import { createMemoryDb, rows, scratchPaths } from "./helpers.js";

/**
 * The communique on the site (beeline-2zej.7): the API a program on a workstation sends issues to, and the pages
 * that show them. Every issue, name and address here is made up, since the repository is public and a real issue
 * carries Zoom passcodes and phone numbers.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};

const SENDER = "editor@example.org";
const MARKER = "SOURCE-HTML-MARKER-7f3a";

// A one pixel PNG, and the first bytes of a JPEG, a GIF and a WebP: all the type check reads.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.from("JFIF-made-up")]);
const GIF = Buffer.from("GIF89a-made-up");
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([4, 0, 0, 0]), Buffer.from("WEBPmade-up")]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

let instance: DuckDBInstance;
let conn: DuckDBConnection;

type Who = "ada" | "sam";
const ids = { ada: 0, sam: 0 };
const who: { current: Who | null } = { current: "ada" };

beforeEach(async () => {
  ({ instance, conn } = await createMemoryDb());
  const person = async (name: string, login: string, uid: number) => {
    const [[id]] = (await rows(conn, `INSERT INTO person (display_name) VALUES ('${name}') RETURNING entity_id`)) as [[number]];
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${id}, ${uid}, '${login}')`);
    return Number(id);
  };
  ids.ada = await person("Ada Volunteer", "adavolunteer", 901);
  ids.sam = await person("Sam Staff", "samstaff", 902);
  await conn.run(`INSERT INTO person_admin (person_id, granted_by) VALUES (${ids.sam}, 'test')`);
  who.current = "ada";
});

async function fixture() {
  const db = createKysely(instance);
  const paths = await scratchPaths();
  const app = createApp({
    ...paths,
    db,
    // Sandbox rather than development, which makes everybody staff.
    config: { environment: "sandbox" as const, origin: "http://localhost:3054", exportsDir: join(paths.newsletterFilesDir, "..", "exports") },
    inat: unusedInat,
    resolveSession: async () => (who.current === null ? null : { personId: ids[who.current], login: who.current, iconUrl: null }),
  });
  const keys = {
    staff: (await createKey(db, { inatUserId: 902, name: "t", scope: "staff", lifetimeDays: 30, offered: ["read", "edit", "staff"] })) as { key: string },
    staffRead: (await createKey(db, { inatUserId: 902, name: "t", scope: "read", lifetimeDays: 30, offered: ["read", "edit", "staff"] })) as { key: string },
    // A staff-scoped key held by somebody who is not staff.
    notStaff: (await createKey(db, { inatUserId: 901, name: "t", scope: "staff", lifetimeDays: 30, offered: ["read", "edit", "staff"] })) as { key: string },
  };
  const api = (key: string | null, method: string, path: string, body?: unknown) =>
    app.request(`/api/v1${path}`, {
      method,
      headers: { ...(key === null ? {} : { authorization: `Bearer ${key}` }), "content-type": "application/json" },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
  const send = (body: Record<string, unknown>, key: string | null = keys.staff.key) => api(key, "POST", "/newsletters/communique/issues", body);
  const senders = (addresses: string[]) => api(keys.staff.key, "PUT", "/newsletters/communique/senders", { addresses });
  return { app, db, paths, keys, api, send, senders };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A made-up issue; each call is a distinct message. */
let counter = 0;
const issue = (over: Record<string, unknown> = {}) => {
  counter += 1;
  return {
    message_id: `<made-up-${counter}@example.org>`,
    sent_at: "2026-12-01T16:30:00Z",
    subject: `Weekly communique number ${counter}`,
    sender: `Pat Editor <${SENDER}>`,
    html: `<p>Hello from issue ${counter}.</p><!-- ${MARKER} -->`,
    text: `Hello from issue ${counter}.`,
    images: [],
    ...over,
  };
};

const image = (cid: string, bytes: Buffer, content_type = "image/png") => ({ cid, content_type, base64: bytes.toString("base64") });

/** Make the sender acceptable, send an issue, and give back the answer. */
async function post(f: Fixture, over: Record<string, unknown> = {}) {
  await f.senders([SENDER]);
  const res = await f.send(issue(over));
  return { res, body: (await res.json()) as any };
}

const count = async (table: string) => Number(((await rows(conn, `SELECT count(*) FROM ${table}`)) as [[bigint]])[0][0]);

const get = async (f: Fixture, path: string) => {
  const res = await f.app.request(path);
  return { res, html: await res.text() };
};

const COMMUNIQUE = "/programs/MM/communique";
/** What the app answers anyone signed out. */
const SIGNED_OUT_STATUS = 401;

describe("the API: who may send", () => {
  it("needs a key, and a staff key held by someone who is staff", async () => {
    const f = await fixture();
    await f.senders([SENDER]);
    expect((await f.send(issue(), null)).status).toBe(401);
    expect((await f.send(issue(), f.keys.staffRead.key)).status).toBe(403);
    expect((await f.send(issue(), f.keys.notStaff.key)).status).toBe(403);
    expect(await count("newsletter_issue")).toBe(0);
    expect((await f.send(issue())).status).toBe(201);
  });

  it("answers 404 for a newsletter that does not exist, and the senders and withdrawal need staff too", async () => {
    const f = await fixture();
    expect((await f.api(f.keys.staff.key, "POST", "/newsletters/nothing/issues", issue())).status).toBe(404);
    expect((await f.api(f.keys.notStaff.key, "PUT", "/newsletters/communique/senders", { addresses: [SENDER] })).status).toBe(403);
    expect((await f.api(f.keys.notStaff.key, "GET", "/newsletters/communique/senders")).status).toBe(403);
    expect((await f.api(f.keys.notStaff.key, "POST", "/newsletters/communique/issues/1/withdrawal", {})).status).toBe(403);
  });

  it("refuses a sender that is not on the newsletter's list, and stores nothing", async () => {
    const f = await fixture();
    // Nobody is on the list to start with: the repository seeds no address.
    const none = await f.send(issue());
    expect(none.status).toBe(403);
    expect(((await none.json()) as any).error).toBe("sender_refused");
    await f.senders([SENDER]);
    const other = await f.send(issue({ sender: "Someone Else <other@example.org>" }));
    expect(other.status).toBe(403);
    expect((await f.send(issue({ sender: "not an address" }))).status).toBe(403);
    expect(await count("newsletter_issue")).toBe(0);
  });

  it("takes the sender as a bare address or a From header, in any case", async () => {
    const f = await fixture();
    await f.senders([SENDER]);
    expect((await f.send(issue({ sender: "EDITOR@Example.ORG" }))).status).toBe(201);
    expect((await f.send(issue({ sender: `"Pat, Editor" <${SENDER}>` }))).status).toBe(201);
  });

  it("sets the list of senders through the API, adding and removing", async () => {
    const f = await fixture();
    expect(await (await f.api(f.keys.staff.key, "GET", "/newsletters/communique/senders")).json()).toEqual({ newsletter: "communique", senders: [] });
    const first = await (await f.senders(["B@example.org", "a@example.org"])).json();
    expect(first).toEqual({ newsletter: "communique", senders: ["a@example.org", "b@example.org"], added: ["a@example.org", "b@example.org"], removed: [] });
    const second = await (await f.senders(["a@example.org", "c@example.org"])).json();
    expect(second).toMatchObject({ senders: ["a@example.org", "c@example.org"], added: ["c@example.org"], removed: ["b@example.org"] });
    expect(((await (await f.senders(["a@example.org", "c@example.org"])).json()) as any).added).toEqual([]);
    expect((await f.senders(["nonsense"])).status).toBe(400);
    expect((await f.api(f.keys.staff.key, "PUT", "/newsletters/communique/senders", { addresses: "a@example.org" })).status).toBe(400);
  });
});

describe("the API: storing an issue", () => {
  it("stores an issue, and answers with the fields of its page and no text", async () => {
    const f = await fixture();
    const { res, body } = await post(f, { message_id: "<one@example.org>", subject: "Weekly communique, 1 December" });
    expect(res.status).toBe(201);
    expect(body.created).toBe(true);
    expect(body.issue).toMatchObject({ newsletter: "communique", message_id: "<one@example.org>", issue_date: "2026-12-01", subject: "Weekly communique, 1 December", withdrawn: false, images: 0 });
    expect(body.issue.page).toBe(`/programs/MM/communique/archive/2026-12-01/${body.issue.id}`);
    expect(body.issue.sent_at).toBe("2026-12-01T16:30:00.000Z");
    expect(await count("newsletter_issue")).toBe(1);
    const stored = (await rows(conn, "SELECT CAST(issue_date AS TEXT), source_html, source_text FROM newsletter_issue")) as string[][];
    expect(stored[0]![1]).toContain(MARKER);
  });

  it("is an entity: its id comes from the entity id sequence", async () => {
    const f = await fixture();
    const { body } = await post(f);
    const [[next]] = (await rows(conn, "SELECT nextval('entity_id_seq')")) as [[bigint]];
    expect(body.issue.id).toBeLessThan(Number(next));
  });

  it("a repeated message id changes no rows and answers with the issue already kept", async () => {
    const f = await fixture();
    const first = await post(f, { message_id: "<again@example.org>", images: [image("a", PNG)] });
    const before = await rows(conn, "SELECT * FROM newsletter_issue");
    const second = await f.send(issue({ message_id: "<again@example.org>", subject: "A different subject", html: "<p>different</p>", images: [image("a", PNG)] }));
    expect(second.status).toBe(200);
    const body = (await second.json()) as any;
    expect(body.created).toBe(false);
    expect(body.issue.id).toBe(first.body.issue.id);
    expect(body.issue.subject).toBe(first.body.issue.subject);
    expect(await count("newsletter_issue")).toBe(1);
    expect(await count("newsletter_issue_image")).toBe(1);
    expect(await rows(conn, "SELECT * FROM newsletter_issue")).toEqual(before);
  });

  it("writes an image file that is missing when a known message is sent again", async () => {
    const f = await fixture();
    const first = await post(f, { message_id: "<files@example.org>", images: [image("a", PNG), image("b", JPEG)] });
    expect(first.body.files_written).toBe(2);
    const dir = f.paths.newsletterFilesDir;
    expect((await readdir(dir)).sort()).toEqual([sha256Hex(JPEG), sha256Hex(PNG)].sort());
    // The folder is not in the nightly backup, so it may be lost.
    await rm(join(dir, sha256Hex(PNG)));
    const again = await f.send(issue({ message_id: "<files@example.org>", images: [image("a", PNG), image("b", JPEG)] }));
    expect(again.status).toBe(200);
    expect(((await again.json()) as any).files_written).toBe(1);
    expect(existsSync(join(dir, sha256Hex(PNG)))).toBe(true);
    expect(await readFile(join(dir, sha256Hex(PNG)))).toEqual(PNG);
    expect(await count("newsletter_issue")).toBe(1);
    // Nothing missing, nothing written.
    expect(((await (await f.send(issue({ message_id: "<files@example.org>", images: [image("a", PNG)] }))).json()) as any).files_written).toBe(0);
  });

  it("does not let a repeat write a file the issue never had", async () => {
    const f = await fixture();
    await post(f, { message_id: "<never@example.org>", images: [image("a", PNG)] });
    await f.send(issue({ message_id: "<never@example.org>", images: [image("a", PNG), image("z", GIF)] }));
    expect(await readdir(f.paths.newsletterFilesDir)).toEqual([sha256Hex(PNG)]);
  });

  it("stores each image under its SHA-256 in one flat folder, once for a picture sent twice", async () => {
    const f = await fixture();
    const { body } = await post(f, { images: [image("a", PNG), image("b", PNG)] });
    expect(body.issue.images).toBe(2);
    expect(await readdir(f.paths.newsletterFilesDir)).toEqual([sha256Hex(PNG)]);
    expect(await rows(conn, "SELECT cid, sha256, content_type FROM newsletter_issue_image ORDER BY cid")).toEqual([
      ["a", sha256Hex(PNG), "image/png"],
      ["b", sha256Hex(PNG), "image/png"],
    ]);
  });

  it("finds an image's type from its first bytes: PNG, JPEG, GIF and WebP, whatever the sender says", async () => {
    const f = await fixture();
    await post(f, { images: [image("p", PNG, "text/html"), image("j", JPEG, "image/png"), image("g", GIF, "image/jpeg"), image("w", WEBP, "application/x")] });
    expect(await rows(conn, "SELECT cid, content_type FROM newsletter_issue_image ORDER BY cid")).toEqual([
      ["g", "image/gif"],
      ["j", "image/jpeg"],
      ["p", "image/png"],
      ["w", "image/webp"],
    ]);
  });

  it("refuses an SVG, even one that calls itself a PNG, and anything else that is not an allowed image, storing nothing", async () => {
    const f = await fixture();
    await f.senders([SENDER]);
    for (const bytes of [SVG, Buffer.from("<html></html>"), Buffer.from("MZ not an image")]) {
      const res = await f.send(issue({ images: [image("a", bytes, "image/png")] }));
      expect(res.status).toBe(422);
      expect(((await res.json()) as any).error).toBe("invalid");
    }
    expect(await count("newsletter_issue")).toBe(0);
    expect(existsSync(f.paths.newsletterFilesDir) ? await readdir(f.paths.newsletterFilesDir) : []).toEqual([]);
  });

  it("holds the caps: body, image count, image size, and the shape of an image", async () => {
    const f = await fixture();
    await f.senders([SENDER]);
    const tooMany = await f.send(issue({ images: Array.from({ length: MAX_ISSUE_IMAGES + 1 }, (_, i) => image(`c${i}`, PNG)) }));
    expect(tooMany.status).toBe(400);
    const big = Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)]);
    const tooBig = await f.send(issue({ images: [image("a", big)] }));
    expect(tooBig.status).toBe(413);
    // Everything under the cap is accepted, so the cap is where it says.
    const edge = Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES - PNG.length)]);
    expect((await f.send(issue({ images: [image("a", edge)] }))).status).toBe(201);
    // The whole request has its own limit, larger than the 64 KB of the other endpoints.
    expect((await f.send(issue({ html: "x".repeat(200 * 1024) }))).status).toBe(201);
    const huge = await f.send(issue({ html: "x".repeat(MAX_ISSUE_BODY_BYTES) }));
    expect(huge.status).toBe(413);
    expect(((await huge.json()) as any).error).toBe("too large");
    for (const bad of [
      [image("a", PNG), image("a", PNG)],
      [{ cid: "has space", content_type: "image/png", base64: PNG.toString("base64") }],
      [{ cid: "a", content_type: "image/png", base64: "not base64!" }],
      [{ cid: "a", content_type: "image/png" }],
      [{ cid: "a", content_type: "image/png", base64: "", extra: 1 }],
      [{ cid: "a", content_type: "image/png", base64: "" }],
      "nope",
    ]) {
      expect((await f.send(issue({ images: bad }))).status, JSON.stringify(bad).slice(0, 60)).toBe(400);
    }
  });

  it("refuses a body that is not what the endpoint takes", async () => {
    const f = await fixture();
    await f.senders([SENDER]);
    for (const body of [
      "not json",
      "[]",
      issue({ subject: undefined }),
      issue({ message_id: undefined }),
      issue({ sent_at: "yesterday" }),
      issue({ sent_at: "2026-12-01 16:30:00" }),
      issue({ sent_at: "2999-01-01T00:00:00Z" }),
      issue({ html: "", text: "" }),
      issue({ html: 5 }),
      issue({ surprise: "yes" }),
    ]) {
      expect((await f.send(body as any)).status, JSON.stringify(body).slice(0, 60)).toBe(400);
    }
    expect(await count("newsletter_issue")).toBe(0);
  });

  it("keeps an issue that has only plain text", async () => {
    const f = await fixture();
    await f.senders([SENDER]);
    expect((await f.send(issue({ html: undefined, text: "Only text." }))).status).toBe(201);
  });

  it("never carries source_html, or the text, in any answer", async () => {
    const f = await fixture();
    const answers: string[] = [];
    const first = await post(f, { message_id: "<leak@example.org>", html: `<p>${MARKER}</p>`, text: MARKER, images: [image("a", PNG)] });
    answers.push(JSON.stringify(first.body));
    const again = await f.send(issue({ message_id: "<leak@example.org>", html: `<p>${MARKER}</p>`, text: MARKER }));
    answers.push(await again.text());
    answers.push(await (await f.api(f.keys.staff.key, "GET", "/newsletters/communique/senders")).text());
    answers.push(await (await f.senders([SENDER])).text());
    // The description names the fields a request takes, `html` and `text` among them, and holds no issue.
    expect(await (await f.api(f.keys.staff.key, "GET", "/")).text()).not.toContain(MARKER);
    answers.push(await (await f.api(f.keys.staff.key, "GET", "/me")).text());
    answers.push(await (await f.api(f.keys.staff.key, "POST", `/newsletters/communique/issues/${first.body.issue.id}/withdrawal`, {})).text());
    // The refusals too.
    answers.push(await (await f.send(issue({ html: `<p>${MARKER}</p>`, sender: "x@example.org" }))).text());
    answers.push(await (await f.send(issue({ html: `<p>${MARKER}</p>`, sent_at: "no" }))).text());
    for (const answer of answers) {
      expect(answer).not.toContain(MARKER);
      expect(answer).not.toMatch(/source_html|source_text|"html"|"text"/);
    }
  });

  it("records the key's use and its reference", async () => {
    const f = await fixture();
    await f.senders([SENDER]);
    await f.send(issue({ reference: "<made-up-ref@example.org>" }));
    expect(await rows(conn, "SELECT reference, outcome, status FROM api_key_use WHERE route LIKE '%/newsletters/:slug/issues'")).toEqual([
      ["<made-up-ref@example.org>", "saved", 201],
    ]);
  });
});

describe("the Pacific date of an issue", () => {
  it("is the Pacific day, which differs from the UTC day at the edges", () => {
    // Winter, UTC-8: 07:30 UTC is 23:30 the evening before.
    expect(pacificDay(new Date("2026-12-02T07:30:00Z"))).toBe("2026-12-01");
    expect(pacificDay(new Date("2026-12-02T07:59:59Z"))).toBe("2026-12-01");
    expect(pacificDay(new Date("2026-12-02T08:00:00Z"))).toBe("2026-12-02");
    // Summer, UTC-7.
    expect(pacificDay(new Date("2026-07-02T06:59:59Z"))).toBe("2026-07-01");
    expect(pacificDay(new Date("2026-07-02T07:00:00Z"))).toBe("2026-07-02");
    // The clocks change at 02:00 on 8 March 2026 (10:00 UTC), so the day's own midnight is still UTC-8 and the next is UTC-7.
    expect(pacificDay(new Date("2026-03-08T07:59:59Z"))).toBe("2026-03-07");
    expect(pacificDay(new Date("2026-03-08T08:00:00Z"))).toBe("2026-03-08");
    expect(pacificDay(new Date("2026-03-09T06:59:59Z"))).toBe("2026-03-08");
    expect(pacificDay(new Date("2026-03-09T07:00:00Z"))).toBe("2026-03-09");
  });

  it("is stored with the issue, and the pages use it", async () => {
    const f = await fixture();
    const late = await post(f, { sent_at: "2026-12-02T07:30:00Z" });
    expect(late.body.issue.issue_date).toBe("2026-12-01");
    const early = await f.send(issue({ sent_at: "2026-12-02T08:00:00Z" }));
    expect(((await early.json()) as any).issue.issue_date).toBe("2026-12-02");
    expect(await rows(conn, "SELECT CAST(sent_at AS TEXT), CAST(issue_date AS TEXT) FROM newsletter_issue ORDER BY sent_at")).toEqual([
      ["2026-12-02 07:30:00", "2026-12-01"],
      ["2026-12-02 08:00:00", "2026-12-02"],
    ]);
    expect((await get(f, `${COMMUNIQUE}/archive/2026-12-01`)).res.status).toBe(200);
    expect((await get(f, `${COMMUNIQUE}/archive/2026-12-02`)).res.status).toBe(200);
  });
});

describe("the pages: who may read", () => {
  it("shows every page to someone signed in, volunteer or staff", async () => {
    const f = await fixture();
    const { body } = await post(f, { subject: "Weekly communique visible subject", images: [image("a", PNG)] });
    for (const person of ["ada", "sam"] as const) {
      who.current = person;
      for (const path of [COMMUNIQUE, `${COMMUNIQUE}/archive`, `${COMMUNIQUE}/archive/2026-12-01`, `${COMMUNIQUE}/archive/2026-12-01/${body.issue.id}`]) {
        const { res, html } = await get(f, path);
        expect(res.status, `${person} ${path}`).toBe(200);
        expect(html).toContain("visible subject");
      }
    }
  });

  it("is decided in one place: a newsletter nobody may read is absent from every route, the program page and the front page", async () => {
    const f = await fixture();
    const { body } = await post(f, { images: [image("a", PNG)] });
    await conn.run("UPDATE newsletter SET readers = 'members_of_nothing'");
    for (const path of [
      COMMUNIQUE,
      `${COMMUNIQUE}/archive`,
      `${COMMUNIQUE}/archive/2026-12-01`,
      `${COMMUNIQUE}/archive/2026-12-01/${body.issue.id}`,
      `${COMMUNIQUE}/archive/2026-12-01/${body.issue.id}/images/${sha256Hex(PNG)}`,
    ]) {
      expect((await get(f, path)).res.status, path).toBe(404);
    }
    const program = (await get(f, "/programs/MM")).html;
    expect(program).not.toContain(COMMUNIQUE);
    expect((await get(f, "/")).html).not.toContain("weekly communique</a> was sent");
    expect((await f.app.request(`${COMMUNIQUE}/withdraw/${body.issue.id}`, { method: "POST" })).status).toBe(404);
    // And the rule itself.
    const db = createKysely(instance);
    expect(await mayReadNewsletter(db, { readers: "signed_in" }, ids.ada)).toBe(true);
    expect(await mayReadNewsletter(db, { readers: "signed_in" }, null)).toBe(false);
    expect(await mayReadNewsletter(db, { readers: "members_of_nothing" }, ids.ada)).toBe(false);
  });

  it("answers 404 for a program with no such newsletter, and leaves the program's other pages alone", async () => {
    const f = await fixture();
    expect((await get(f, "/programs/MM/nothing")).res.status).toBe(404);
    expect((await get(f, "/programs/OBA/communique")).res.status).toBe(404);
    expect((await get(f, "/programs/MM")).res.status).toBe(200);
    // The Data tab is for leads and admins and is not shadowed by a newsletter route.
    expect((await get(f, "/programs/MM/data")).res.status).toBe(404);
    who.current = "sam";
    expect((await get(f, "/programs/MM/data")).res.status).toBe(200);
  });
});

describe("the pages: the latest issue, the archive and a day", () => {
  it("shows the latest issue not withdrawn, and says when it was sent in Pacific time", async () => {
    const f = await fixture();
    await post(f, { subject: "Weekly communique old", sent_at: "2026-11-24T16:00:00Z" });
    await f.send(issue({ subject: "Weekly communique new", sent_at: "2026-12-02T07:30:00Z" }));
    const { res, html } = await get(f, COMMUNIQUE);
    expect(res.status).toBe(200);
    expect(html).toContain("<p>new</p>");
    expect(html).not.toContain("<p>old</p>");
    // 07:30 UTC on 2 December is the evening of 1 December in Pacific time.
    expect(html).toContain("<h1>Weekly communique, Dec 1, 2026</h1>");
    expect(html).toContain(`href="${COMMUNIQUE}/archive"`);
  });

  it("says so when no issue has been added", async () => {
    const f = await fixture();
    const { res, html } = await get(f, COMMUNIQUE);
    expect(res.status).toBe(200);
    expect(html).toContain("No issue of the weekly communique has been added yet.");
    expect((await get(f, `${COMMUNIQUE}/archive`)).html).toContain("No issue of the weekly communique has been added yet.");
  });

  it("lists every issue by date, newest first, each linked", async () => {
    const f = await fixture();
    await post(f, { subject: "Weekly communique A", sent_at: "2026-11-17T16:00:00Z" });
    await f.send(issue({ subject: "Weekly communique C", sent_at: "2026-12-01T16:00:00Z" }));
    await f.send(issue({ subject: "Weekly communique B", sent_at: "2026-11-24T16:00:00Z" }));
    const { html } = await get(f, `${COMMUNIQUE}/archive`);
    const order = [">C</a>", ">B</a>", ">A</a>"].map((s) => html.indexOf(s));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain(`href="${COMMUNIQUE}/archive/2026-12-01"`);
    expect(html).toContain(`href="${COMMUNIQUE}/archive/2026-11-17"`);
  });

  it("shows the issue of a date, and 404 for a date with none or one that is not a day", async () => {
    const f = await fixture();
    await post(f, { subject: "Weekly communique dated", sent_at: "2026-11-24T16:00:00Z" });
    expect((await get(f, `${COMMUNIQUE}/archive/2026-11-24`)).html).toContain("<p>dated</p>");
    expect((await get(f, `${COMMUNIQUE}/archive/2026-11-25`)).res.status).toBe(404);
    expect((await get(f, `${COMMUNIQUE}/archive/2026-02-30`)).res.status).toBe(404);
    expect((await get(f, `${COMMUNIQUE}/archive/yesterday`)).res.status).toBe(404);
  });

  it("with two issues on one day, shows the one sent last and links to the earlier one", async () => {
    const f = await fixture();
    const first = await post(f, { subject: "Weekly communique first try", sent_at: "2026-12-01T16:00:00Z", html: "<p>first body</p>" });
    const second = await f.send(issue({ subject: "CORRECTED Weekly communique", sent_at: "2026-12-01T20:00:00Z", html: "<p>corrected body</p>" }));
    const secondBody = (await second.json()) as any;
    const day = (await get(f, `${COMMUNIQUE}/archive/2026-12-01`)).html;
    expect(day).toContain("corrected body");
    expect(day).not.toContain("first body");
    expect(day).toContain(`href="${COMMUNIQUE}/archive/2026-12-01/${first.body.issue.id}"`);
    expect(day).toContain("8:00 AM PST, first try");
    // The earlier one has an address of its own, and points to the later.
    const earlier = await get(f, `${COMMUNIQUE}/archive/2026-12-01/${first.body.issue.id}`);
    expect(earlier.res.status).toBe(200);
    expect(earlier.html).toContain("first body");
    expect(earlier.html).toContain("A later issue was sent the same day.");
    expect(earlier.html).toContain(`href="${COMMUNIQUE}/archive/2026-12-01"`);
    // The latest page shows the later one; the archive lists both, the earlier by its own address.
    expect((await get(f, COMMUNIQUE)).html).toContain("corrected body");
    const archive = (await get(f, `${COMMUNIQUE}/archive`)).html;
    expect(archive).toContain(`href="${COMMUNIQUE}/archive/2026-12-01/${first.body.issue.id}"`);
    expect(archive).toContain(`href="${COMMUNIQUE}/archive/2026-12-01"`);
    // The address of an issue with the wrong date is not found.
    expect((await get(f, `${COMMUNIQUE}/archive/2026-12-02/${first.body.issue.id}`)).res.status).toBe(404);
    expect(secondBody.issue.id).toBeGreaterThan(first.body.issue.id);
  });

  it("puts the link under the heading, then the extra subject, then the body, on the latest page and on a day page", async () => {
    const f = await fixture();
    await post(f, { subject: "Weekly communique: first frost", sent_at: "2026-12-01T16:00:00Z" });
    const latest = (await get(f, COMMUNIQUE)).html;
    const archived = (await get(f, `${COMMUNIQUE}/archive/2026-12-01`)).html;
    for (const [html, label] of [[latest, en.newsletters.allIssues], [archived, en.newsletters.latestIssue]] as const) {
      const link = html.indexOf(`>${label}</a>`);
      expect(html.split(`>${label}</a>`).length - 1).toBe(1);
      expect(link).toBeGreaterThan(html.indexOf("<h1"));
      expect(link).toBeLessThan(html.indexOf("<p>first frost</p>"));
      expect(html.indexOf("<p>first frost</p>")).toBeLessThan(html.indexOf('class="newsletter-body"'));
    }
  });

  it("draws no empty paragraph for an issue with no extra subject", async () => {
    const f = await fixture();
    await post(f, { subject: "Weekly communique", sent_at: "2026-12-01T16:00:00Z" });
    const html = (await get(f, COMMUNIQUE)).html;
    expect(html).not.toMatch(/<p>\s*<\/p>/);
    const link = html.indexOf(`>${en.newsletters.allIssues}</a>`);
    expect(link).toBeGreaterThanOrEqual(0);
    expect(link).toBeLessThan(html.indexOf('class="newsletter-body"'));
  });

  it("draws the body cleaned, inside the page, and never the source", async () => {
    const f = await fixture();
    await post(f, {
      html:
        `<html><head><style>p{color:red}</style></head><body><h1 style="x">Heading</h1>` +
        `<p class="MsoNormal">Text <a href="${"https://nam11.safelinks.protection.outlook.com/?url=" + encodeURIComponent("https://example.org/real?utm_source=a&k=1") + "&data=zzz"}">link</a></p>` +
        `<script>alert("PAYLOAD")</script><img src="https://tracker.example/p.gif"><img src="cid:logo" alt="A logo">` +
        `<a href="javascript:alert(1)">bad</a></body></html>`,
      images: [image("logo", PNG)],
    });
    const { html } = await get(f, COMMUNIQUE);
    const body = /<div class="newsletter-body">([\s\S]*?)<\/div>/.exec(html)![1]!;
    expect(body).toContain("<h2>Heading</h2>");
    expect(body).toContain('<a href="https://example.org/real?k=1">link</a>');
    expect(body).toContain('<a>bad</a>');
    expect(body).not.toMatch(/PAYLOAD|<script|tracker\.example|javascript:|class=|style=|safelinks/);
    expect(body).toMatch(/<img src="\/programs\/MM\/communique\/archive\/2026-12-01\/\d+\/images\/[0-9a-f]{64}" alt="A logo" \/>/);
    expect(html).toContain("<title>");
  });

  it("draws the plain text when the HTML has nothing left after cleaning", async () => {
    const f = await fixture();
    await post(f, { html: "<script>x()</script>", text: "First paragraph.\n\nSecond paragraph." });
    const { html } = await get(f, COMMUNIQUE);
    expect(html).toContain("<p class=\"newsletter-text\">First paragraph.</p>");
    expect(html).toContain("<p class=\"newsletter-text\">Second paragraph.</p>");
  });
});

describe("the pages: the images", () => {
  it("serves the stored file with the type found when it arrived, and no other", async () => {
    const f = await fixture();
    // Sent as a PNG, called something else by the sender.
    const { body } = await post(f, { images: [image("a", PNG, "text/html"), image("b", JPEG)] });
    const png = await f.app.request(`${COMMUNIQUE}/archive/2026-12-01/${body.issue.id}/images/${sha256Hex(PNG)}`);
    expect(png.status).toBe(200);
    expect(png.headers.get("content-type")).toBe("image/png");
    expect(png.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await png.arrayBuffer())).toEqual(PNG);
    const jpeg = await f.app.request(`${COMMUNIQUE}/archive/2026-12-01/${body.issue.id}/images/${sha256Hex(JPEG)}`);
    expect(jpeg.headers.get("content-type")).toBe("image/jpeg");
  });

  it("answers 404 for a file the issue does not have, for a missing file and for another issue's picture", async () => {
    const f = await fixture();
    const one = await post(f, { images: [image("a", PNG)] });
    const two = await f.send(issue({ images: [image("a", JPEG)] }));
    const twoId = ((await two.json()) as any).issue.id;
    expect((await get(f, `${COMMUNIQUE}/archive/2026-12-01/${one.body.issue.id}/images/${sha256Hex(JPEG)}`)).res.status).toBe(404);
    expect((await get(f, `${COMMUNIQUE}/archive/2026-12-01/${twoId}/images/${sha256Hex(JPEG)}`)).res.status).toBe(200);
    expect((await get(f, `${COMMUNIQUE}/archive/2026-12-01/${one.body.issue.id}/images/${"a".repeat(64)}`)).res.status).toBe(404);
    expect((await get(f, `${COMMUNIQUE}/archive/2026-12-01/${one.body.issue.id}/images/..%2F..%2Fx`)).res.status).toBe(404);
    await rm(join(f.paths.newsletterFilesDir, sha256Hex(PNG)));
    expect((await get(f, `${COMMUNIQUE}/archive/2026-12-01/${one.body.issue.id}/images/${sha256Hex(PNG)}`)).res.status).toBe(404);
  });
});

describe("withdrawing an issue", () => {
  it("is a row of its own, and the issue row is not changed", async () => {
    const f = await fixture();
    const { body } = await post(f);
    const before = await rows(conn, "SELECT * FROM newsletter_issue");
    const res = await f.api(f.keys.staff.key, "POST", `/newsletters/communique/issues/${body.issue.id}/withdrawal`, { reference: "<why@example.org>" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ issue_id: body.issue.id, outcome: "withdrawn" });
    expect(await rows(conn, "SELECT * FROM newsletter_issue")).toEqual(before);
    expect(await rows(conn, "SELECT issue_id, withdrawn_by FROM newsletter_issue_withdrawal")).toEqual([[body.issue.id, ids.sam]]);
    // Again: nothing more is written.
    expect(await (await f.api(f.keys.staff.key, "POST", `/newsletters/communique/issues/${body.issue.id}/withdrawal`, {})).json()).toEqual({ issue_id: body.issue.id, outcome: "unchanged" });
    expect(await count("newsletter_issue_withdrawal")).toBe(1);
    expect((await f.api(f.keys.staff.key, "POST", "/newsletters/communique/issues/999999/withdrawal", {})).status).toBe(404);
    expect((await f.api(f.keys.staff.key, "POST", "/newsletters/communique/issues/abc/withdrawal", {})).status).toBe(404);
  });

  it("takes an issue off the latest page, the archive, its day, its images and the front page", async () => {
    const f = await fixture();
    const old = await post(f, { subject: "Weekly communique stays", sent_at: "2026-11-24T16:00:00Z" });
    const wrong = await f.send(issue({ subject: "Weekly communique withdrawn one", sent_at: "2026-12-01T16:00:00Z", images: [image("a", PNG)] }));
    const wrongBody = (await wrong.json()) as any;
    who.current = "ada";
    expect((await get(f, "/")).html).toContain("Dec 1, 2026");
    await f.api(f.keys.staff.key, "POST", `/newsletters/communique/issues/${wrongBody.issue.id}/withdrawal`, {});

    const latest = (await get(f, COMMUNIQUE)).html;
    expect(latest).toContain("<p>stays</p>");
    expect(latest).not.toContain("withdrawn one");
    expect((await get(f, `${COMMUNIQUE}/archive`)).html).not.toContain("withdrawn one");
    expect((await get(f, `${COMMUNIQUE}/archive/2026-12-01`)).res.status).toBe(404);
    expect((await get(f, `${COMMUNIQUE}/archive/2026-12-01/${wrongBody.issue.id}`)).res.status).toBe(404);
    expect((await get(f, `${COMMUNIQUE}/archive/2026-12-01/${wrongBody.issue.id}/images/${sha256Hex(PNG)}`)).res.status).toBe(404);
    const front = (await get(f, "/")).html;
    expect(front).toContain("Nov 24, 2026");
    expect(front).not.toContain("Dec 1, 2026");

    // With every issue withdrawn the front page says nothing and the newsletter's page says none is there.
    await f.api(f.keys.staff.key, "POST", `/newsletters/communique/issues/${old.body.issue.id}/withdrawal`, {});
    expect((await get(f, "/")).html).not.toContain("weekly communique</a> was sent");
    expect((await get(f, COMMUNIQUE)).html).toContain("No issue of the weekly communique has been added yet.");
    // Withdrawn on the same day, the earlier one of a day is shown instead.
  });

  it("falls back to the earlier issue of a day when the later one is withdrawn", async () => {
    const f = await fixture();
    const first = await post(f, { subject: "Weekly communique first try", sent_at: "2026-12-01T16:00:00Z" });
    const second = (await (await f.send(issue({ subject: "Weekly communique second try", sent_at: "2026-12-01T20:00:00Z" }))).json()) as any;
    await f.api(f.keys.staff.key, "POST", `/newsletters/communique/issues/${second.issue.id}/withdrawal`, {});
    const day = (await get(f, `${COMMUNIQUE}/archive/2026-12-01`)).html;
    expect(day).toContain("first try");
    expect(day).not.toContain("A later issue was sent the same day.");
    expect(first.body.issue.id).toBeLessThan(second.issue.id);
  });

  it("is offered to staff on the issue's page and done by its form, and not offered to anyone else", async () => {
    const f = await fixture();
    const { body } = await post(f, { subject: "Weekly communique to withdraw" });
    const action = `${COMMUNIQUE}/withdraw/${body.issue.id}`;

    who.current = "ada";
    expect((await get(f, COMMUNIQUE)).html).not.toContain("Withdraw this issue");
    expect((await f.app.request(action, { method: "POST" })).status).toBe(403);
    expect(await count("newsletter_issue_withdrawal")).toBe(0);

    who.current = "sam";
    const page = (await get(f, COMMUNIQUE)).html;
    expect(page).toContain("Withdraw this issue");
    expect(page).toContain(`action="${action}"`);
    const done = await f.app.request(action, { method: "POST", redirect: "manual" });
    expect(done.status).toBe(302);
    expect(done.headers.get("location")).toBe(`${COMMUNIQUE}/archive`);
    expect(await count("newsletter_issue_withdrawal")).toBe(1);
    expect((await get(f, COMMUNIQUE)).html).not.toContain("to withdraw");
    expect((await f.app.request(`${COMMUNIQUE}/withdraw/999999`, { method: "POST" })).status).toBe(404);
  });
});

describe("the front page and the program page", () => {
  it("says on the front page when the latest issue was sent, linked, and says nothing when there is none", async () => {
    const f = await fixture();
    expect((await get(f, "/")).html).not.toContain("weekly communique</a> was sent");
    await post(f, { sent_at: "2026-12-02T07:30:00Z" });
    const front = (await get(f, "/")).html;
    expect(front).toContain(`The <a href="${COMMUNIQUE}/archive/2026-12-01">latest Master Melittology weekly communique</a> was sent on Dec 1, 2026.`);
  });

  it("links to the communique from the Master Melittology page, and not from another program's", async () => {
    const f = await fixture();
    expect((await get(f, "/programs/MM")).html).toContain(`href="${COMMUNIQUE}"`);
    expect((await get(f, "/programs/OBA")).html).not.toContain("/communique");
  });
});

/** A second newsletter of the Master Melittology program, with an accepted sender. */
async function addNewsletter(f: Fixture, slug: string, name: string) {
  await conn.run(`INSERT INTO newsletter (slug, program_id, name, readers) SELECT '${slug}', entity_id, '${name}', 'signed_in' FROM program WHERE code = 'MM'`);
  await f.api(f.keys.staff.key, "PUT", `/newsletters/${slug}/senders`, { addresses: [SENDER] });
}

describe("a message id belongs to one newsletter", () => {
  it("lets the same message be an issue of two newsletters, and answers each with its own", async () => {
    const f = await fixture();
    await addNewsletter(f, "buzz", "BUZZ");
    await f.senders([SENDER]);
    const same = issue({ message_id: "<shared@example.org>" });
    const one = await f.send(same);
    const two = await f.api(f.keys.staff.key, "POST", "/newsletters/buzz/issues", same);
    expect(one.status).toBe(201);
    expect(two.status).toBe(201);
    expect(((await one.json()) as any).issue.id).not.toBe(((await two.json()) as any).issue.id);
    expect(await count("newsletter_issue")).toBe(2);
    // Each newsletter still keeps its own message once.
    expect((await f.send(same)).status).toBe(200);
    expect(await count("newsletter_issue")).toBe(2);
  });
});

describe("sending an issue again", () => {
  it("works after its sender has left the list, and lists the files still missing", async () => {
    const f = await fixture();
    const first = await post(f, { message_id: "<left@example.org>", images: [image("a", PNG), image("b", JPEG)] });
    await f.senders([]);
    await rm(join(f.paths.newsletterFilesDir, sha256Hex(PNG)));
    // Other bytes than the issue holds: nothing is written, and the lost file is named.
    const again = await f.send(issue({ message_id: "<left@example.org>", images: [image("a", GIF)] }));
    expect(again.status).toBe(200);
    const body = (await again.json()) as any;
    expect(body).toMatchObject({ created: false, files_written: 0, files_missing: [sha256Hex(PNG)] });
    expect(body.issue.id).toBe(first.body.issue.id);
    // A new message from that sender is still refused.
    expect((await f.send(issue())).status).toBe(403);
    // Sent with the right bytes, the file comes back and nothing is missing.
    const fixed = await f.send(issue({ message_id: "<left@example.org>", images: [image("a", PNG)] }));
    expect(((await fixed.json()) as any)).toMatchObject({ files_written: 1, files_missing: [] });
  });

  it("leaves one row when the same message is sent twice at once, and answers both well", async () => {
    const f = await fixture();
    await f.senders([SENDER]);
    const same = issue({ message_id: "<race@example.org>", images: [image("a", PNG)] });
    const [a, b] = await Promise.all([f.send(same), f.send(same)]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(((await a.json()) as any).issue.id).toBe(((await b.json()) as any).issue.id);
    expect(await count("newsletter_issue")).toBe(1);
    expect(await count("newsletter_issue_image")).toBe(1);
  });

  it("holds the caps: 12 MB of request, 8 MB of images between them", async () => {
    const f = await fixture();
    await f.senders([SENDER]);
    // Nine pictures of 920 KB are 8.1 MB, under the request's size and over the images' own.
    const bytes = Buffer.concat([PNG, Buffer.alloc(920 * 1024 - PNG.length)]);
    const nine = await f.send(issue({ images: Array.from({ length: 9 }, (_, i) => image(`c${i}`, bytes)) }));
    expect(nine.status).toBe(413);
    expect(((await nine.json()) as any).message).toContain("8 MB");
    expect(await count("newsletter_issue")).toBe(0);
    const eight = await f.send(issue({ images: Array.from({ length: 8 }, (_, i) => image(`c${i}`, bytes)) }));
    expect(eight.status).toBe(201);
  });
});

describe("the text-only fallback", () => {
  it("draws the plain text when the cleaned HTML is only empty tags", async () => {
    const f = await fixture();
    await post(f, { html: "<html><body><p></p><div><span>&nbsp;</span></div></body></html>", text: "Plain words only" });
    const html = (await get(f, COMMUNIQUE)).html;
    expect(html).toContain('<p class="newsletter-text">Plain words only</p>');
  });

  it("draws the HTML, not the text, when it holds only a picture", async () => {
    const f = await fixture();
    await post(f, { html: '<p><span><img src="cid:a"></span></p>', text: "Plain words only", images: [image("a", PNG)] });
    const html = (await get(f, COMMUNIQUE)).html;
    expect(html).toContain("<img ");
    expect(html).not.toContain("Plain words only");
  });
});

describe("the time an issue was sent", () => {
  it("refuses a day the calendar has not got, and takes a real leap day and an offset other than UTC", async () => {
    const f = await fixture();
    await f.senders([SENDER]);
    for (const sent_at of ["2026-02-30T10:00:00Z", "2026-04-31T10:00:00Z", "2025-02-29T10:00:00Z", "2026-00-10T10:00:00Z", "2026-11-31T10:00:00Z"]) {
      const res = await f.send(issue({ sent_at }));
      expect(res.status, sent_at).toBe(400);
    }
    expect(await count("newsletter_issue")).toBe(0);
    const leap = await f.send(issue({ sent_at: "2024-02-29T10:00:00Z" }));
    expect(leap.status).toBe(201);
    expect(((await leap.json()) as any).issue.issue_date).toBe("2024-02-29");
    // 23:30 at -08:00 is 07:30 UTC the next day, and the Pacific day is the first.
    const offset = await f.send(issue({ sent_at: "2026-11-30T23:30:00-08:00" }));
    expect(offset.status).toBe(201);
    expect(((await offset.json()) as any).issue).toMatchObject({ sent_at: "2026-12-01T07:30:00.000Z", issue_date: "2026-11-30" });
  });
});

describe("withdrawing twice at once", () => {
  it("answers both well and leaves one row", async () => {
    const f = await fixture();
    const { body } = await post(f);
    const path = `/newsletters/communique/issues/${body.issue.id}/withdrawal`;
    const [a, b] = await Promise.all([f.api(f.keys.staff.key, "POST", path, {}), f.api(f.keys.staff.key, "POST", path, {})]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(await count("newsletter_issue_withdrawal")).toBe(1);
  });
});

describe("the senders endpoint", () => {
  it("takes 50 addresses and refuses 51", async () => {
    const f = await fixture();
    const many = (n: number) => Array.from({ length: n }, (_, i) => `sender${i}@example.org`);
    expect((await f.senders(many(50))).status).toBe(200);
    expect(await count("newsletter_sender")).toBe(50);
    const over = await f.senders(many(51));
    expect(over.status).toBe(400);
    expect(((await over.json()) as any).message).toContain("50");
  });
});

describe("the pages, one more look", () => {
  it("answers 404 for a date that is not a date, instead of failing", async () => {
    const f = await fixture();
    await post(f);
    for (const date of ["2026-13-45", "2026-00-10", "2026-12-00", "9999-99-99"]) {
      expect((await get(f, `${COMMUNIQUE}/archive/${date}`)).res.status, date).toBe(404);
    }
  });

  it("does not let a newsletter called data take the Data tab's address", async () => {
    const f = await fixture();
    await addNewsletter(f, "data", "Data letter");
    // A volunteer has no Data tab: the tab's own answer is not found, where the newsletter's page would be 200.
    expect((await get(f, "/programs/MM/data")).res.status).toBe(404);
    who.current = "sam";
    const tab = await get(f, "/programs/MM/data");
    expect(tab.res.status).toBe(200);
    expect(tab.html).not.toContain("Data letter");
  });

  it("keeps the single line breaks of a message that is only text", async () => {
    const f = await fixture();
    await post(f, { html: "", text: "First line\nSecond line\n\nNext paragraph" });
    const html = (await get(f, COMMUNIQUE)).html;
    expect(html).toContain('<p class="newsletter-text">First line\nSecond line</p>');
    expect(html).toContain('<p class="newsletter-text">Next paragraph</p>');
  });

  it("names an issue in the API answer by its own address, which tells two of one day apart", async () => {
    const f = await fixture();
    const { body } = await post(f, { sent_at: "2026-12-01T16:00:00Z" });
    expect(body.issue.page).toBe(`${COMMUNIQUE}/archive/2026-12-01/${body.issue.id}`);
  });
});

describe("the pictures of an issue", () => {
  const imagePathOf = (issueId: number, bytes: Buffer) => `${COMMUNIQUE}/archive/2026-12-01/${issueId}/images/${sha256Hex(bytes)}`;

  it("asks the browser to check each time, answers 304 to a match, and stops serving once the issue is withdrawn", async () => {
    const f = await fixture();
    const { body } = await post(f, { images: [image("a", PNG)] });
    const path = imagePathOf(body.issue.id, PNG);
    const first = await f.app.request(path);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("private, no-cache");
    expect(first.headers.get("etag")).toBe(`"${sha256Hex(PNG)}"`);
    expect(first.headers.get("content-type")).toBe("image/png");
    const same = await f.app.request(path, { headers: { "if-none-match": `"${sha256Hex(PNG)}"` } });
    expect(same.status).toBe(304);
    expect(await same.text()).toBe("");
    expect((await f.app.request(path, { headers: { "if-none-match": '"other"' } })).status).toBe(200);
    // Withdrawn: the matching request is not answered 304 either.
    await f.api(f.keys.staff.key, "POST", `/newsletters/communique/issues/${body.issue.id}/withdrawal`, {});
    expect((await f.app.request(path)).status).toBe(404);
    expect((await f.app.request(path, { headers: { "if-none-match": `"${sha256Hex(PNG)}"` } })).status).toBe(404);
  });

  it("serves only a type on the allowlist, whatever a row says", async () => {
    const f = await fixture();
    const { body } = await post(f, { images: [image("a", PNG)] });
    await conn.run(`UPDATE newsletter_issue_image SET content_type = 'image/svg+xml' WHERE issue_id = ${body.issue.id}`);
    expect((await f.app.request(imagePathOf(body.issue.id, PNG))).status).toBe(404);
  });
});

describe("withdrawing while viewing as somebody else, and signed out", () => {
  it("is refused with the app's own sentence while an admin views Beeline as another person", async () => {
    const f = await fixture();
    const { body } = await post(f);
    who.current = "sam";
    const cookie = `${IMPERSONATING_COOKIE}=${encodeURIComponent("Ada Volunteer")}`;
    const res = await f.app.request(`${COMMUNIQUE}/withdraw/${body.issue.id}`, { method: "POST", headers: { cookie }, redirect: "manual" });
    expect(res.status).toBe(403);
    expect(await res.text()).toBe(en.errors.readOnlyImpersonating);
    expect(await count("newsletter_issue_withdrawal")).toBe(0);
    // The page is drawn as the person being viewed would see it: no withdraw button.
    const page = await f.app.request(COMMUNIQUE, { headers: { cookie } });
    expect(page.status).toBe(200);
    expect(await page.text()).not.toContain("Withdraw this issue");
  });

  it("gives someone signed out the same answer as any other page, and nothing of the issue", async () => {
    const f = await fixture();
    const { body } = await post(f, { subject: "Weekly communique secret subject" });
    who.current = null;
    const elsewhere = (await f.app.request("/programs/MM", { redirect: "manual" })).status;
    for (const path of [
      COMMUNIQUE,
      `${COMMUNIQUE}/archive`,
      `${COMMUNIQUE}/archive/2026-12-01`,
      `${COMMUNIQUE}/archive/2026-12-01/${body.issue.id}`,
      `${COMMUNIQUE}/archive/2026-12-01/${body.issue.id}/images/${"0".repeat(64)}`,
    ]) {
      const res = await f.app.request(path, { redirect: "manual" });
      expect(res.status, path).toBe(elsewhere);
      const text = await res.text();
      expect(text, path).not.toContain("secret subject");
      expect(text, path).not.toContain("Hello from issue");
    }
    expect((await f.app.request(`${COMMUNIQUE}/withdraw/${body.issue.id}`, { method: "POST", redirect: "manual" })).status).toBe(elsewhere);
    expect(elsewhere).toBe(SIGNED_OUT_STATUS);
  });
});
