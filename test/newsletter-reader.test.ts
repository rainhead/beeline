import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { parseEnvFile, readSecretFile, writeSecretFile } from "../src/gmail-credentials.js";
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
  tokenBodies: URLSearchParams[];
  /** When set, Gmail's list call is answered with this. */
  listError: (() => Response) | null;
  /** When set, the token request never answers until its deadline. */
  hangGmail: boolean;
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const created = () => json(201, { created: true, files_written: 0, files_missing: [], issue: { id: 1 } });

function world(): World {
  return { messages: new Map(), replies: [created], tokenAnswer: () => json(200, { access_token: SECRETS.access, expires_in: 3600 }), posts: [], seenQueries: [], sleeps: [], unauthorized: 0, hang: 0, tokenRequests: 0, tokenBodies: [], listError: null, hangGmail: false };
}

function stubFetch(w: World): typeof fetch {
  let posted = 0;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const authorization = new Headers(init?.headers).get("authorization");
    if (url === TOKEN_URL) {
      w.tokenRequests += 1;
      w.tokenBodies.push(new URLSearchParams(String(init?.body)));
      if (w.hangGmail) return new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
      return w.tokenAnswer();
    }
    if (url.startsWith("https://gmail.googleapis.com/gmail/v1/users/me/messages?")) {
      expect(authorization).toBe(`Bearer ${SECRETS.access}`);
      if (w.listError) return w.listError();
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
    if (url.startsWith(`${ORIGIN}/`)) {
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

/**
 * The three files of the layout, in a folder of their own: settings.env, api-key (the client secret alone) and token (the refresh token alone).
 * `mode` is the mode of the two secret files; `noToken` leaves the token out, as before a sign-in.
 */
async function setup(extra: { env?: Record<string, string>; mode?: number; envText?: string; curlrcInFile?: boolean; noToken?: boolean; clientFile?: string; noGmail?: boolean; noCurlrc?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "reader-"));
  const folder = join(dir, "beeline-gmail");
  await mkdir(folder, { mode: 0o700 });
  const envPath = join(folder, "settings.env");
  const clientSecretPath = join(folder, "api-key");
  const tokenPath = join(folder, "token");
  await writeFile(envPath, extra.envText ?? `# made up\nGMAIL_CLIENT_ID=${SECRETS.clientId}\nNEWSLETTER_LIST_ID=<${LIST}>\n`);
  if (!extra.noGmail) {
    await writeFile(clientSecretPath, extra.clientFile ?? `${SECRETS.clientSecret}\n`, { mode: extra.mode ?? 0o600 });
    await chmod(clientSecretPath, extra.mode ?? 0o600);
  }
  if (!extra.noToken && !extra.noGmail) {
    await writeFile(tokenPath, `${SECRETS.refresh}\n`, { mode: extra.mode ?? 0o600 });
    await chmod(tokenPath, extra.mode ?? 0o600);
  }
  const curlrc = join(dir, "curlrc");
  if (!extra.noCurlrc) await writeFile(curlrc, `header = "Authorization: Bearer ${SECRETS.apiKey}"\n`);
  // the key file's place may be named in the settings file instead of the environment
  if (extra.curlrcInFile) await appendFile(envPath, `BEELINE_CURLRC=${curlrc}\n`);
  return {
    envPath,
    clientSecretPath,
    tokenPath,
    folder,
    env: { BEELINE_GMAIL_SETTINGS: envPath, BEELINE_GMAIL_API_KEY_FILE: clientSecretPath, BEELINE_GMAIL_TOKEN_FILE: tokenPath, ...(extra.curlrcInFile ? {} : { BEELINE_CURLRC: curlrc }), BEELINE_ORIGIN: ORIGIN, ...extra.env } as NodeJS.ProcessEnv,
    dir,
  };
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

  it("refuses a secret file others can read, and a missing setting, without printing values", async () => {
    const w = world();
    const open = await run(w, [], { mode: 0o644 });
    expect(open.code).toBe(2);
    expect(open.err).toContain("can be read by others");
    const missing = await run(w, [], { envText: `GMAIL_CLIENT_ID=${SECRETS.clientId}\n` });
    expect(missing.code).toBe(2);
    expect(missing.err).toContain("NEWSLETTER_LIST_ID");
    expect(missing.err).not.toContain(SECRETS.clientId);
    const noToken = await run(w, [], { noToken: true });
    expect(noToken.code).toBe(2);
    expect(noToken.err).toContain("does not exist");
  });

  it("refuses a secret that is still a setting, in the file or the environment, and says where it goes, without the value", async () => {
    const w = world();
    const base = `GMAIL_CLIENT_ID=${SECRETS.clientId}\nNEWSLETTER_LIST_ID=${LIST}\n`;
    for (const [name, file] of [["GMAIL_CLIENT_SECRET", "api-key"], ["GMAIL_REFRESH_TOKEN", "token"]] as const) {
      const inFile = await run(w, [], { envText: `${base}${name}=${SECRETS.clientSecret}\n` });
      expect(inFile.code).toBe(2);
      expect(inFile.err).toContain(`${name} is no longer a setting`);
      expect(inFile.err).toContain(file);
      expect(inFile.err).not.toContain(SECRETS.clientSecret);
      const inEnv = await run(w, [], { env: { [name]: SECRETS.refresh } });
      expect(inEnv.code).toBe(2);
      expect(inEnv.err).toContain("found in the environment");
      expect(inEnv.err).not.toContain(SECRETS.refresh);
    }
    expect(w.posts).toHaveLength(0);
  });

  it("lets the environment win over the settings file, and trims a secret file, but wants one line", async () => {
    const w = world();
    add(w, "a1");
    const ok = await run(w, [], { envText: `GMAIL_CLIENT_ID=i\nNEWSLETTER_LIST_ID=${LIST}\nNEWSLETTER_SLUG=fromfile\n`, env: { NEWSLETTER_SLUG: "fromenv" } });
    expect(ok.code).toBe(0);
    expect(w.posts[0]!.url).toBe(`${ORIGIN}/api/v1/newsletters/fromenv/issues`);
    const spread = await setup();
    await writeFile(spread.tokenPath, `  ${SECRETS.refresh}  \n\n`);
    await chmod(spread.tokenPath, 0o600);
    await expect(readSecretFile(spread.tokenPath, "refresh token")).resolves.toBe(SECRETS.refresh);
    await writeFile(spread.tokenPath, `${SECRETS.refresh}\nsecond line\n`);
    await chmod(spread.tokenPath, 0o600);
    const err = await readSecretFile(spread.tokenPath, "refresh token").catch((e: Error) => e.message);
    expect(err).toContain("alone on one line");
    expect(err).not.toContain(SECRETS.refresh);
    await writeFile(spread.tokenPath, "\n");
    await chmod(spread.tokenPath, 0o600);
    await expect(readSecretFile(spread.tokenPath, "refresh token")).rejects.toThrow(/alone on one line/);
  });

  it("does not read the old single credentials file", async () => {
    const w = world();
    add(w, "a1");
    const home = await mkdtemp(join(tmpdir(), "old-"));
    const old = join(home, "gmail-reader.env");
    await writeFile(old, `GMAIL_CLIENT_SECRET=${SECRETS.clientSecret}\n`, { mode: 0o600 });
    const r = await run(w, [], { env: { BEELINE_GMAIL_ENV: old } });
    expect(r.code).toBe(0);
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
    const { env, tokenPath, envPath, folder } = await setup({ noToken: true });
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
    return { code, out: out.join(""), err: err.join(""), exchanges, envPath, tokenPath, folder, page };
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
    // the client secret went to Google from its own file; the token is alone in its own file, mode 600, and the settings are untouched
    expect(x.get("client_secret")).toBe(SECRETS.clientSecret);
    expect(await readFile(r.tokenPath, "utf8")).toBe(`${SECRETS.refresh}\n`);
    expect((await stat(r.tokenPath)).mode & 0o777).toBe(0o600);
    expect(await readFile(r.envPath, "utf8")).not.toContain(SECRETS.refresh);
    expect((await readdir(r.folder)).sort()).toEqual(["api-key", "settings.env", "token"]);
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
    await expect(stat(r.tokenPath)).rejects.toThrow();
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


describe("writing the refresh token", () => {
  const dirOf = () => mkdtemp(join(tmpdir(), "creds-"));

  it("writes the token alone with mode 600 and leaves no scratch file, and a re-sign-in is what the reader reads next", async () => {
    const dir = await dirOf();
    const path = join(dir, "token");
    await writeSecretFile(path, "first");
    await writeSecretFile(path, "second");
    expect(await readFile(path, "utf8")).toBe("second\n");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readdir(dir)).toEqual(["token"]);
    expect(await readSecretFile(path, "refresh token")).toBe("second");
  });

  it("makes its folder with mode 700 when it is missing", async () => {
    const dir = await dirOf();
    const path = join(dir, "beeline-gmail", "token");
    await writeSecretFile(path, "fresh");
    expect((await stat(join(dir, "beeline-gmail"))).mode & 0o777).toBe(0o700);
  });

  it("removes its scratch file when the rename fails", async () => {
    const dir = await dirOf();
    const target = join(dir, "target");
    await mkdir(join(target, "inner"), { recursive: true });
    // renaming a file over a non-empty folder fails
    await expect(writeSecretFile(target, "x")).rejects.toThrow();
    expect(await readdir(dir)).toEqual(["target"]);
  });

  it("refuses a secret file others can read, from the handle it reads, and names a missing one", async () => {
    const dir = await dirOf();
    const path = join(dir, "open");
    await writeFile(path, "A\n");
    await chmod(path, 0o644);
    await expect(readSecretFile(path, "refresh token")).rejects.toThrow(/can be read by others/);
    await expect(readSecretFile(join(dir, "missing"), "refresh token")).rejects.toThrow(/does not exist/);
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
    const dry = await run(w2, ["--dry-run"], { env: { BEELINE_CURLRC: "" }, envText: `GMAIL_CLIENT_ID=i\nNEWSLETTER_LIST_ID=${LIST}\nBEELINE_CURLRC=/nonexistent/curlrc\n` });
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

describe("the OAuth client file", () => {
  const google = (top: "installed" | "web", fields: Record<string, unknown> = {}) =>
    JSON.stringify({ [top]: { client_id: SECRETS.clientId, project_id: "made-up", client_secret: SECRETS.clientSecret, redirect_uris: ["http://localhost"], ...fields } }, null, 2);
  const noSettingsId = `NEWSLETTER_LIST_ID=${LIST}\n`;
  const noMarker = (r: { out: string; err: string }) => {
    for (const marker of Object.values(SECRETS)) {
      expect(r.out).not.toContain(marker);
      expect(r.err).not.toContain(marker);
    }
  };

  for (const top of ["installed", "web"] as const) {
    it(`takes the id and secret from Google's JSON (${top}), with no GMAIL_CLIENT_ID in the settings`, async () => {
      const w = world();
      add(w, "a1");
      const r = await run(w, [], { clientFile: `${google(top)}\n`, envText: noSettingsId });
      expect(r.code).toBe(0);
      expect(w.tokenBodies[0]!.get("client_id")).toBe(SECRETS.clientId);
      expect(w.tokenBodies[0]!.get("client_secret")).toBe(SECRETS.clientSecret);
      expect(w.tokenBodies[0]!.get("refresh_token")).toBe(SECRETS.refresh);
      noMarker(r);
    });
  }

  it("accepts a settings id that matches the JSON, and the bare secret with the id in the settings", async () => {
    const w = world();
    add(w, "a1");
    const same = await run(w, [], { clientFile: google("installed"), envText: `GMAIL_CLIENT_ID=${SECRETS.clientId}\n${noSettingsId}` });
    expect(same.code).toBe(0);
    const bare = await run(w, []);
    expect(bare.code).toBe(0);
    expect(w.tokenBodies.at(-1)!.get("client_secret")).toBe(SECRETS.clientSecret);
    expect(w.tokenBodies.at(-1)!.get("client_id")).toBe(SECRETS.clientId);
  });

  it("wants GMAIL_CLIENT_ID in the settings when the file is the bare secret", async () => {
    const r = await run(world(), [], { envText: noSettingsId });
    expect(r.code).toBe(2);
    expect(r.err).toContain("GMAIL_CLIENT_ID is needed in the settings");
    noMarker(r);
  });

  it("refuses to run when the settings id and the JSON's differ, without printing either", async () => {
    const r = await run(world(), [], { clientFile: google("installed"), envText: `GMAIL_CLIENT_ID=MARKER-other-id\n${noSettingsId}` });
    expect(r.code).toBe(2);
    expect(r.err).toContain("differs");
    expect(r.err).not.toContain("MARKER-other-id");
    noMarker(r);
  });

  it("refuses JSON that does not parse, or lacks a field, naming the field and quoting nothing", async () => {
    const cases: Array<[string, string]> = [
      [`{ not json ${SECRETS.clientSecret}`, "not valid JSON"],
      [JSON.stringify({ other: { client_id: SECRETS.clientId, client_secret: SECRETS.clientSecret } }), 'no "installed" or "web" object'],
      [JSON.stringify({ installed: { client_id: SECRETS.clientId } }), "has no client_secret"],
      [JSON.stringify({ installed: { client_secret: SECRETS.clientSecret } }), "has no client_id"],
      [JSON.stringify({ installed: { client_id: SECRETS.clientId, client_secret: 7 } }), "has no client_secret"],
      [`{"installed": "${SECRETS.clientSecret}"}`, 'no "installed" or "web" object'],
    ];
    for (const [file, message] of cases) {
      const r = await run(world(), [], { clientFile: file, envText: noSettingsId });
      expect(r.code).toBe(2);
      expect(r.err).toContain(message);
      noMarker(r);
    }
  });

  it("refuses a file that is neither the JSON nor one line", async () => {
    const r = await run(world(), [], { clientFile: `${SECRETS.clientSecret}\nsecond line\n` });
    expect(r.code).toBe(2);
    expect(r.err).toContain("neither Google's client JSON nor the client secret alone on one line");
    noMarker(r);
  });

  it("signs in with the client from Google's JSON", async () => {
    const { env, tokenPath } = await setup({ noToken: true, clientFile: google("installed"), envText: noSettingsId });
    const out: string[] = [];
    const exchanges: URLSearchParams[] = [];
    let browsed: Promise<string> = Promise.resolve("");
    const code = await signIn([], {
      env,
      out: (l) => {
        out.push(l);
        const addr = /(https:\/\/accounts\.google\.com\S+)/.exec(l)?.[1];
        if (addr) {
          const u = new URL(addr);
          expect(u.searchParams.get("client_id")).toBe(SECRETS.clientId);
          browsed = fetch(`${u.searchParams.get("redirect_uri")}/?code=c&state=${u.searchParams.get("state")}`).then((res) => res.text());
        }
      },
      err: (l) => out.push(l),
      fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        exchanges.push(new URLSearchParams(String(init?.body)));
        return json(200, { refresh_token: SECRETS.refresh });
      }) as typeof fetch,
    });
    await browsed;
    expect(code).toBe(0);
    expect(exchanges[0]!.get("client_secret")).toBe(SECRETS.clientSecret);
    expect(await readFile(tokenPath, "utf8")).toBe(`${SECRETS.refresh}\n`);
    for (const marker of [SECRETS.clientSecret, SECRETS.refresh]) expect(out.join("")).not.toContain(marker);
  });
});

describe("loading issues from downloaded .eml files", () => {
  const at = (iso: string) => new Date(iso).toUTCString().replace("GMT", "+0000");
  /** A message as Gmail's "Download message" gives it: the list's mail with a Received line for when Gmail took it. */
  const file = (id: string, received: string, spec: Spec = {}) => eml({ messageId: `<${id}@example.org>`, ...spec, headers: { Received: `from mail.example.net by mx.example.org; ${at(received)}`, ...spec.headers } });

  async function runEml(w: World, files: Record<string, Buffer | string>, argv: string[] = [], extra: Parameters<typeof setup>[0] = {}) {
    const folder = await mkdtemp(join(tmpdir(), "eml-"));
    for (const [name, content] of Object.entries(files)) await writeFile(join(folder, name), content);
    await mkdir(join(folder, "nested.eml"));
    await writeFile(join(folder, "nested.eml", "inside.eml"), file("inside", "2026-12-01T16:00:00Z"));
    return run(w, ["--eml", folder, ...argv], { noGmail: true, ...extra });
  }

  it("treats each file as a message, and names the file in every line", async () => {
    const w = world();
    const r = await runEml(w, {
      "issue.eml": file("issue", "2026-12-01T16:05:00Z"),
      "reply.eml": file("reply", "2026-12-01T17:00:00Z", { headers: { "In-Reply-To": "<issue@example.org>" } }),
      "other.eml": file("other", "2026-12-01T17:10:00Z", { subject: "Canvas outage" }),
      "forged.eml": file("forged", "2026-12-01T17:20:00Z", { headers: { "Authentication-Results": "mx; dkim=fail header.d=example.org; dmarc=fail" } }),
      "again.eml": file("issue", "2026-12-01T18:00:00Z"),
      "broken.eml": "this is not a message at all",
      "notes.txt": "ignored",
    });
    expect(w.posts.map((p) => p.body.message_id)).toEqual(["<issue@example.org>"]);
    expect(w.posts[0]!.body.sent_at).toBe("2026-12-01T16:05:00.000Z");
    expect(w.tokenRequests).toBe(0);
    expect(r.out).toMatch(/^sent <issue@example.org> .* \[issue\.eml\] sent 2026-12-01T16:05:00\.000Z, 0 pictures$/m);
    expect(r.out).toMatch(/skipped <reply@example.org> .* \[reply\.eml\]: a reply/);
    expect(r.out).toMatch(/skipped <other@example.org> .* \[other\.eml\]: other subject/);
    expect(r.out).toMatch(/skipped <forged@example.org> .* \[forged\.eml\]: failed authentication/);
    expect(r.out).toMatch(/skipped <issue@example.org> .* \[again\.eml\]: a duplicate of issue\.eml/);
    expect(r.out).toMatch(/failed broken\.eml: no usable time/);
    expect(r.out).toContain("summary: 1 sent, 0 unchanged, 0 waiting, 4 skipped, 1 failed, 1 ignored (not .eml)");
    expect(r.out).not.toContain("inside");
    expect(r.code).toBe(1);
  });

  it("takes the time from the topmost Received header, then the Date header, and fails with neither", async () => {
    const w = world();
    const two = Buffer.concat([Buffer.from(`Received: from b; ${at("2026-12-01T16:05:00Z")}\r\nReceived: from a; ${at("2026-11-30T01:00:00Z")}\r\n`), eml({ messageId: "<two@example.org>" })]);
    const r = await runEml(w, {
      "a-two.eml": two,
      "b-garbled.eml": eml({ messageId: "<garbled@example.org>", headers: { Received: "from x; not a date", Date: "Tue, 01 Dec 2026 09:00:00 -0800" } }),
      "c-none.eml": eml({ messageId: "<none@example.org>" }),
      "d-nothing.eml": eml({ messageId: "<nothing@example.org>", headers: { Date: null } }),
    });
    const sent = Object.fromEntries(w.posts.map((p) => [p.body.message_id, p.body.sent_at]));
    expect(sent).toEqual({ "<two@example.org>": "2026-12-01T16:05:00.000Z", "<garbled@example.org>": "2026-12-01T17:00:00.000Z", "<none@example.org>": "2026-12-01T16:00:00.000Z" });
    // only a fallback is said in the line
    expect(r.out).toMatch(/sent <two@example.org> [^\n]*pictures\n/);
    expect(r.out).toMatch(/sent <garbled@example.org> .* sent 2026-12-01T17:00:00\.000Z \(time taken from the Date header/);
    expect(r.out).toMatch(/sent <none@example.org> .*\(time taken from the Date header/);
    expect(r.out).toMatch(/failed d-nothing\.eml: no usable time/);
  });

  it("sends oldest first by that time, whatever the file names", async () => {
    const w = world();
    await runEml(w, { "a.eml": file("third", "2026-12-02T10:00:00Z"), "b.eml": file("first", "2026-12-01T10:00:00Z"), "c.eml": file("second", "2026-12-01T20:00:00Z") });
    expect(w.posts.map((p) => p.body.message_id)).toEqual(["<first@example.org>", "<second@example.org>", "<third@example.org>"]);
  });

  it("applies the hour's wait to that time, and does not make the nine-day complaint", async () => {
    const w = world();
    const waiting = await runEml(w, { "new.eml": file("new", new Date(NOW.getTime() - 30 * 60_000).toISOString()) });
    expect(waiting.out).toMatch(/waiting <new@example.org> .* \[new\.eml\]/);
    expect(waiting.code).toBe(0);
    const old = await runEml(world(), { "old.eml": file("old", "2026-10-01T10:00:00Z") });
    expect(old.err).toBe("");
    expect(old.code).toBe(0);
    const none = await runEml(world(), {});
    expect(none.code).toBe(0);
  });

  it("--dry-run needs no Gmail files and no Beeline key, and sends nothing", async () => {
    const w = world();
    const r = await runEml(w, { "issue.eml": file("issue", "2026-12-01T16:05:00Z") }, ["--dry-run"], { noCurlrc: true });
    expect(r.code).toBe(0);
    expect(r.out).toContain("would send <issue@example.org>");
    expect(w.posts).toHaveLength(0);
    expect(w.tokenRequests).toBe(0);
    // sending still needs the key
    const send = await runEml(world(), { "issue.eml": file("issue", "2026-12-01T16:05:00Z") }, [], { noCurlrc: true });
    expect(send.code).toBe(2);
    expect(send.err).toContain("Beeline API key file");
  });

  it("still needs the list id, and cannot be combined with --all", async () => {
    const noList = await runEml(world(), {}, [], { envText: `GMAIL_CLIENT_ID=x\n` });
    expect(noList.code).toBe(2);
    expect(noList.err).toContain("NEWSLETTER_LIST_ID");
    const both = await run(world(), ["--eml", "/nonexistent", "--all"], { noGmail: true });
    expect(both.code).toBe(2);
  });

  it("prints no secret, through a failed send or a refused sender", async () => {
    const w = world();
    w.replies = [() => json(500, { error: SECRETS.apiKey }), () => json(403, { error: "sender_refused" })];
    const r = await runEml(w, { "a.eml": file("a", "2026-12-01T10:00:00Z"), "b.eml": file("b", "2026-12-01T11:00:00Z") });
    expect(r.out).toContain("failed <a@example.org>");
    expect(r.out).toContain("refused sender");
    for (const marker of Object.values(SECRETS)) {
      expect(r.out).not.toContain(marker);
      expect(r.err).not.toContain(marker);
    }
  });
});

describe("the second review's findings", () => {
  const google = (fields: Record<string, unknown>) => JSON.stringify({ installed: fields });
  const noSettingsId = `NEWSLETTER_LIST_ID=${LIST}\n`;

  it("trims the client JSON's fields before checking, comparing and using them", async () => {
    const w = world();
    add(w, "a1");
    const padded = google({ client_id: `  ${SECRETS.clientId}\n`, client_secret: `\t${SECRETS.clientSecret}  ` });
    const ok = await run(w, [], { clientFile: padded, envText: `GMAIL_CLIENT_ID=${SECRETS.clientId}\n${noSettingsId}` });
    expect(ok.code).toBe(0);
    expect(w.tokenBodies[0]!.get("client_id")).toBe(SECRETS.clientId);
    expect(w.tokenBodies[0]!.get("client_secret")).toBe(SECRETS.clientSecret);
    const blank = await run(world(), [], { clientFile: google({ client_id: SECRETS.clientId, client_secret: "   " }), envText: noSettingsId });
    expect(blank.code).toBe(2);
    expect(blank.err).toContain("has no client_secret");
  });

  it("does not take an array as the app's issue", async () => {
    const w = world();
    add(w, "a1");
    w.replies = [() => json(201, { created: true, files_missing: [], issue: [] })];
    const r = await run(w);
    expect(r.out).toContain("not the app's answer");
    expect(r.code).toBe(1);
  });

  it("counts a Message-ID as seen only after it was sent, so a failed attempt leaves the second copy eligible", async () => {
    const folder = await mkdtemp(join(tmpdir(), "eml-"));
    const withReceived = (name: string, when: string) => writeFile(join(folder, name), eml({ messageId: "<same@example.org>", headers: { Received: `from x; ${new Date(when).toUTCString().replace("GMT", "+0000")}` } }));
    await withReceived("a.eml", "2026-12-01T10:00:00Z");
    await withReceived("b.eml", "2026-12-01T11:00:00Z");
    const w = world();
    w.replies = [() => json(500, { error: "oops" }), created];
    const r = await run(w, ["--eml", folder], { noGmail: true });
    expect(w.posts).toHaveLength(2);
    expect(r.out).toContain("failed <same@example.org>");
    expect(r.out).toMatch(/sent <same@example.org> .*\[b\.eml\]/);
    // a duplicate after a good send is still a duplicate, in a dry run too
    const dry = await run(world(), ["--eml", folder, "--dry-run"], { noGmail: true });
    expect(dry.out).toContain("would send <same@example.org>");
    expect(dry.out).toMatch(/skipped <same@example.org> .*\[b\.eml\]: a duplicate of a\.eml/);
  });

  it("says a Gmail rate limit is a rate limit, and leaves other 403s as a refused token", async () => {
    const w = world();
    add(w, "a1");
    w.listError = () => json(403, { error: { code: 403, errors: [{ reason: "userRateLimitExceeded" }], status: "PERMISSION_DENIED" } });
    const limited = await run(w);
    expect(limited.code).toBe(1);
    expect(limited.err).toBe("Gmail reported a rate or quota limit (userRateLimitExceeded); the token is fine, try again later\n");
    w.listError = () => json(403, { error: { code: 403, errors: [{ reason: "insufficientPermissions" }] } });
    const refused = await run(w);
    expect(refused.err).toBe("Gmail refused the token (HTTP 403); sign in again with pnpm newsletters:sign-in\n");
  });

  it("gives Gmail requests a deadline, and a timeout is a network failure and not a refused token", async () => {
    const w = world();
    add(w, "a1");
    w.hangGmail = true;
    const r = await run(w, [], {}, NOW, { requestTimeoutMs: 30 });
    expect(r.code).toBe(1);
    expect(r.err).toBe("Gmail could not be reached to get an access token\n");
    expect(r.err).not.toContain("refused");
  });

  it("treats --eml followed by a flag, or by nothing, as a usage error, but accepts ./--dry-run as a path", async () => {
    for (const argv of [["--eml", "--dry-run"], ["--eml"], ["--dry-run", "--eml"]]) {
      const r = await run(world(), argv, { noGmail: true });
      expect(r.code).toBe(2);
      expect(r.err).toContain("usage: pnpm newsletters:read");
    }
    const odd = await run(world(), ["--eml", "./--dry-run-not-here"], { noGmail: true });
    expect(odd.err).not.toContain("usage:");
    expect(odd.code).toBe(1);
  });

  it("reads folding whitespace around the dot of a property name", async () => {
    const verdict = async (value: string) => authenticationVerdict(await parseMessage(eml({ headers: { "Authentication-Results": value } })));
    expect(await verdict("mx.example.net; dkim=pass header . d=example.org")).toBe("pass");
    expect(await verdict("mx.example.net; dkim=pass header.d = example.org")).toBe("pass");
    expect(await verdict("mx.example.net; dmarc=pass header .from= example.org")).toBe("pass");
    expect(await verdict("mx.example.net; dmarc=pass header . from=other.test")).toBe("fail");
    expect(await verdict("mx.example.net; dkim=pass header . d=other.test")).toBe("fail");
  });

  it("reads the clock when deciding whether a message has waited its hour", async () => {
    const w = world();
    add(w, "a1", {}, new Date(NOW.getTime() - 30 * 60_000));
    let calls = 0;
    // the first look at the clock is NOW, and each later one is 40 minutes after the one before
    const r = await run(w, [], {}, () => new Date(NOW.getTime() + 40 * 60_000 * calls++));
    expect(r.out).toContain("sent <a1@example.org>");
    expect(r.out).not.toMatch(/^waiting /m);
  });

  it("gives the sign-in's token exchange a deadline, and says nothing of what came back", async () => {
    const { env, tokenPath } = await setup({ noToken: true });
    const out: string[] = [];
    const err: string[] = [];
    let browsed: Promise<string> = Promise.resolve("");
    const code = await signIn([], {
      env,
      exchangeTimeoutMs: 30,
      out: (l) => {
        out.push(l);
        const addr = /(https:\/\/accounts\.google\.com\S+)/.exec(l)?.[1];
        if (addr) {
          const u = new URL(addr);
          browsed = fetch(`${u.searchParams.get("redirect_uri")}/?code=c&state=${u.searchParams.get("state")}`).then((res) => res.text());
        }
      },
      err: (l) => err.push(l),
      fetchImpl: ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted"))))) as typeof fetch,
    });
    await browsed;
    expect(code).toBe(1);
    expect(err.join("")).toBe("sign-in failed: Google's token endpoint did not answer in time\n");
    await expect(stat(tokenPath)).rejects.toThrow();
  });

  it("does not pass a truncated JPEG through unchanged at step zero", async () => {
    const good = await noiseJpeg(600, 400);
    const broken = good.subarray(0, Math.floor(good.length * 0.5));
    expect((await sharp(broken).metadata()).width).toBe(600);
    expect((await shrinkPicture({ cid: "x", bytes: broken }, 0)).content_type).toBe("application/octet-stream");
    expect((await shrinkPicture({ cid: "y", bytes: good }, 0)).bytes.equals(good)).toBe(true);
  });
});

describe("the sign-in listener and a malformed request", () => {
  it("answers a request with a bad target with 400 and goes on waiting for the real redirect", async () => {
    const { env, tokenPath } = await setup({ noToken: true });
    const { connect } = await import("node:net");
    let first = "";
    let finished: Promise<unknown> = Promise.resolve();
    const code = await signIn([], {
      env,
      out: (l) => {
        const addr = /(https:\/\/accounts\.google\.com\S+)/.exec(l)?.[1];
        if (!addr) return;
        const u = new URL(addr);
        const redirect = u.searchParams.get("redirect_uri")!;
        const port = Number(new URL(redirect).port);
        finished = new Promise<void>((resolve, reject) => {
          const socket = connect(port, "127.0.0.1", () => socket.write("GET http://[bad HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"));
          socket.on("data", (d) => (first += d.toString()));
          socket.on("error", reject);
          // once the bad request has been answered, the real redirect follows
          socket.on("close", () => fetch(`${redirect}/?code=c&state=${u.searchParams.get("state")}`).then(() => resolve(), reject));
        });
      },
      err: () => undefined,
      fetchImpl: (async () => json(200, { refresh_token: SECRETS.refresh })) as typeof fetch,
    });
    await finished;
    expect(first.startsWith("HTTP/1.1 400")).toBe(true);
    expect(code).toBe(0);
    expect(await readFile(tokenPath, "utf8")).toBe(`${SECRETS.refresh}\n`);
  });
});
