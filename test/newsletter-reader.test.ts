import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { parseEnvFile, readCredentialsFile, setCredential } from "../src/gmail-credentials.js";
import { authenticationVerdict, buildBody, parseMessage, recognise, referredCids, shrinkPicture } from "../src/newsletter-issue.js";
import { readNewsletters, TOKEN_URL, WAIT_MS } from "../src/newsletter-reader.js";
import { AUTH_URL, signIn, TOKEN_URL as SIGN_IN_TOKEN_URL } from "../src/newsletter-sign-in.js";

// Every person, address and list below is made up. A marker value stands in for each secret, so that a test can look for it in the output.
const SECRETS = { clientId: "MARKER-client-id-7f3a", clientSecret: "MARKER-client-secret-91bc", refresh: "MARKER-refresh-token-5d2e", access: "MARKER-access-token-c0de", apiKey: "MARKER-beeline-key-aa17" };
const LIST = "bees.lists.example.org";
const ORIGIN = "https://app.example.test";
const NOW = new Date("2026-12-04T12:00:00Z");
const SENT = new Date("2026-12-01T16:00:00Z");

type Pic = { cid: string; data: Buffer; type: string };
type Spec = {
  from?: string;
  subject?: string;
  messageId?: string;
  headers?: Record<string, string | null>;
  html?: string | null;
  text?: string | null;
  images?: Pic[];
  htmlBody?: { charset: string; encoding: "quoted-printable" | "base64" | "8bit"; bytes: Buffer };
};

/** A made-up RFC 822 message. */
function eml(spec: Spec = {}): Buffer {
  const headers: Record<string, string | null> = {
    From: spec.from ?? "Jen Test <jen@example.org>",
    To: "Bees <bees@lists.example.org>",
    Subject: spec.subject ?? "[Bees] Master Melittologist: Weekly communique",
    "Message-ID": spec.messageId ?? "<issue-1@example.org>",
    Date: "Tue, 01 Dec 2026 08:00:00 -0800",
    "List-Id": `Test Bees <${LIST}>`,
    "Authentication-Results": "mx.example.net; dkim=pass header.d=example.org; spf=pass; dmarc=pass (p=NONE) header.from=example.org",
    "MIME-Version": "1.0",
    ...spec.headers,
  };
  const head = Object.entries(headers).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${v}`);
  const html = spec.html === undefined ? '<p>Hello <b>bees</b></p><img src="cid:logo@example.org">' : spec.html;
  const text = spec.text === undefined ? "Hello bees" : spec.text;
  const parts: Buffer[] = [];
  const part = (type: string, bytes: Buffer, extra = "Content-Transfer-Encoding: 8bit") => Buffer.concat([Buffer.from(`Content-Type: ${type}\r\n${extra}\r\n\r\n`), bytes, Buffer.from("\r\n")]);
  const body: Buffer[] = [];
  if (text !== null) body.push(part("text/plain; charset=utf-8", Buffer.from(text)));
  if (spec.htmlBody) body.push(part(`text/html; charset=${spec.htmlBody.charset}`, spec.htmlBody.bytes, `Content-Transfer-Encoding: ${spec.htmlBody.encoding}`));
  else if (html !== null) body.push(part("text/html; charset=utf-8", Buffer.from(html)));
  const alt = (inner: Buffer[]) => Buffer.concat([Buffer.from(`Content-Type: multipart/alternative; boundary="alt"\r\n\r\n`), ...inner.map((b) => Buffer.concat([Buffer.from("--alt\r\n"), b])), Buffer.from("--alt--\r\n")]);
  const images = spec.images ?? [];
  let top: Buffer;
  if (images.length > 0) {
    const related = [alt(body), ...images.map((i) => Buffer.from(`Content-Type: ${i.type}\r\nContent-Transfer-Encoding: base64\r\nContent-ID: <${i.cid}>\r\nContent-Disposition: inline; filename="${i.cid}.img"\r\n\r\n${i.data.toString("base64").replace(/(.{76})/g, "$1\r\n")}\r\n`))];
    top = Buffer.concat([Buffer.from(`Content-Type: multipart/related; boundary="rel"\r\n\r\n`), ...related.map((b) => Buffer.concat([Buffer.from("--rel\r\n"), b])), Buffer.from("--rel--\r\n")]);
  } else top = alt(body);
  parts.push(Buffer.from(`${head.join("\r\n")}\r\n`), top);
  return Buffer.concat(parts);
}

const noise = (width: number, height: number, sigma = 60) => sharp({ create: { width, height, channels: 3, background: "#808080", noise: { type: "gaussian", mean: 128, sigma } } });
const noiseJpeg = (w: number, h: number) => noise(w, h).jpeg({ quality: 90 }).toBuffer();
const smallLogo = () => sharp({ create: { width: 100, height: 40, channels: 4, background: { r: 10, g: 120, b: 30, alpha: 0.5 } } }).png().toBuffer();

type Stored = { raw: Buffer; internalDate: Date };
type World = {
  messages: Map<string, Stored>;
  /** Answers to successive POSTs to the app; the last is repeated. */
  replies: Array<() => Response | Error>;
  tokenAnswer: () => Response;
  posts: Array<{ body: any; authorization: string | null; url: string }>;
  seenQueries: string[];
  sleeps: number[];
  /** How many of the next calls to Gmail's list are answered 401. */
  unauthorized: number;
  /** How many of the next POSTs to the app never answer until their deadline. */
  hang: number;
  tokenRequests: number;
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const created = () => json(201, { created: true, files_written: 0, files_missing: [], issue: { id: 1 } });

function world(): World {
  return { messages: new Map(), replies: [created], tokenAnswer: () => json(200, { access_token: SECRETS.access, expires_in: 3600 }), posts: [], seenQueries: [], sleeps: [], unauthorized: 0, hang: 0, tokenRequests: 0 };
}

function stubFetch(w: World): typeof fetch {
  let posted = 0;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const authorization = new Headers(init?.headers).get("authorization");
    if (url === TOKEN_URL) {
      w.tokenRequests += 1;
      return w.tokenAnswer();
    }
    if (url.startsWith("https://gmail.googleapis.com/gmail/v1/users/me/messages?")) {
      expect(authorization).toBe(`Bearer ${SECRETS.access}`);
      if (w.unauthorized > 0) {
        w.unauthorized -= 1;
        return json(401, {});
      }
      const u = new URL(url);
      w.seenQueries.push(u.searchParams.get("q")!);
      return json(200, { messages: [...w.messages.entries()].sort((a, b) => (b[1].internalDate.getTime() || 0) - (a[1].internalDate.getTime() || 0)).map(([id]) => ({ id })) });
    }
    const m = /\/messages\/([^?]+)\?format=raw$/.exec(url);
    if (m) {
      const s = w.messages.get(decodeURIComponent(m[1]!))!;
      return json(200, { id: m[1], raw: s.raw.toString("base64url"), internalDate: String(s.internalDate.getTime()) });
    }
    if (url.startsWith(ORIGIN)) {
      w.posts.push({ body: JSON.parse(String(init?.body)), authorization, url });
      if (w.hang > 0) {
        w.hang -= 1;
        return new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
      }
      const reply = w.replies[Math.min(posted++, w.replies.length - 1)]!();
      if (reply instanceof Error) throw reply;
      return reply;
    }
    throw new Error(`unexpected request to ${url}`);
  }) as typeof fetch;
}

async function setup(extra: { env?: Record<string, string>; mode?: number; envText?: string; curlrcInFile?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "reader-"));
  const envPath = join(dir, "gmail-reader.env");
  await writeFile(
    envPath,
    extra.envText ??
      `# made up\nGMAIL_CLIENT_ID=${SECRETS.clientId}\nGMAIL_CLIENT_SECRET="${SECRETS.clientSecret}"\nGMAIL_REFRESH_TOKEN=${SECRETS.refresh}\nNEWSLETTER_LIST_ID=<${LIST}>\n`,
  );
  const curlrc = join(dir, "curlrc");
  await writeFile(curlrc, `header = "Authorization: Bearer ${SECRETS.apiKey}"\n`);
  // the key file's place may be named in the settings file instead of the environment
  if (extra.curlrcInFile) await appendFile(envPath, `BEELINE_CURLRC=${curlrc}\n`);
  await chmod(envPath, extra.mode ?? 0o600);
  return { envPath, env: { BEELINE_GMAIL_ENV: envPath, ...(extra.curlrcInFile ? {} : { BEELINE_CURLRC: curlrc }), BEELINE_ORIGIN: ORIGIN, ...extra.env } as NodeJS.ProcessEnv, dir };
}

async function run(w: World, argv: string[] = [], extra: Parameters<typeof setup>[0] = {}, now: Date | (() => Date) = NOW, more: { requestTimeoutMs?: number } = {}) {
  const { env } = await setup(extra);
  const out: string[] = [];
  const err: string[] = [];
  const code = await readNewsletters(argv, {
    env,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    fetchImpl: stubFetch(w),
    now: typeof now === "function" ? now : () => now,
    ...more,
    sleep: async (s) => void w.sleeps.push(s),
  });
  return { code, out: out.join(""), err: err.join("") };
}

// Unless told otherwise, each message arrives a minute after the one added before it, so that insertion order is time order.
const add = (w: World, id: string, spec: Spec = {}, internalDate = new Date(SENT.getTime() + w.messages.size * 60_000)) => w.messages.set(id, { raw: eml({ messageId: `<${id}@example.org>`, ...spec }), internalDate });

describe("recognising an issue", () => {
  const reasons: Array<[string, Spec, string]> = [
    ["a reply", { headers: { "In-Reply-To": "<issue-0@example.org>" } }, "a reply"],
    ["another subject", { subject: "[Bees] Canvas will be down" }, "other subject"],
    ["a message from another list", { headers: { "List-Id": "Other <other.lists.example.org>" } }, "not from the list"],
    ["a message with no list", { headers: { "List-Id": null } }, "not from the list"],
    ["a failed DMARC and DKIM", { headers: { "Authentication-Results": "mx.example.net; dkim=fail header.d=example.org; dmarc=fail header.from=example.org" } }, "failed authentication"],
    ["a DKIM pass for another domain only", { headers: { "Authentication-Results": "mx.example.net; dkim=pass header.d=elsewhere.test; spf=pass" } }, "failed authentication"],
  ];
  for (const [name, spec, reason] of reasons) {
    it(`skips ${name}, and says why`, async () => {
      const w = world();
      add(w, "a1", spec);
      const r = await run(w);
      expect(w.posts).toHaveLength(0);
      expect(r.out).toMatch(new RegExp(`skipped <a1@example.org> .*: ${reason}`));
    });
  }

  it("accepts the subject whatever its case, accents and ending", () => {
    return Promise.all(
      ["Weekly communique", "WEEKLY COMMUNIQUÉ", "weekly communiqu", "CORRECTED Master Melittologist: Weekly communique", "Weekly communique - this is a long one, grab some tea!"].map(async (subject) => {
        expect(recognise(await parseMessage(eml({ subject })), LIST)).toEqual({ issue: true });
      }),
    );
  });

  it("accepts a message with no Authentication-Results header, and one that passes by DKIM alone", async () => {
    expect(recognise(await parseMessage(eml({ headers: { "Authentication-Results": null } })), LIST).issue).toBe(true);
    expect(recognise(await parseMessage(eml({ headers: { "Authentication-Results": "mx; dkim=pass header.d=mail.example.org; dmarc=none" } })), LIST).issue).toBe(true);
    expect(recognise(await parseMessage(eml({ headers: { "Authentication-Results": "mx; dkim=pass header.d=example.org; dmarc=none" } })), LIST).issue).toBe(true);
  });

  it("trusts only the topmost Authentication-Results header", async () => {
    // the provider's own header is on top; one further down was written by a server the message passed through
    const raw = Buffer.from(eml({ headers: { "Authentication-Results": "mx.example.net; dkim=fail header.d=example.org; dmarc=fail" } }).toString().replace("MIME-Version: 1.0", "Authentication-Results: lower.example; dmarc=pass\r\nMIME-Version: 1.0"));
    const m = await parseMessage(raw);
    expect(m.headers.filter((h) => h.key === "authentication-results")).toHaveLength(2);
    expect(recognise(m, LIST).issue).toBe(false);
  });
});

describe("sending", () => {
  it("sends the issue with its sender, time, subject, reference and only the pictures the HTML refers to", async () => {
    const w = world();
    const logo = await smallLogo();
    add(w, "a1", { images: [{ cid: "logo@example.org", data: logo, type: "image/png" }, { cid: "unused@example.org", data: logo, type: "image/png" }] });
    const r = await run(w);
    expect(r.code).toBe(0);
    expect(w.posts).toHaveLength(1);
    const p = w.posts[0]!;
    expect(p.url).toBe(`${ORIGIN}/api/v1/newsletters/communique/issues`);
    expect(p.authorization).toBe(`Bearer ${SECRETS.apiKey}`);
    expect(p.body).toMatchObject({ message_id: "<a1@example.org>", sent_at: SENT.toISOString(), subject: "[Bees] Master Melittologist: Weekly communique", sender: "jen@example.org", reference: "<a1@example.org>", text: "Hello bees" });
    expect(p.body.html).toContain("<b>bees</b>");
    expect(p.body.images.map((i: any) => i.cid)).toEqual(["logo@example.org"]);
    expect(r.out).toContain("sent <a1@example.org>");
    expect(r.out).toMatch(/summary: 1 sent, 0 unchanged, 0 waiting, 0 skipped, 0 failed\n$/);
  });

  it("asks Gmail for the last 14 days, or everything with --all", async () => {
    const w = world();
    add(w, "a1");
    await run(w);
    await run(w, ["--all"]);
    expect(w.seenQueries).toEqual([`list:${LIST} newer_than:14d`, `list:${LIST}`]);
  });

  it("does not send a message until it is an hour old, and counts it as waiting", async () => {
    const w = world();
    add(w, "a1", {}, new Date(NOW.getTime() - WAIT_MS + 1000));
    add(w, "a2", {}, new Date(NOW.getTime() - WAIT_MS));
    const r = await run(w);
    expect(w.posts.map((p) => p.body.message_id)).toEqual(["<a2@example.org>"]);
    expect(r.out).toContain("waiting <a1@example.org>");
  });

  it("sends the oldest message first", async () => {
    const w = world();
    add(w, "a1", {}, new Date("2026-12-02T00:00:00Z"));
    add(w, "a2", {}, new Date("2026-12-01T00:00:00Z"));
    await run(w);
    // Gmail lists newest first and the program reads the oldest first
    expect(w.posts.map((p) => p.body.message_id)).toEqual(["<a2@example.org>", "<a1@example.org>"]);
  });

  it("sends an issue that has no HTML, as text only", async () => {
    const w = world();
    add(w, "a1", { html: null, text: "Plain issue" });
    const r = await run(w);
    expect(r.code).toBe(0);
    expect(w.posts[0]!.body).toMatchObject({ html: "", text: "Plain issue", images: [] });
  });

  it("skips a message with no body", async () => {
    const w = world();
    add(w, "a1", { html: null, text: null });
    const r = await run(w);
    expect(w.posts).toHaveLength(0);
    expect(r.out).toContain("no body");
  });

  it("decodes quoted-printable and base64 bodies", async () => {
    const w = world();
    add(w, "a1", { html: null, htmlBody: { charset: "utf-8", encoding: "quoted-printable", bytes: Buffer.from("<p>caf=C3=A9 =E2=80=94 ok</p>") } });
    add(w, "a2", { html: null, htmlBody: { charset: "utf-8", encoding: "base64", bytes: Buffer.from(Buffer.from("<p>naïve plan</p>").toString("base64")) } });
    await run(w);
    expect(w.posts.map((p) => p.body.html)).toEqual(["<p>café — ok</p>", "<p>naïve plan</p>"]);
  });

  it("decodes a body in a character set other than UTF-8", async () => {
    const w = world();
    add(w, "a1", { html: null, htmlBody: { charset: "iso-8859-1", encoding: "quoted-printable", bytes: Buffer.from("<p>Caf=E9 communiqu=E9</p>") } });
    add(w, "a2", { html: null, subject: "=?ISO-8859-1?Q?Weekly_communiqu=E9?=", htmlBody: { charset: "windows-1252", encoding: "8bit", bytes: Buffer.from([0x3c, 0x70, 0x3e, 0x93, 0x68, 0x69, 0x94, 0x3c, 0x2f, 0x70, 0x3e]) } });
    await run(w);
    expect(w.posts[0]!.body.html).toBe("<p>Café communiqué</p>");
    expect(w.posts[1]!.body.html).toBe("<p>“hi”</p>");
    expect(w.posts[1]!.body.subject).toBe("Weekly communiqué");
  });

  it("reports an unchanged repeat, and files the app says are missing", async () => {
    const w = world();
    add(w, "a1");
    w.replies = [() => json(200, { created: false, files_missing: ["ab12"], issue: {} })];
    const r = await run(w);
    expect(r.out).toContain("unchanged <a1@example.org>");
    expect(r.out).toContain("files missing <a1@example.org>: ab12");
    expect(r.code).toBe(1);
  });

  it("skips and says so when the app refuses the sender, and goes on", async () => {
    const w = world();
    add(w, "a1");
    add(w, "a2");
    w.replies = [() => json(403, { error: "sender_refused" }), created];
    const r = await run(w);
    expect(r.out).toMatch(/skipped <a1@example.org> .*: refused sender/);
    expect(w.posts).toHaveLength(2);
    expect(r.code).toBe(0);
  });

  it("reports a message the app will not take, and goes on", async () => {
    const w = world();
    add(w, "a1");
    add(w, "a2");
    w.replies = [() => json(422, { error: "bad_image" }), created];
    const r = await run(w);
    expect(r.out).toMatch(/failed <a1@example.org> .*: HTTP 422, bad_image/);
    expect(r.out).toContain("sent <a2@example.org>");
    expect(r.code).toBe(1);
  });

  it("retries after a 503 and after a network failure, with waits, and then succeeds", async () => {
    const w = world();
    add(w, "a1");
    w.replies = [() => json(503, {}), () => new Error("connection refused"), created];
    const r = await run(w);
    expect(w.posts).toHaveLength(3);
    expect(w.sleeps).toEqual([10, 30]);
    expect(r.out).toContain("sent <a1@example.org>");
    expect(r.code).toBe(0);
  });

  it("gives up on the run when the app stays down, and sends nothing else", async () => {
    const w = world();
    add(w, "a1");
    add(w, "a2");
    w.replies = [() => json(503, {})];
    const r = await run(w);
    expect(w.posts).toHaveLength(5);
    expect(r.code).toBe(1);
    expect(r.err).toContain("503");
    expect(r.out).toContain("(stopped early)");
    // nothing is lost: the next run reads the same mail again
    w.replies = [created];
    w.posts.length = 0;
    expect((await run(w)).code).toBe(0);
    expect(w.posts).toHaveLength(2);
  });

  it("stops with one line when the API key is refused", async () => {
    const w = world();
    add(w, "a1");
    w.replies = [() => json(401, { error: "unauthorized" })];
    const r = await run(w);
    expect(r.code).toBe(1);
    expect(r.err).toBe("Beeline refused the API key (HTTP 401)\n");
  });
});

describe("--dry-run", () => {
  it("sends nothing, and says what it would send and what it would skip", async () => {
    const w = world();
    add(w, "a1");
    add(w, "a2", { headers: { "In-Reply-To": "<a1@example.org>" } });
    // a dry run needs no Beeline key
    const r = await run(w, ["--dry-run"], { env: { BEELINE_CURLRC: "/nonexistent/curlrc" } });
    expect(w.posts).toHaveLength(0);
    expect(r.out).toContain("would send <a1@example.org>");
    expect(r.out).toContain("skipped <a2@example.org>");
    expect(r.out).toMatch(/summary: 1 would be sent, 0 waiting, 1 skipped, 0 failed \(dry run, nothing sent\)\n$/);
    expect(r.code).toBe(0);
  });
});

describe("complaints", () => {
  it("complains when the newest issue is more than nine days old, and not at nine", async () => {
    const w = world();
    add(w, "a1", {}, new Date(NOW.getTime() - 9 * 86_400_000 - 1000));
    const stale = await run(w);
    expect(stale.code).toBe(1);
    expect(stale.err).toContain("more than nine days ago");
    const w2 = world();
    add(w2, "a1", {}, new Date(NOW.getTime() - 9 * 86_400_000));
    expect((await run(w2)).code).toBe(0);
  });

  it("complains when it sees no issue at all", async () => {
    const w = world();
    add(w, "a1", { subject: "Canvas outage" });
    const r = await run(w);
    expect(r.code).toBe(1);
    expect(r.err).toBe("no issue of the newsletter in the last 14 days\n");
  });

  it("counts an issue still waiting for its hour as seen", async () => {
    const w = world();
    add(w, "a1", {}, new Date(NOW.getTime() - 60_000));
    expect((await run(w)).code).toBe(0);
  });

  it("complains in one line when Gmail refuses the token", async () => {
    const w = world();
    add(w, "a1");
    w.tokenAnswer = () => json(400, { error: "invalid_grant", error_description: `Token has been expired or revoked ${SECRETS.refresh}` });
    const r = await run(w);
    expect(r.code).toBe(1);
    expect(r.err).toBe("Gmail refused the token (invalid_grant); sign in again with pnpm newsletters:sign-in\n");
    expect(w.posts).toHaveLength(0);
  });

  it("refuses a credentials file others can read, and a missing setting, without printing values", async () => {
    const w = world();
    const open = await run(w, [], { mode: 0o644 });
    expect(open.code).toBe(2);
    expect(open.err).toContain("can be read by others");
    const missing = await run(w, [], { envText: `GMAIL_CLIENT_ID=${SECRETS.clientId}\n` });
    expect(missing.code).toBe(2);
    expect(missing.err).toContain("GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN, NEWSLETTER_LIST_ID");
    expect(missing.err).not.toContain(SECRETS.clientId);
  });
});

describe("no secret appears in any output", () => {
  it("holds through a mixed run, a failure and a refused token", async () => {
    const w = world();
    add(w, "a1");
    add(w, "a2", { subject: "Other" });
    add(w, "a3");
    w.replies = [created, () => json(500, { error: SECRETS.apiKey })];
    const mixed = await run(w);
    const w2 = world();
    add(w2, "a1");
    w2.tokenAnswer = () => json(401, { error: SECRETS.refresh });
    const refused = await run(w2);
    const w3 = world();
    add(w3, "a1");
    w3.replies = [() => json(503, {})];
    const down = await run(w3);
    for (const r of [mixed, refused, down]) {
      for (const marker of Object.values(SECRETS)) {
        expect(r.out).not.toContain(marker);
        expect(r.err).not.toContain(marker);
      }
    }
    expect(mixed.out).toContain("failed <a3@example.org>");
  });
});

describe("pictures", () => {
  it("finds the Content-IDs the HTML refers to, in any attribute and however written", () => {
    expect([...referredCids('<img src="cid:a@x"><td background="CID:b%40x"><a href="https://example.org/cid:c">x</a>')].sort()).toEqual(["a@x", "b@x"]);
  });

  it("shrinks a wide picture to 1200 px and keeps its Content-ID", async () => {
    const w = world();
    add(w, "a1", { images: [{ cid: "logo@example.org", data: await noiseJpeg(2400, 1600), type: "image/jpeg" }] });
    const r = await run(w);
    expect(r.code).toBe(0);
    const image = w.posts[0]!.body.images[0];
    expect(image.cid).toBe("logo@example.org");
    expect(image.content_type).toBe("image/jpeg");
    expect((await sharp(Buffer.from(image.base64, "base64")).metadata()).width).toBe(1200);
  });

  it("leaves a picture that is narrow enough and small alone, byte for byte", async () => {
    const jpeg = await noise(300, 200).jpeg({ quality: 80 }).toBuffer();
    const s = await shrinkPicture({ cid: "a", bytes: jpeg }, 0);
    expect(s.bytes.equals(jpeg)).toBe(true);
  });

  it("re-encodes a large PNG photograph as JPEG when that is smaller, and keeps a PNG with transparency as PNG", async () => {
    const photo = await noise(1000, 800, 40).png().toBuffer();
    const s = await shrinkPicture({ cid: "a", bytes: photo }, 0);
    expect(s.content_type).toBe("image/jpeg");
    expect(s.bytes.length).toBeLessThan(photo.length);
    const logo = await smallLogo();
    const l = await shrinkPicture({ cid: "b", bytes: logo }, 0);
    expect(l.content_type).toBe("image/png");
    const checker = Buffer.alloc(200 * 200 * 3);
    for (let i = 0; i < 200 * 200; i++) checker.fill((((i % 200) >> 3) + (Math.floor(i / 200) >> 3)) & 1 ? 255 : 0, i * 3, i * 3 + 3);
    const flat = await sharp(checker, { raw: { width: 200, height: 200, channels: 3 } }).png({ compressionLevel: 9 }).toBuffer();
    // a picture of hard edges is smaller as a PNG than as a JPEG, so it stays a PNG
    expect((await shrinkPicture({ cid: "c", bytes: flat }, 0)).content_type).toBe("image/png");
  });

  it("shrinks harder in steps when the pictures together are over 8 MB, and says so", async () => {
    const w = world();
    const big = await noiseJpeg(1600, 1200);
    const images = Array.from({ length: 22 }, (_, i) => ({ cid: `p${i}@example.org`, data: big, type: "image/jpeg" }));
    add(w, "a1", { html: images.map((i) => `<img src="cid:${i.cid}">`).join(""), images });
    const r = await run(w);
    expect(r.code).toBe(0);
    const sent = w.posts[0]!.body.images as Array<{ cid: string; base64: string }>;
    expect(sent).toHaveLength(22);
    const total = sent.reduce((n, i) => n + Buffer.from(i.base64, "base64").length, 0);
    expect(total).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(r.out).toMatch(/pictures shrunk to step [1-4]/);
  });

  it("reports an issue that cannot fit even at the smallest size, sends nothing for it and goes on", async () => {
    const w = world();
    const tall = await noise(400, 16000).jpeg({ quality: 90 }).toBuffer();
    add(w, "a1", { html: '<img src="cid:tall@example.org">', images: [{ cid: "tall@example.org", data: tall, type: "image/jpeg" }] }, new Date("2026-12-01T00:00:00Z"));
    add(w, "a2", {}, new Date("2026-12-02T00:00:00Z"));
    const r = await run(w);
    expect(w.posts.map((p) => p.body.message_id)).toEqual(["<a2@example.org>"]);
    expect(r.out).toMatch(/failed <a1@example.org> .*: the pictures do not fit the endpoint's limits even at the smallest size/);
    expect(r.code).toBe(1);
  });

  it("reports an issue with more than 40 pictures instead of dropping any", async () => {
    const dot = await smallLogo();
    const images = Array.from({ length: 41 }, (_, i) => ({ cid: `p${i}@example.org`, data: dot, type: "image/png" }));
    const built = await buildBody(await parseMessage(eml({ html: images.map((i) => `<img src="cid:${i.cid}">`).join(""), images })), SENT);
    expect(built).toEqual({ ok: false, why: "41 pictures, and the endpoint takes at most 40" });
  });
});

describe("the credentials file", () => {
  it("reads NAME=value lines, with comments, quotes and export", () => {
    expect([...parseEnvFile("# c\nA=1\nexport B='two words'\nC=\"x=y\"\n\nnonsense\n")]).toEqual([["A", "1"], ["B", "two words"], ["C", "x=y"]]);
  });
});

describe("signing in", () => {
  async function trySignIn(tokenAnswer: (body: URLSearchParams) => Response, redirect: (query: URLSearchParams, uri: string) => string, opts: { timeoutMs?: number } = {}) {
    const { env, envPath } = await setup({ envText: `GMAIL_CLIENT_ID=${SECRETS.clientId}\nGMAIL_CLIENT_SECRET=${SECRETS.clientSecret}\nNEWSLETTER_LIST_ID=${LIST}\n` });
    const out: string[] = [];
    const err: string[] = [];
    const exchanges: URLSearchParams[] = [];
    let browsed: Promise<string> = Promise.resolve("");
    const code = await signIn([], {
      env,
      timeoutMs: opts.timeoutMs,
      out: (l) => {
        out.push(l);
        const addr = /(https:\/\/accounts\.google\.com\S+)/.exec(l)?.[1];
        if (addr) {
          const u = new URL(addr);
          // the "browser": it follows what Google would, by calling the listener back
          browsed = fetch(redirect(u.searchParams, u.searchParams.get("redirect_uri")!)).then((res) => res.text());
        }
      },
      err: (l) => err.push(l),
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) !== SIGN_IN_TOKEN_URL) throw new Error("unexpected request");
        const body = new URLSearchParams(String(init?.body));
        exchanges.push(body);
        return tokenAnswer(body);
      }) as typeof fetch,
    });
    // the listener must have answered the browser: a failed request fails the test
    const page = await browsed;
    return { code, out: out.join(""), err: err.join(""), exchanges, envPath, page };
  }

  it("prints the consent address, takes the redirect, exchanges the code and saves the refresh token without printing it", async () => {
    const r = await trySignIn(
      () => json(200, { access_token: SECRETS.access, refresh_token: SECRETS.refresh }),
      (q, uri) => `${uri}/?code=the-code&state=${q.get("state")}`,
    );
    expect(r.code).toBe(0);
    expect(r.out).toContain(AUTH_URL);
    const consent = new URL(/(https:\/\/accounts\.google\.com\S+)/.exec(r.out)![1]!);
    expect(consent.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/gmail.readonly");
    expect(consent.searchParams.get("code_challenge_method")).toBe("S256");
    expect(consent.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    // the page does not claim success: the code has not been exchanged when it is shown
    expect(r.page).not.toMatch(/signed in/i);
    expect(r.page).toContain("answer has arrived");
    expect(r.exchanges).toHaveLength(1);
    const x = r.exchanges[0]!;
    expect(x.get("code")).toBe("the-code");
    expect(x.get("grant_type")).toBe("authorization_code");
    expect(x.get("redirect_uri")).toBe(consent.searchParams.get("redirect_uri"));
    // the verifier answers the challenge that was sent
    const { createHash } = await import("node:crypto");
    expect(createHash("sha256").update(x.get("code_verifier")!).digest("base64url")).toBe(consent.searchParams.get("code_challenge"));
    const saved = parseEnvFile(await readFile(r.envPath, "utf8"));
    expect(saved.get("GMAIL_REFRESH_TOKEN")).toBe(SECRETS.refresh);
    expect(saved.get("GMAIL_CLIENT_ID")).toBe(SECRETS.clientId);
    expect((await stat(r.envPath)).mode & 0o777).toBe(0o600);
    for (const marker of [SECRETS.clientSecret, SECRETS.refresh, SECRETS.access, "the-code"]) {
      expect(r.out).not.toContain(marker);
      expect(r.err).not.toContain(marker);
    }
  });

  it("fails when Google refuses the code", async () => {
    const r = await trySignIn(
      () => json(400, { error: "invalid_grant" }),
      (q, uri) => `${uri}/?code=the-code&state=${q.get("state")}`,
    );
    expect(r.code).toBe(1);
    expect(r.err).toBe("sign-in failed: Google refused the code (HTTP 400, invalid_grant)\n");
    expect(parseEnvFile(await readFile(r.envPath, "utf8")).has("GMAIL_REFRESH_TOKEN")).toBe(false);
  });

  it("fails when Google sends no refresh token, and when the owner declines", async () => {
    const none = await trySignIn(
      () => json(200, { access_token: SECRETS.access }),
      (q, uri) => `${uri}/?code=c&state=${q.get("state")}`,
    );
    expect(none.code).toBe(1);
    expect(none.err).toContain("no refresh token");
    const declined = await trySignIn(
      () => json(200, {}),
      (q, uri) => `${uri}/?error=access_denied&state=${q.get("state")}`,
    );
    expect(declined.code).toBe(1);
    expect(declined.err).toBe("sign-in failed: Google answered access_denied\n");
    expect(declined.exchanges).toHaveLength(0);
  });

  it("does not take an answer whose state is not its own", async () => {
    const r = await trySignIn(() => json(200, { refresh_token: SECRETS.refresh }), (_q, uri) => `${uri}/?code=evil&state=not-it`, { timeoutMs: 400 });
    expect(r.code).toBe(1);
    expect(r.exchanges).toHaveLength(0);
    expect(r.page).toContain("not the answer that was expected");
    expect(r.err).toContain("no answer came");
  });
});


describe("saving a credential", () => {
  const dirOf = () => mkdtemp(join(tmpdir(), "creds-"));

  it("changes the line the reader reads when the file has two for the name, and leaves one", async () => {
    const dir = await dirOf();
    const path = join(dir, "gmail-reader.env");
    await writeFile(path, "GMAIL_REFRESH_TOKEN=old-one\nGMAIL_CLIENT_ID=id\nGMAIL_REFRESH_TOKEN=old-two\n", { mode: 0o600 });
    await setCredential(path, "GMAIL_REFRESH_TOKEN", "fresh");
    const text = await readFile(path, "utf8");
    expect(text.match(/GMAIL_REFRESH_TOKEN/g)).toHaveLength(1);
    expect(text).toContain("GMAIL_CLIENT_ID=id");
    expect((await readCredentialsFile(path)).get("GMAIL_REFRESH_TOKEN")).toBe("fresh");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readdir(dir)).toEqual(["gmail-reader.env"]);
  });

  it("makes a new file with mode 600, and treats only a missing file as new", async () => {
    const dir = await dirOf();
    const path = join(dir, "new.env");
    await setCredential(path, "GMAIL_REFRESH_TOKEN", "fresh");
    expect(await readFile(path, "utf8")).toBe("GMAIL_REFRESH_TOKEN=fresh\n");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    // a path that exists but cannot be read as a file stops the save and is left alone
    const odd = join(dir, "a-folder");
    await mkdir(odd);
    await expect(setCredential(odd, "GMAIL_REFRESH_TOKEN", "fresh")).rejects.toThrow(/cannot be read, so it was left alone/);
    expect((await stat(odd)).isDirectory()).toBe(true);
    expect((await readdir(dir)).sort()).toEqual(["a-folder", "new.env"]);
  });

  it("removes its scratch file when the rename fails", async () => {
    const dir = await dirOf();
    const target = join(dir, "target");
    await mkdir(join(target, "inner"), { recursive: true });
    // renaming a file over a non-empty folder fails
    await expect(setCredential(target, "GMAIL_REFRESH_TOKEN", "x")).rejects.toThrow();
    expect(await readdir(dir)).toEqual(["target"]);
  });

  it("refuses a file others can read, from the handle it reads", async () => {
    const dir = await dirOf();
    const path = join(dir, "open.env");
    await writeFile(path, "A=1\n");
    await chmod(path, 0o644);
    await expect(readCredentialsFile(path)).rejects.toThrow(/can be read by others/);
    await expect(readCredentialsFile(join(dir, "missing.env"))).rejects.toThrow(/does not exist/);
  });
});

describe("a sign-in that replaces an earlier one is what the reader reads next", () => {
  it("writes over a refresh token already in the file", async () => {
    const { envPath } = await setup({ envText: `GMAIL_CLIENT_ID=id\nGMAIL_REFRESH_TOKEN=stale\nGMAIL_CLIENT_SECRET=s\nGMAIL_REFRESH_TOKEN=staler\n` });
    await setCredential(envPath, "GMAIL_REFRESH_TOKEN", SECRETS.refresh);
    expect((await readCredentialsFile(envPath)).get("GMAIL_REFRESH_TOKEN")).toBe(SECRETS.refresh);
  });
});

describe("reading Authentication-Results", () => {
  const verdict = async (value: string) => authenticationVerdict(await parseMessage(eml({ headers: { "Authentication-Results": value } })));

  it("does not read a result out of a comment", async () => {
    expect(await verdict("mx.example.net; dkim=fail (previously dkim=pass) header.d=example.org")).toBe("fail");
    expect(await verdict("mx.example.net; dkim=fail header.d=example.org (dmarc=pass header.from=example.org)")).toBe("fail");
  });

  it("reads past a comment that nests", async () => {
    expect(await verdict("mx.example.net; dkim=fail (outer (inner dkim=pass) still comment dkim=pass) header.d=example.org")).toBe("fail");
    expect(await verdict("mx.example.net; dkim=pass (a (b (c)) d) header.d=example.org")).toBe("pass");
  });

  it("keeps a quoted string whole, with its semicolons, equals signs and parentheses", async () => {
    expect(await verdict('mx.example.net; dkim=fail reason="bad; dkim=pass header.d=example.org (x)" header.d=example.org')).toBe("fail");
    expect(await verdict('mx.example.net; dkim=pass reason="a=b" header.d=example.org')).toBe("pass");
  });

  it("says nothing about a header whose only mention is in a comment", async () => {
    expect(await verdict("mx.example.net (dmarc=pass); spf=pass smtp.mailfrom=example.org")).toBe("absent");
    expect(await verdict("mx.example.net; none")).toBe("absent");
  });

  it("takes a pass with properties in any order and any case", async () => {
    expect(await verdict("MX.example.net 1; DKIM=Pass header.s=sel HEADER.D=Example.ORG")).toBe("pass");
    expect(await verdict("mx.example.net; dmarc=pass (p=REJECT) header.from=example.org")).toBe("pass");
  });

  it("does not take a DMARC pass that speaks of another domain, or a DKIM pass for an unrelated one", async () => {
    expect(await verdict("mx.example.net; dmarc=pass header.from=other.test")).toBe("fail");
    expect(await verdict("mx.example.net; dkim=pass header.d=other.test")).toBe("fail");
  });
});

describe("the reader's dealings with Gmail and the app", () => {
  it("renews the access token before it runs out, over a long load", async () => {
    const w = world();
    for (const id of ["a1", "a2", "a3"]) add(w, id);
    w.tokenAnswer = () => json(200, { access_token: SECRETS.access, expires_in: 120 });
    let t = NOW.getTime();
    // every look at the clock is a minute and a half later than the last
    const r = await run(w, [], {}, () => new Date((t += 90_000)));
    expect(r.out).toMatch(/summary: 3 sent/);
    expect(w.tokenRequests).toBeGreaterThan(1);
  });

  it("renews the token once when Gmail answers 401, and only then complains", async () => {
    const w = world();
    add(w, "a1");
    w.unauthorized = 1;
    const ok = await run(w);
    expect(ok.code).toBe(0);
    expect(w.tokenRequests).toBe(2);
    const w2 = world();
    add(w2, "a1");
    w2.unauthorized = 2;
    const refused = await run(w2);
    expect(refused.code).toBe(1);
    expect(refused.err).toBe("Gmail refused the token (HTTP 401); sign in again with pnpm newsletters:sign-in\n");
  });

  it("does not count a 200 that is not the app's answer as sent", async () => {
    const w = world();
    add(w, "a1");
    add(w, "a2");
    add(w, "a3");
    w.replies = [() => new Response("<html>a login page</html>", { status: 200 }), () => json(201, { created: true }), () => json(200, { created: true, files_missing: [], issue: {} })];
    const r = await run(w);
    expect(r.out).not.toMatch(/^(sent|unchanged) /m);
    expect(r.out.match(/^failed .*not the app's answer/gm)).toHaveLength(3);
    expect(r.out).toContain("summary: 0 sent, 0 unchanged, 0 waiting, 0 skipped, 3 failed");
    expect(r.code).toBe(1);
  });

  it("gives each request a deadline, treats a timeout like a network failure, and retries", async () => {
    const w = world();
    add(w, "a1");
    w.hang = 1;
    const r = await run(w, [], {}, NOW, { requestTimeoutMs: 30 });
    expect(w.sleeps).toEqual([10]);
    expect(r.out).toContain("sent <a1@example.org>");
    expect(r.code).toBe(0);
    // and gives up like any network failure when it never answers
    const w2 = world();
    add(w2, "a1");
    w2.hang = 99;
    const down = await run(w2, [], {}, NOW, { requestTimeoutMs: 20 });
    expect(down.code).toBe(1);
    expect(down.err).toBe("Beeline could not be reached\n");
  });

  it("fails one message whose date is no date, and goes on", async () => {
    const w = world();
    add(w, "a1", {}, new Date(NaN));
    add(w, "a2");
    const r = await run(w);
    expect(r.out).toMatch(/failed a1: could not be read \(Gmail's message a1 has no usable date\)/);
    expect(r.out).toContain("sent <a2@example.org>");
    expect(r.code).toBe(1);
  });

  it("finds the Beeline key through the settings file like any other setting, and a dry run needs none", async () => {
    const w = world();
    add(w, "a1");
    const r = await run(w, [], { curlrcInFile: true });
    expect(r.code).toBe(0);
    expect(w.posts[0]!.authorization).toBe(`Bearer ${SECRETS.apiKey}`);
    const w2 = world();
    add(w2, "a1");
    const dry = await run(w2, ["--dry-run"], { curlrcInFile: true, envText: `GMAIL_CLIENT_ID=i\nGMAIL_CLIENT_SECRET=s\nGMAIL_REFRESH_TOKEN=r\nNEWSLETTER_LIST_ID=${LIST}\nBEELINE_CURLRC=/nonexistent/curlrc\n` });
    expect(dry.code).toBe(0);
  });
});

describe("pictures that sharp reads badly", () => {
  it("fails the issue with a clear line when the pixels cannot be decoded, and goes on", async () => {
    const good = await noiseJpeg(1600, 1200);
    const broken = good.subarray(0, Math.floor(good.length * 0.5));
    expect((await sharp(broken).metadata()).width).toBe(1600);
    expect((await shrinkPicture({ cid: "x", bytes: broken }, 0)).content_type).toBe("application/octet-stream");
    const w = world();
    add(w, "a1", { html: '<img src="cid:bad@example.org">', images: [{ cid: "bad@example.org", data: broken, type: "image/jpeg" }] });
    add(w, "a2");
    const r = await run(w);
    expect(r.out).toMatch(/failed <a1@example.org> .*: picture "bad@example.org" cannot be read/);
    expect(w.posts.map((p) => p.body.message_id)).toEqual(["<a2@example.org>"]);
    expect(r.code).toBe(1);
  });

  it("measures a picture by the width it is shown at, allowing for its orientation", async () => {
    // stored 1000 wide and 1600 tall, turned on its side when shown: 1600 wide
    const turned = await noise(1000, 1600).withMetadata({ orientation: 6 }).jpeg({ quality: 90 }).toBuffer();
    const s = await shrinkPicture({ cid: "a", bytes: turned }, 0);
    expect(s.bytes.equals(turned)).toBe(false);
    expect((await sharp(s.bytes).metadata()).width).toBe(1200);
  });

  it("keeps a picture that had to be narrowed even when its bytes grew", async () => {
    // a coarse JPEG of hard edges is tiny; narrowed and re-encoded at a better quality it is larger
    const checker = Buffer.alloc(1300 * 100 * 3);
    for (let i = 0; i < 1300 * 100; i++) checker.fill((((i % 1300) >> 2) + (Math.floor(i / 1300) >> 2)) & 1 ? 255 : 0, i * 3, i * 3 + 3);
    const coarse = await sharp(checker, { raw: { width: 1300, height: 100, channels: 3 } }).jpeg({ quality: 1 }).toBuffer();
    const s = await shrinkPicture({ cid: "a", bytes: coarse }, 0);
    expect((await sharp(s.bytes).metadata()).width).toBe(1200);
    expect(s.bytes.length).toBeGreaterThan(coarse.length);
  });
});
