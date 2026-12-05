import { Parser } from "htmlparser2";
import PostalMime, { type Email } from "postal-mime";
import sharp, { type Metadata } from "sharp";

/**
 * Turns one raw email into the body the API takes for an issue of a newsletter
 * (`POST /api/v1/newsletters/:slug/issues`, src/app/api-newsletters.ts), or says
 * why the message is not an issue. The MIME message is read by postal-mime and
 * the HTML by htmlparser2; the pictures are shrunk with sharp. Nothing here
 * talks to Gmail or to Beeline.
 */

/** The API's limits (src/app/api-newsletters.ts), with a margin on the request, which is measured as the JSON text. */
export const LIMITS = { requestBytes: 12 * 1024 * 1024, images: 40, imageBytes: 1024 * 1024, totalImageBytes: 8 * 1024 * 1024 };
const REQUEST_MARGIN = 64 * 1024;

export type ParsedMessage = Email;

export async function parseMessage(raw: Uint8Array): Promise<ParsedMessage> {
  return PostalMime.parse(raw, { attachmentEncoding: "arraybuffer" });
}

const header = (m: ParsedMessage, name: string): string | undefined => m.headers.find((h) => h.key === name)?.value;

/** The list's identifier as written between angle brackets in a List-Id header, in lower case. */
export function listIdOf(value: string | undefined): string | null {
  if (value === undefined) return null;
  const inside = /<([^<>]+)>/.exec(value)?.[1] ?? value;
  const id = inside.trim().toLowerCase();
  return id === "" ? null : id;
}

const fold = (s: string): string => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

export const isCommuniqueSubject = (subject: string | undefined): boolean => fold(subject ?? "").includes("weekly communiqu");

/**
 * The verdict of the receiving server's Authentication-Results header (the
 * topmost one, which is the mailbox provider's own; lower ones were written by
 * servers the message passed through and can be forged) for the From domain:
 * "pass" when DMARC passed or DKIM passed for a domain in the same organisation
 * as the From domain, "fail" when the header says neither did, and "absent"
 * when there is no header or it says nothing about either.
 */
export function authenticationVerdict(m: ParsedMessage): "pass" | "fail" | "absent" {
  const value = header(m, "authentication-results");
  if (value === undefined) return "absent";
  const fromDomain = (m.from?.address ?? "").split("@").pop()?.toLowerCase() ?? "";
  const results = parseAuthenticationResults(value).filter((r) => r.method === "dmarc" || r.method === "dkim");
  if (results.length === 0) return "absent";
  for (const r of results) {
    if (r.result !== "pass") continue;
    if (r.method === "dmarc") {
      // a DMARC result speaks of header.from; where it names another domain it is not about this message's From
      const about = r.props.get("header.from");
      if (about === undefined || about.split("@").pop() === fromDomain) return "pass";
      continue;
    }
    const signer = (r.props.get("header.d") ?? r.props.get("header.i"))?.replace(/^@/, "").split("@").pop();
    if (signer !== undefined && fromDomain !== "" && (signer === fromDomain || signer.endsWith(`.${fromDomain}`) || fromDomain.endsWith(`.${signer}`))) return "pass";
  }
  return "fail";
}

/** `text` with the comments (RFC 5322, in parentheses, nesting) taken out; a quoted string keeps its parentheses. */
export function stripComments(text: string): string {
  let out = "";
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\\" && (quoted || depth > 0)) {
      if (depth === 0) out += c + (text[i + 1] ?? "");
      i += 1;
    } else if (depth === 0 && c === '"') {
      quoted = !quoted;
      out += c;
    } else if (!quoted && c === "(") {
      if (depth === 0) out += " ";
      depth += 1;
    } else if (!quoted && c === ")" && depth > 0) depth -= 1;
    else if (depth === 0) out += c;
  }
  return out;
}

export type AuthResult = { method: string; result: string; props: Map<string, string> };

/**
 * The results in an Authentication-Results header (RFC 8601): the comments are
 * taken out first, then the text is split at semicolons outside quotes. The
 * first part is the server's identifier and is skipped; each of the others is
 * `method=result` followed by `ptype.property=value` pairs, whose values may be
 * quoted. Methods, results and property names are lower-cased, and a property's
 * value is lower-cased too (the properties kept are domains). A part with no
 * `method=result` (the word "none") yields nothing.
 */
export function parseAuthenticationResults(value: string): AuthResult[] {
  const clean = stripComments(value);
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i]!;
    if (c === "\\" && quoted) {
      current += c + (clean[i + 1] ?? "");
      i += 1;
    } else if (c === '"') {
      quoted = !quoted;
      current += c;
    } else if (c === ";" && !quoted) {
      parts.push(current);
      current = "";
    } else current += c;
  }
  parts.push(current);
  const out: AuthResult[] = [];
  for (const part of parts.slice(1)) {
    // folding whitespace is allowed around the dot of a property name: `header . d=` reads as `header.d=`
    const compact = part.replace(/([A-Za-z0-9_-]+)\s*\.\s*([A-Za-z0-9_-]+)(?=\s*=)/g, "$1.$2");
    const pairs = [...compact.matchAll(/([^\s="]+)\s*=\s*("(?:[^"\\]|\\.)*"|[^\s]*)/g)];
    const first = pairs[0];
    if (first === undefined || first[1]!.includes(".") || !/^\s*[^\s="]+\s*=/.test(compact)) continue;
    const props = new Map<string, string>();
    for (const pair of pairs.slice(1)) {
      let v = pair[2]!;
      if (v.startsWith('"')) v = v.slice(1, -1).replace(/\\(.)/g, "$1");
      if (pair[1]!.includes(".")) props.set(pair[1]!.toLowerCase(), v.toLowerCase());
    }
    out.push({ method: first[1]!.toLowerCase().split("/")[0]!, result: unquote(first[2]!).toLowerCase(), props });
  }
  return out;
}

const unquote = (v: string): string => (v.startsWith('"') ? v.slice(1, -1) : v);

/**
 * When the mailbox took a message that has no `internalDate`, from the headers:
 * the date after the last `;` in the topmost Received header, or, failing that,
 * the Date header (`fallback` is then true). Null when neither parses.
 */
export function receivedTime(m: ParsedMessage): { time: Date; fallback: boolean } | null {
  const received = header(m, "received");
  const stamp = received?.slice(received.lastIndexOf(";") + 1).trim();
  if (received !== undefined && received.includes(";") && stamp) {
    const t = new Date(stamp);
    if (!Number.isNaN(t.getTime())) return { time: t, fallback: false };
  }
  const t = new Date((header(m, "date") ?? "").trim());
  return Number.isNaN(t.getTime()) || (header(m, "date") ?? "").trim() === "" ? null : { time: t, fallback: true };
}

export type Recognition = { issue: true } | { issue: false; reason: string };

/** Whether a message is an issue of the newsletter whose list is `listId` (as listIdOf gives it). The hour's wait is the caller's. */
export function recognise(m: ParsedMessage, listId: string): Recognition {
  const own = listIdOf(header(m, "list-id"));
  if (own !== listId) return { issue: false, reason: "not from the list" };
  if (m.inReplyTo !== undefined && m.inReplyTo.trim() !== "") return { issue: false, reason: "a reply" };
  if (!isCommuniqueSubject(m.subject)) return { issue: false, reason: "other subject" };
  if (authenticationVerdict(m) === "fail") return { issue: false, reason: "failed authentication (DMARC or DKIM did not pass for the From domain)" };
  if (m.from?.address === undefined || m.from.address === "") return { issue: false, reason: "no sender address" };
  if (m.messageId === undefined || m.messageId.trim() === "") return { issue: false, reason: "no Message-ID" };
  if ((m.html ?? "").trim() === "" && (m.text ?? "").trim() === "") return { issue: false, reason: "no body" };
  return { issue: true };
}

/** The Content-IDs, without `cid:`, that a piece of HTML refers to in any attribute. */
export function referredCids(html: string): Set<string> {
  const found = new Set<string>();
  const parser = new Parser({
    onopentag(_name, attributes) {
      for (const value of Object.values(attributes)) {
        const m = /^\s*cid:(.+?)\s*$/i.exec(value);
        if (m === null) continue;
        let id = m[1]!;
        try {
          id = decodeURIComponent(id);
        } catch {
          // keep it as written
        }
        found.add(id);
      }
    },
  });
  parser.write(html);
  parser.end();
  return found;
}

export type Picture = { cid: string; bytes: Buffer };

/** The pictures of a message that its HTML refers to by cid:, one for each Content-ID, bytes as received. */
export function referredPictures(m: ParsedMessage): Picture[] {
  const wanted = referredCids(m.html ?? "");
  const out = new Map<string, Picture>();
  for (const a of m.attachments) {
    const cid = a.contentId?.replace(/^<|>$/g, "").trim();
    if (cid === undefined || !wanted.has(cid) || out.has(cid)) continue;
    if (typeof a.content === "string") continue;
    out.set(cid, { cid, bytes: Buffer.from(a.content as ArrayBuffer) });
  }
  return [...out.values()];
}

export const MAX_WIDTH = 1200;

/** The steps taken when an issue does not fit: the widest picture allowed and the JPEG quality. Step 0 is the normal shrinking. */
export const STEPS: ReadonlyArray<{ width: number; quality: number }> = [
  { width: MAX_WIDTH, quality: 82 },
  { width: 1000, quality: 72 },
  { width: 800, quality: 62 },
  { width: 600, quality: 50 },
  { width: 400, quality: 40 },
];
/** From step 1 on, a picture smaller than this is left as step 0 made it. */
const SMALL = 48 * 1024;

const TYPES: Record<string, string> = { jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp" };

export type Shrunk = { cid: string; content_type: string; bytes: Buffer };

/**
 * One picture at one step. Step 0 makes it at most 1200 px wide and keeps the
 * format, except that a PNG without transparency is also tried as a JPEG and
 * the JPEG is used only when it is smaller. From step 1 on every picture
 * above 48 KB is narrower still and, if it has no transparency, a JPEG of
 * lower quality. An unreadable picture is sent as it came, if it fits.
 */
export async function shrinkPicture(p: Picture, step: number): Promise<Shrunk> {
  const unreadable: Shrunk = { cid: p.cid, content_type: "application/octet-stream", bytes: p.bytes };
  try {
    return await shrinkReadable(p, step, unreadable);
  } catch {
    // sharp read the header and could not decode the pixels
    return unreadable;
  }
}

async function shrinkReadable(p: Picture, step: number, unreadable: Shrunk): Promise<Shrunk> {
  const { width, quality } = STEPS[step]!;
  const meta = await sharp(p.bytes, { animated: true }).metadata();
  const format = meta.format ?? "";
  const type = TYPES[format];
  if (type === undefined) return unreadable;
  if (step > 0 && p.bytes.length < SMALL) return shrinkReadable(p, 0, unreadable);
  // The width as displayed: an orientation of 5 to 8 turns the picture on its side, so its stored height is what shows across.
  const displayed = (meta.orientation ?? 1) >= 5 ? (meta.pageHeight ?? meta.height ?? 0) : (meta.width ?? 0);
  const resize = displayed > width;
  const alpha = meta.hasAlpha === true;
  const make = () => sharp(p.bytes, { animated: true }).rotate().resize({ width, withoutEnlargement: true });
  const asJpeg = async () => make().flatten({ background: "#ffffff" }).jpeg({ quality, mozjpeg: true }).toBuffer();

  if (format === "jpeg") {
    if (!resize && step === 0) {
      // passed through as it came, but only once its pixels are known to decode
      await sharp(p.bytes).raw().toBuffer();
      return { cid: p.cid, content_type: type, bytes: p.bytes };
    }
    const out = await asJpeg();
    // a picture that had to be narrowed is sent narrowed, even if its bytes did not shrink
    return resize || out.length < p.bytes.length ? { cid: p.cid, content_type: "image/jpeg", bytes: out } : { cid: p.cid, content_type: type, bytes: p.bytes };
  }
  if (step > 0 && !alpha && (meta.pages ?? 1) === 1) {
    return { cid: p.cid, content_type: "image/jpeg", bytes: await asJpeg() };
  }
  let same: Buffer;
  if (format === "png") same = await make().png({ compressionLevel: 9, palette: step > 0 }).toBuffer();
  else if (format === "webp") same = await make().webp({ quality }).toBuffer();
  else same = await make().gif().toBuffer();
  let best: Shrunk = { cid: p.cid, content_type: type, bytes: same };
  if (!resize && same.length >= p.bytes.length) best = { cid: p.cid, content_type: type, bytes: p.bytes };
  if (format === "png" && !alpha) {
    const jpeg = await asJpeg();
    if (jpeg.length < best.bytes.length) best = { cid: p.cid, content_type: "image/jpeg", bytes: jpeg };
  }
  return best;
}

export type Body = {
  message_id: string;
  sent_at: string;
  subject: string;
  sender: string;
  html: string;
  text: string;
  images: Array<{ cid: string; content_type: string; base64: string }>;
  reference: string;
};

export type Built = { ok: true; body: Body; step: number; pictures: number } | { ok: false; why: string };

const sizeOf = (body: Body): number => Buffer.byteLength(JSON.stringify(body));

/**
 * The request body for a message already recognised as an issue, or the reason
 * it cannot be made. Pictures are shrunk at step 0, and then at each harder
 * step until every picture is within 1 MB, the pictures together within 8 MB
 * and the request within 12 MB. No picture is dropped: when the last step does
 * not fit, nothing is sent.
 */
export async function buildBody(m: ParsedMessage, sentAt: Date): Promise<Built> {
  const pictures = referredPictures(m);
  if (pictures.length > LIMITS.images) return { ok: false, why: `${pictures.length} pictures, and the endpoint takes at most ${LIMITS.images}` };
  const body: Body = {
    message_id: m.messageId!,
    sent_at: sentAt.toISOString(),
    subject: m.subject ?? "",
    sender: m.from!.address!,
    html: m.html ?? "",
    text: m.text ?? "",
    images: [],
    reference: m.messageId!,
  };
  let last = "";
  for (let step = 0; step < STEPS.length; step++) {
    const shrunk = await Promise.all(pictures.map((p) => shrinkPicture(p, step)));
    const unreadable = shrunk.find((x) => x.content_type === "application/octet-stream");
    if (unreadable !== undefined) return { ok: false, why: `picture ${JSON.stringify(unreadable.cid)} cannot be read as a PNG, JPEG, GIF or WebP, so the issue is not sent` };
    body.images = shrunk.map((s) => ({ cid: s.cid, content_type: s.content_type, base64: s.bytes.toString("base64") }));
    const biggest = Math.max(0, ...shrunk.map((s) => s.bytes.length));
    const total = shrunk.reduce((n, s) => n + s.bytes.length, 0);
    const request = sizeOf(body);
    if (biggest <= LIMITS.imageBytes && total <= LIMITS.totalImageBytes && request <= LIMITS.requestBytes - REQUEST_MARGIN) {
      return { ok: true, body, step, pictures: pictures.length };
    }
    last = `largest picture ${Math.ceil(biggest / 1024)} KB, pictures ${Math.ceil(total / 1024)} KB, request ${Math.ceil(request / 1024)} KB`;
  }
  return { ok: false, why: `the pictures do not fit the endpoint's limits even at the smallest size (${last})` };
}
