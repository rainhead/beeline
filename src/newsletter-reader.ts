import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CredentialsError, credentialPaths, readClient, readSecretFile, readSettings } from "./gmail-credentials.js";
import { buildBody, listIdOf, parseMessage, receivedTime, recognise, type ParsedMessage } from "./newsletter-issue.js";

/**
 * `pnpm newsletters:read`: reads a Gmail mailbox, picks out the issues of the
 * Master Melittologist weekly communique and sends each to Beeline
 * (`POST /api/v1/newsletters/communique/issues`). It runs on a workstation
 * from a systemd timer every hour (docs/runbooks/newsletter-reader.md), and
 * once by hand with --all to load the back issues. It keeps no state: each run
 * asks Gmail for the list's mail of the last 14 days and sends every issue
 * among it, which the app answers as unchanged when it already has it.
 *
 * The output is plain lines for a journal: one for each message sent, skipped
 * or failed, then a summary. No line holds a credential.
 */

export const DEFAULT_ORIGIN = "https://melittologist.org";
export const DEFAULT_SLUG = "communique";
export const GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
/** A message is sent once it is this old, so that a corrected resend can arrive first. */
export const WAIT_MS = 60 * 60 * 1000;
/** The program complains when the newest issue it sees is older than this. */
export const STALE_MS = 9 * 24 * 60 * 60 * 1000;
export const WINDOW_DAYS = 14;
/** Seconds to wait between tries when the app is down (a deploy takes about two minutes). */
export const RETRY_WAITS = [10, 30, 60, 120];

const USAGE = `usage: pnpm newsletters:read [--all] [--dry-run]
       pnpm newsletters:read --eml <folder> [--dry-run]

  --all       ask Gmail for every message of the list, not the last ${WINDOW_DAYS} days (the back issues)
  --dry-run   send nothing; say what would be sent and what would be skipped
  --eml <dir> read the *.eml files in a folder (messages downloaded from Gmail's web page) instead of asking Gmail; no Gmail credentials are read

Settings are NAME=value lines in ${credentialPaths({}).settings} (the environment overrides them):
NEWSLETTER_LIST_ID, and optionally BEELINE_ORIGIN (default ${DEFAULT_ORIGIN}), NEWSLETTER_SLUG
(default ${DEFAULT_SLUG}), GMAIL_USER (default me), BEELINE_CURLRC (default ~/.config/beeline/curlrc,
the Beeline API key) and GMAIL_CLIENT_ID (only when the client file holds the bare secret). The OAuth
client, Google's JSON or the bare secret, is alone in ${credentialPaths({}).clientSecret} and the refresh
token alone in ${credentialPaths({}).token}; see docs/runbooks/newsletter-reader.md.`;

export type Io = {
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  err: (line: string) => void;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** Waits this many seconds; tests replace it so that they do not wait. */
  sleep?: (seconds: number) => Promise<void>;
  /** The deadline for one request to the app, body included, in milliseconds (60 seconds). */
  requestTimeoutMs?: number;
};

/** Thrown when Gmail will not let the program in. */
class GmailRefused extends Error {}
/** Thrown when Gmail says it is being asked too often; the token is fine. */
class GmailBusy extends Error {}
/** Thrown when Beeline could not be reached after the waits. */
class GaveUp extends Error {}
/** Thrown when Beeline refuses the API key. */
class KeyRefused extends Error {}

const shortCode = (v: unknown): string => (typeof v === "string" && /^[a-z][a-z_]{0,39}$/.test(v) ? v : "no reason given");

/** The bearer token in the one-line curl config file `header = "Authorization: Bearer <token>"`. */
async function readApiKey(path: string): Promise<string> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new CredentialsError(`the Beeline API key file ${path} cannot be read`);
  }
  const token = /Bearer\s+([^\s"']+)/.exec(text)?.[1];
  if (token === undefined) throw new CredentialsError(`the Beeline API key file ${path} has no Authorization: Bearer line`);
  return token;
}

type Settings = {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  listId: string;
  origin: string;
  slug: string;
  user: string;
  apiKey: string | null;
};

async function loadSettings(env: NodeJS.ProcessEnv, needKey: boolean, needGmail: boolean): Promise<Settings> {
  const paths = credentialPaths(env);
  const file = await readSettings(env, paths);
  const get = (name: string): string | undefined => {
    const v = file.get(name)?.trim();
    return v ? v : undefined;
  };
  const missing = ["NEWSLETTER_LIST_ID"].filter((n) => get(n) === undefined);
  if (missing.length > 0) throw new CredentialsError(`missing settings in ${paths.settings}: ${missing.join(", ")} (see docs/runbooks/newsletter-reader.md)`);
  const listId = listIdOf(get("NEWSLETTER_LIST_ID"));
  if (listId === null) throw new CredentialsError("NEWSLETTER_LIST_ID is empty");
  // reading files needs no Gmail credentials, and the api-key and token files are then not opened
  const client = needGmail ? await readClient(paths.clientSecret, get("GMAIL_CLIENT_ID")) : { clientId: "", clientSecret: "" };
  return {
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    refreshToken: needGmail ? await readSecretFile(paths.token, "refresh token") : "",
    listId,
    origin: (get("BEELINE_ORIGIN") ?? DEFAULT_ORIGIN).replace(/\/+$/, ""),
    slug: get("NEWSLETTER_SLUG") ?? DEFAULT_SLUG,
    user: get("GMAIL_USER") ?? "me",
    apiKey: needKey ? await readApiKey(get("BEELINE_CURLRC") ?? join(homedir(), ".config", "beeline", "curlrc")) : null,
  };
}

/**
 * A small Gmail client: an access token from the refresh token, then the two
 * calls the program needs. The access token lives an hour, and the load of all
 * the back issues may take longer, so it is renewed a minute before it runs out
 * (from `expires_in`) and once more if Gmail answers a call with 401. Only a
 * refused refresh token is "sign in again".
 */
function gmailClient(s: Settings, fetchImpl: typeof fetch, clock: () => Date, timeoutMs: number) {
  /** One request with a deadline that covers reading the body; a timeout is a network failure. */
  const exchange = async (url: string, init: RequestInit, what: string): Promise<{ status: number; ok: boolean; body: unknown }> => {
    try {
      const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      const text = await res.text();
      let body: unknown = null;
      try {
        body = JSON.parse(text);
      } catch {
        // not JSON
      }
      return { status: res.status, ok: res.ok, body };
    } catch {
      throw new Error(`Gmail could not be reached${what}`);
    }
  };
  let access: { token: string; expiresAt: number } | null = null;
  const token = async (): Promise<string> => {
    if (access !== null && clock().getTime() < access.expiresAt) return access.token;
    const res = await exchange(
      TOKEN_URL,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: s.clientId, client_secret: s.clientSecret, refresh_token: s.refreshToken, grant_type: "refresh_token" }),
      },
      " to get an access token",
    );
    const answer = (typeof res.body === "object" && res.body !== null ? res.body : {}) as { access_token?: unknown; expires_in?: unknown; error?: unknown };
    if (res.status === 400 || res.status === 401) throw new GmailRefused(`Gmail refused the token (${shortCode(answer.error)}); sign in again with pnpm newsletters:sign-in`);
    if (!res.ok || typeof answer.access_token !== "string") throw new Error(`Gmail's token endpoint answered HTTP ${res.status}`);
    const lives = typeof answer.expires_in === "number" && answer.expires_in > 0 ? answer.expires_in : 3600;
    access = { token: answer.access_token, expiresAt: clock().getTime() + Math.max(0, lives - 60) * 1000 };
    return access.token;
  };
  const call = async (path: string): Promise<unknown> => {
    for (let renewed = false; ; renewed = true) {
      const res = await exchange(`${GMAIL_API}/${encodeURIComponent(s.user)}/${path}`, { headers: { authorization: `Bearer ${await token()}` } }, "");
      if (res.status === 401 && !renewed) {
        access = null;
        continue;
      }
      if (res.status === 403) {
        // a 403 that reports a rate or quota limit is not a refused token
        const reasons = JSON.stringify(res.body ?? "");
        const limit = /userRateLimitExceeded|rateLimitExceeded|quotaExceeded/.exec(reasons)?.[0];
        if (limit !== undefined) throw new GmailBusy(`Gmail reported a rate or quota limit (${limit}); the token is fine, try again later`);
      }
      if (res.status === 401 || res.status === 403) throw new GmailRefused(`Gmail refused the token (HTTP ${res.status}); sign in again with pnpm newsletters:sign-in`);
      if (!res.ok) throw new Error(`Gmail answered HTTP ${res.status}`);
      return res.body;
    }
  };
  return {
    /** The ids of the list's messages, newest first. */
    async list(all: boolean): Promise<string[]> {
      const q = `list:${s.listId}${all ? "" : ` newer_than:${WINDOW_DAYS}d`}`;
      const ids: string[] = [];
      let pageToken: string | undefined;
      do {
        const params = new URLSearchParams({ q, maxResults: "500", ...(pageToken ? { pageToken } : {}) });
        const page = (await call(`messages?${params}`)) as { messages?: Array<{ id: string }>; nextPageToken?: string };
        for (const m of page.messages ?? []) ids.push(m.id);
        pageToken = page.nextPageToken;
      } while (pageToken);
      return ids;
    },
    /** One message as Gmail has it: the raw RFC 822 bytes and the time the mailbox received it. */
    async raw(id: string): Promise<{ bytes: Buffer; internalDate: Date }> {
      const m = (await call(`messages/${encodeURIComponent(id)}?format=raw`)) as { raw?: string; internalDate?: string };
      if (typeof m.raw !== "string" || typeof m.internalDate !== "string") throw new Error(`Gmail's message ${id} has no raw body or date`);
      const internalDate = new Date(Number(m.internalDate));
      if (Number.isNaN(internalDate.getTime())) throw new Error(`Gmail's message ${id} has no usable date`);
      return { bytes: Buffer.from(m.raw, "base64url"), internalDate };
    },
  };
}

type SendResult = { kind: "sent" | "unchanged"; filesMissing: string[] } | { kind: "refused" | "failed"; why: string };

async function post(s: Settings, body: unknown, fetchImpl: typeof fetch, sleep: (s: number) => Promise<void>, timeoutMs: number): Promise<SendResult> {
  const url = `${s.origin}/api/v1/newsletters/${encodeURIComponent(s.slug)}/issues`;
  const payload = JSON.stringify(body);
  for (let attempt = 0; ; attempt++) {
    let status = 0;
    let text = "";
    try {
      // The deadline covers the body too, and a timeout is treated like any network failure.
      const signal = AbortSignal.timeout(timeoutMs);
      const res = await fetchImpl(url, { method: "POST", headers: { authorization: `Bearer ${s.apiKey}`, "content-type": "application/json" }, body: payload, signal });
      status = res.status;
      text = await res.text();
    } catch {
      status = 0;
    }
    if (status === 0 || status === 503) {
      const wait = RETRY_WAITS[attempt];
      if (wait === undefined) throw new GaveUp(status === 0 ? "Beeline could not be reached" : "Beeline answered 503 (down or in maintenance)");
      await sleep(wait);
      continue;
    }
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      // not JSON
    }
    const answer = (typeof parsed === "object" && parsed !== null ? parsed : {}) as { error?: unknown; created?: unknown; files_missing?: unknown; issue?: unknown };
    if (status === 401) throw new KeyRefused(`Beeline refused the API key (HTTP 401)`);
    if (status === 403 && answer.error === "sender_refused") return { kind: "refused", why: "the app does not accept this sender" };
    if (status === 403) throw new KeyRefused(`Beeline refused the API key for this endpoint (HTTP 403, ${shortCode(answer.error)})`);
    if (status !== 200 && status !== 201) return { kind: "failed", why: `HTTP ${status}, ${shortCode(answer.error)}` };
    // Only the app's own answer counts: { created, files_written, files_missing, issue }.
    const genuine = answer.created === (status === 201) && Array.isArray(answer.files_missing) && typeof answer.issue === "object" && answer.issue !== null && !Array.isArray(answer.issue);
    if (!genuine) return { kind: "failed", why: `HTTP ${status} but not the app's answer, so not counted as sent` };
    const filesMissing = (answer.files_missing as unknown[]).map((h) => (typeof h === "string" && /^[0-9a-f]{4,64}$/.test(h) ? h : "unknown"));
    return { kind: status === 201 ? "sent" : "unchanged", filesMissing };
  }
}

/** One message as a source hands it over: the raw bytes and when the mailbox took it. */
export type RawMessage = {
  /** What to call it in a log line when it cannot be read: a Gmail id, or a file name. */
  id: string;
  /** Set by a source of files: the file name, shown at the end of every log line about the message. */
  name?: string;
  bytes: Buffer;
  time: Date;
  /** Said in the log line when the time is not the usual one. */
  timeNote?: string;
};
/** A message a source could not hand over. */
export type Unreadable = { id: string; name?: string; problem: string };

/**
 * Where raw messages come from: Gmail, or a folder of downloaded files, and later
 * perhaps one big mbox file. A source yields them in the order to send them.
 */
export interface MessageSource {
  messages(): AsyncIterable<RawMessage | Unreadable>;
  /** Files the source passed over without reading, for the summary. */
  ignored?(): number;
}

function gmailSource(settings: Settings, fetchImpl: typeof fetch, clock: () => Date, all: boolean, timeoutMs: number): MessageSource {
  const gmail = gmailClient(settings, fetchImpl, clock, timeoutMs);
  return {
    async *messages() {
      const ids = await gmail.list(all);
      for (const id of ids.reverse()) {
        try {
          const raw = await gmail.raw(id);
          yield { id, bytes: raw.bytes, time: raw.internalDate };
        } catch (e) {
          if (e instanceof GmailRefused || e instanceof GmailBusy) throw e;
          yield { id, problem: `could not be read (${e instanceof Error ? e.message : "unknown"})` };
        }
      }
    },
  };
}

/** The `*.eml` files of one folder (not its subfolders), oldest first by the time Gmail took each. */
function folderSource(dir: string): MessageSource {
  let ignored = 0;
  return {
    ignored: () => ignored,
    async *messages() {
      const entries = await readdir(dir, { withFileTypes: true });
      const found: Array<RawMessage | Unreadable> = [];
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (!entry.name.toLowerCase().endsWith(".eml")) {
          ignored += 1;
          continue;
        }
        let bytes: Buffer;
        try {
          bytes = await readFile(join(dir, entry.name));
        } catch {
          found.push({ id: entry.name, name: entry.name, problem: "could not be read" });
          continue;
        }
        try {
          const message = await parseMessage(bytes);
          const when = receivedTime(message);
          if (when === null) found.push({ id: entry.name, name: entry.name, problem: "no usable time in its Received or Date header" });
          else found.push({ id: entry.name, name: entry.name, bytes, time: when.time, ...(when.fallback ? { timeNote: "time taken from the Date header, since no Received header gave one" } : {}) });
        } catch {
          found.push({ id: entry.name, name: entry.name, problem: "is not a message that could be read" });
        }
      }
      const at = (m: RawMessage | Unreadable) => ("time" in m ? m.time.getTime() : Number.NEGATIVE_INFINITY);
      found.sort((x, y) => at(x) - at(y) || x.id.localeCompare(y.id));
      for (const m of found) yield m;
    },
  };
}

/** A message's subject for a log line: one line, short, with nothing that could break the line. */
const label = (m: ParsedMessage): string => JSON.stringify((m.subject ?? "").replace(/\s+/g, " ").slice(0, 80));

export async function readNewsletters(argv: readonly string[], io: Io): Promise<number> {
  let all = false;
  let dryRun = false;
  let emlDir: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--all") all = true;
    else if (a === "--dry-run") dryRun = true;
    // the folder is the next word, and a flag in its place is a mistake (a path such as ./--dry-run is still a path)
    else if (a === "--eml" && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--")) emlDir = argv[++i]!;
    else {
      io.err(`${USAGE}\n`);
      return 2;
    }
  }
  if (emlDir !== null && all) {
    io.err(`${USAGE}\n`);
    return 2;
  }
  const fetchImpl = io.fetchImpl ?? fetch;
  const clock = io.now ?? (() => new Date());
  const sleep = io.sleep ?? ((s: number) => new Promise<void>((r) => setTimeout(r, s * 1000)));
  let settings: Settings;
  try {
    settings = await loadSettings(io.env, !dryRun, emlDir === null);
  } catch (e) {
    if (!(e instanceof CredentialsError)) throw e;
    io.err(`${e.message}\n`);
    return 2;
  }
  const source = emlDir !== null ? folderSource(emlDir) : gmailSource(settings, fetchImpl, clock, all, io.requestTimeoutMs ?? 60_000);

  const counts = { sent: 0, unchanged: 0, wouldSend: 0, skipped: 0, failed: 0, waiting: 0, filesMissing: 0 };
  let newestIssue: Date | null = null;
  let complaint: string | null = null;
  const seenIds = new Map<string, string>();
  try {
    for await (const raw of source.messages()) {
      const where = raw.name === undefined ? "" : ` [${raw.name}]`;
      if ("problem" in raw) {
        counts.failed += 1;
        io.out(`failed ${raw.id}: ${raw.problem}\n`);
        continue;
      }
      let message: ParsedMessage;
      try {
        message = await parseMessage(raw.bytes);
      } catch (e) {
        counts.failed += 1;
        io.out(`failed ${raw.id}: could not be read (${e instanceof Error ? e.message : "unknown"})\n`);
        continue;
      }
      const internalDate = raw.time;
      const verdict = recognise(message, settings.listId);
      if (!verdict.issue) {
        counts.skipped += 1;
        io.out(`skipped ${message.messageId ?? raw.id} ${label(message)}${where}: ${verdict.reason}\n`);
        continue;
      }
      const first = seenIds.get(message.messageId!);
      if (first !== undefined) {
        counts.skipped += 1;
        io.out(`skipped ${message.messageId} ${label(message)}${where}: a duplicate of ${first}\n`);
        continue;
      }
      if (newestIssue === null || internalDate > newestIssue) newestIssue = internalDate;
      const sentOn = internalDate.toISOString() + (raw.timeNote ? ` (${raw.timeNote})` : "");
      if (clock().getTime() - internalDate.getTime() < WAIT_MS) {
        counts.waiting += 1;
        io.out(`waiting ${message.messageId} ${label(message)}${where}: sent ${sentOn}, not yet an hour old\n`);
        continue;
      }
      const built = await buildBody(message, internalDate);
      if (!built.ok) {
        counts.failed += 1;
        io.out(`failed ${message.messageId} ${label(message)}${where}: ${built.why}\n`);
        continue;
      }
      const shrinkNote = built.step > 0 ? `, pictures shrunk to step ${built.step}` : "";
      if (dryRun) {
        counts.wouldSend += 1;
        seenIds.set(message.messageId!, raw.name ?? raw.id);
        io.out(`would send ${message.messageId} ${label(message)}${where} sent ${sentOn}, ${built.pictures} pictures${shrinkNote}\n`);
        continue;
      }
      const result = await post(settings, built.body, fetchImpl, sleep, io.requestTimeoutMs ?? 60_000);
      if (!("why" in result)) {
        counts[result.kind] += 1;
        seenIds.set(message.messageId!, raw.name ?? raw.id);
        io.out(`${result.kind} ${message.messageId} ${label(message)}${where} sent ${sentOn}, ${built.pictures} pictures${shrinkNote}\n`);
        if (result.filesMissing.length > 0) {
          counts.filesMissing += 1;
          io.out(`files missing ${message.messageId}: ${result.filesMissing.join(" ")}\n`);
        }
      } else if (result.kind === "refused") {
        counts.skipped += 1;
        io.out(`skipped ${message.messageId} ${label(message)}${where}: refused sender, ${result.why}\n`);
      } else {
        counts.failed += 1;
        io.out(`failed ${message.messageId} ${label(message)}${where}: ${result.why}\n`);
      }
    }
    // The nine-day complaint belongs to the timer's runs; a load from files is a one-off.
    if (emlDir === null) {
      if (newestIssue === null) complaint = `no issue of the newsletter in ${all ? "the mailbox" : `the last ${WINDOW_DAYS} days`}`;
      else if (clock().getTime() - newestIssue.getTime() > STALE_MS) complaint = `the newest issue seen was sent ${newestIssue.toISOString()}, more than nine days ago`;
    }
  } catch (e) {
    if (e instanceof GmailRefused || e instanceof GmailBusy || e instanceof KeyRefused || e instanceof GaveUp) complaint = e.message;
    else complaint = e instanceof Error ? e.message : "unknown error";
    io.err(`${complaint}\n`);
    io.out(summary(counts, dryRun, true, source.ignored?.() ?? 0));
    return 1;
  }
  io.out(summary(counts, dryRun, false, source.ignored?.() ?? 0));
  if (complaint !== null) io.err(`${complaint}\n`);
  return complaint !== null || counts.failed > 0 || counts.filesMissing > 0 ? 1 : 0;
}

function summary(c: { sent: number; unchanged: number; wouldSend: number; skipped: number; failed: number; waiting: number; filesMissing: number }, dryRun: boolean, stopped: boolean, ignored = 0): string {
  const parts = dryRun ? [`${c.wouldSend} would be sent`] : [`${c.sent} sent`, `${c.unchanged} unchanged`];
  parts.push(`${c.waiting} waiting`, `${c.skipped} skipped`, `${c.failed} failed`);
  if (c.filesMissing > 0) parts.push(`${c.filesMissing} with files missing`);
  if (ignored > 0) parts.push(`${ignored} ignored (not .eml)`);
  return `summary: ${parts.join(", ")}${stopped ? " (stopped early)" : ""}${dryRun ? " (dry run, nothing sent)" : ""}\n`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await readNewsletters(process.argv.slice(2), {
    env: process.env,
    out: (l) => process.stdout.write(l),
    err: (l) => process.stderr.write(l),
  });
}
