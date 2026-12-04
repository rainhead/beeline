import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Kysely } from "kysely";
import type { Database } from "../model.js";
import { retryOnWriteConflict } from "../write-conflict.js";
import { apiError, type ApiEnv } from "./api.js";
import { BadBody, check, parseObject, referenceOf, smallBody } from "./api-corrections.js";
import { imageFileExists, sha256Hex, sniffImageType, writeImageIfMissing, type ImageType } from "./newsletter-files.js";
import {
  issueHref,
  findIssueByMessageId,
  imagesOf,
  isAcceptedSender,
  loadNewsletterBySlug,
  senderAddress,
  sendersOf,
  setSenders,
  storeIssue,
  withdrawIssue,
  type IssueSummary,
  type Newsletter,
} from "./newsletters.js";

/**
 * The newsletter endpoints of the API (beeline-2zej.7): a program on a
 * workstation reads the mailbox the program's list is sent to and posts each
 * issue here. Staff keys only. What an issue is, and how it is shown, is in
 * docs/architecture/newsletters.md.
 *
 * No answer carries an issue's HTML or text: `describeIssue` names the fields
 * an answer has, and neither is one of them.
 */

/** The whole request, images included: a base64 image is a third larger than its bytes, so 8 MB of pictures take about 10.7 MB and the text of the issue the rest. */
export const MAX_ISSUE_BODY_BYTES = 12 * 1024 * 1024;
/** The most bytes all of an issue's images may have once decoded. To be checked against the largest back issue once the mailbox reader exists. */
export const MAX_IMAGES_TOTAL_BYTES = 8 * 1024 * 1024;
/** Most images an issue may carry. */
export const MAX_ISSUE_IMAGES = 40;
/** The most bytes one image may have once decoded. The sender shrinks images to page width, so a real one is far smaller. */
export const MAX_IMAGE_BYTES = 1024 * 1024;
/** The most characters of either body of an issue. */
const MAX_TEXT_CHARS = 3 * 1024 * 1024;
const MAX_SENDERS = 50;
const MAX_CID_CHARS = 200;

const issueBody = bodyLimit({
  maxSize: MAX_ISSUE_BODY_BYTES,
  onError: (c) => {
    c.set("outcome", "too_large");
    return apiError(c, 413, "too large", `The request body may be at most ${MAX_ISSUE_BODY_BYTES / 1024 / 1024} MB.`);
  },
});

export interface NewsletterDeps {
  /** The folder the image files go in; read when the first one is needed, so a test that sends none needs no path. */
  filesDir: () => string;
}

/** What an answer says of an issue. There is no field for its body. */
const describeIssue = (n: Newsletter, issue: IssueSummary, images: number) => ({
  id: issue.id,
  newsletter: n.slug,
  message_id: issue.messageId,
  sent_at: issue.sentAt.toISOString(),
  issue_date: issue.date,
  subject: issue.subject,
  withdrawn: issue.withdrawn,
  images,
  page: issueHref(n, issue),
});

interface ParsedImage {
  cid: string;
  bytes: Buffer;
  sha256: string;
  contentType: ImageType;
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** The images of a request, decoded and checked: each one's type is found from its first bytes, and what the sender says it is counts for nothing. */
function parseImages(value: unknown): ParsedImage[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new BadBody('"images" must be a list.');
  if (value.length > MAX_ISSUE_IMAGES) throw new BadBody(`"images" may have at most ${MAX_ISSUE_IMAGES} entries.`);
  const seen = new Set<string>();
  let total = 0;
  return value.map((entry, i) => {
    const label = `Image ${i + 1}`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new BadBody(`${label} must be an object.`);
    const image = entry as Record<string, unknown>;
    for (const key of Object.keys(image)) {
      if (!["cid", "content_type", "base64"].includes(key)) throw new BadBody(`${label} has no field ${JSON.stringify(key)}. Its fields are cid, content_type and base64.`);
    }
    const { cid, content_type: declared, base64 } = image;
    if (typeof cid !== "string" || cid === "" || cid.length > MAX_CID_CHARS || /[\u0000- \u007f]/.test(cid)) {
      throw new BadBody(`${label}: "cid" must be a Content-ID of 1 to ${MAX_CID_CHARS} characters with no spaces or control characters.`);
    }
    if (typeof declared !== "string") throw new BadBody(`${label}: "content_type" must be a string.`);
    if (typeof base64 !== "string" || !BASE64.test(base64) || base64.length % 4 !== 0) throw new BadBody(`${label}: "base64" must be the image's bytes in base64.`);
    if (seen.has(cid)) throw new BadBody(`${label}: the cid ${JSON.stringify(cid)} is sent twice.`);
    seen.add(cid);
    // A quarter of the text is padding or a third more than the bytes: refuse before decoding what could be large.
    if ((base64.length / 4) * 3 > MAX_IMAGE_BYTES + 3) throw new ImageProblem(413, "too large", `${label} may be at most ${MAX_IMAGE_BYTES / 1024} KB.`);
    const bytes = Buffer.from(base64, "base64");
    if (bytes.length === 0) throw new BadBody(`${label} has no bytes.`);
    if (bytes.length > MAX_IMAGE_BYTES) throw new ImageProblem(413, "too large", `${label} may be at most ${MAX_IMAGE_BYTES / 1024} KB.`);
    total += bytes.length;
    if (total > MAX_IMAGES_TOTAL_BYTES) throw new ImageProblem(413, "too large", `The images may have at most ${MAX_IMAGES_TOTAL_BYTES / 1024 / 1024} MB between them.`);
    const contentType = sniffImageType(bytes);
    if (contentType === null) throw new ImageProblem(422, "invalid", `${label} is not a PNG, JPEG, GIF or WebP image, which are the only kinds kept. An SVG never is.`);
    return { cid, bytes, sha256: sha256Hex(bytes), contentType };
  });
}

/** A refusal with a status of its own, for a request that is well formed but not acceptable. */
class ImageProblem extends Error {
  constructor(
    readonly status: 413 | 422,
    readonly error: string,
    message: string,
  ) {
    super(message);
  }
}

/** An instant: ISO 8601 with a zone, so that it names one moment and the Pacific day is not a guess. */
function parseSentAt(text: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(text)) {
    throw new BadBody('"sent_at" must be an ISO 8601 time with its zone, such as 2026-12-01T16:30:00Z.');
  }
  // JavaScript rolls 2026-02-30 over into March without a word, so the day is checked against its month here.
  const [, y, mo, d] = /^(\d{4})-(\d{2})-(\d{2})/.exec(text)!;
  const calendar = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  if (calendar.getUTCMonth() !== Number(mo) - 1 || calendar.getUTCDate() !== Number(d)) {
    throw new BadBody('"sent_at" must be a real day: there is no such date.');
  }
  const when = new Date(text);
  if (Number.isNaN(when.getTime()) || when.getUTCFullYear() < 2000 || when.getTime() > Date.now() + 24 * 3600 * 1000) {
    throw new BadBody('"sent_at" must be a real time between the year 2000 and now.');
  }
  return when;
}

export function registerNewsletterRoutes(api: Hono<ApiEnv>, db: Kysely<Database>, deps: NewsletterDeps | undefined): void {
  const unavailable = (c: Context<ApiEnv>) => {
    c.set("outcome", "unavailable");
    return apiError(c, 503, "unavailable", "This Beeline keeps no newsletters.");
  };
  const unknownNewsletter = (c: Context<ApiEnv>) => {
    c.set("outcome", "not_found");
    return apiError(c, 404, "not found", "No such newsletter.");
  };

  // Send an issue. A message already kept changes nothing and answers with the
  // issue kept, after writing any image file that has gone missing (the folder
  // is not in the nightly backup, so sending the issues again is how it is
  // restored).
  api.post("/newsletters/:slug/issues", issueBody, async (c) => {
    if (deps === undefined) return unavailable(c);
    const newsletter = await loadNewsletterBySlug(db, c.req.param("slug"));
    if (newsletter === null) return unknownNewsletter(c);

    let parsed: { messageId: string; sentAt: Date; subject: string; sender: string; html: string; text: string; images: ParsedImage[] };
    try {
      const body = parseObject(await c.req.text());
      const { html, text, images, ...short } = body;
      const fields = check(short, { message_id: "string", sent_at: "string", subject: "string", sender: "string", reference: "string" }, ["message_id", "sent_at", "subject", "sender"]);
      c.set("reference", referenceOf(fields));
      for (const [name, value] of [["html", html], ["text", text]] as const) {
        if (value !== undefined && typeof value !== "string") throw new BadBody(`${JSON.stringify(name)} must be a string.`);
        if (typeof value === "string" && value.length > MAX_TEXT_CHARS) throw new BadBody(`${JSON.stringify(name)} may be at most ${MAX_TEXT_CHARS} characters.`);
      }
      if (((html as string | undefined) ?? "").trim() === "" && ((text as string | undefined) ?? "").trim() === "") {
        throw new BadBody('An issue needs "html" or "text" with something in it.');
      }
      const messageId = (fields.message_id as string).trim();
      const subject = (fields.subject as string).trim();
      if (messageId === "" || subject === "") throw new BadBody('"message_id" and "subject" must not be empty.');
      parsed = {
        messageId,
        sentAt: parseSentAt(fields.sent_at as string),
        subject,
        sender: fields.sender as string,
        html: (html as string | undefined) ?? "",
        text: (text as string | undefined) ?? "",
        images: parseImages(images),
      };
    } catch (err) {
      if (err instanceof ImageProblem) {
        c.set("outcome", err.status === 413 ? "too_large" : "invalid");
        return apiError(c, err.status, err.error, err.message);
      }
      if (!(err instanceof BadBody)) throw err;
      c.set("outcome", "invalid_request");
      return apiError(c, 400, "invalid_request", err.message);
    }

    // Judged by the sender the program found in the message, which it takes
    // from the headers it trusts; this list says whose messages count.
    // A message already kept is not judged again: sending it once more has to work after its sender has left the
    // list (the point of sending every issue again is to restore files). It changes no row and can write only the
    // files the kept issue names.
    const alreadyKept = (await findIssueByMessageId(db, newsletter.slug, parsed.messageId)) !== null;
    const address = senderAddress(parsed.sender);
    if (!alreadyKept && (address === null || !(await isAcceptedSender(db, newsletter.slug, address)))) {
      c.set("outcome", "sender_refused");
      return apiError(c, 403, "sender_refused", "This message is not from a sender this newsletter accepts. Nothing was stored.");
    }

    const { value } = await retryOnWriteConflict(() =>
      storeIssue(db, {
        newsletter: newsletter.slug,
        messageId: parsed.messageId,
        sentAt: parsed.sentAt,
        subject: parsed.subject,
        html: parsed.html,
        text: parsed.text,
        images: parsed.images.map((i) => ({ cid: i.cid, sha256: i.sha256, contentType: i.contentType })),
      }),
    );

    // The files this issue's rows name, and no others: a repeat cannot write a file the issue never had.
    const kept = await imagesOf(db, value.issue.id);
    const named = new Set(kept.map((i) => i.sha256));
    let written = 0;
    for (const image of parsed.images) {
      if (!named.has(image.sha256)) continue;
      if (await writeImageIfMissing(deps.filesDir(), image.bytes)) written += 1;
    }
    // What the issue names that is still not on disk, whatever this request carried: the caller sees what to send again.
    const missing: string[] = [];
    for (const sha256 of named) {
      if (!(await imageFileExists(deps.filesDir(), sha256))) missing.push(sha256);
    }
    missing.sort();
    c.set("outcome", value.created ? "saved" : written > 0 ? "files_restored" : "unchanged");
    return c.json(
      { created: value.created, files_written: written, files_missing: missing, issue: describeIssue(newsletter, value.issue, kept.length) },
      value.created ? 201 : 200,
    );
  });

  // Take an issue off the site.
  api.post("/newsletters/:slug/issues/:id/withdrawal", smallBody, async (c) => {
    const newsletter = await loadNewsletterBySlug(db, c.req.param("slug"));
    if (newsletter === null) return unknownNewsletter(c);
    const id = c.req.param("id");
    if (!/^[1-9]\d{0,9}$/.test(id) || Number(id) > 2_147_483_647) {
      c.set("outcome", "not_found");
      return apiError(c, 404, "not found", "No such issue.");
    }
    try {
      const text = await c.req.text();
      if (text.trim() !== "") c.set("reference", referenceOf(check(parseObject(text), { reference: "string" })));
    } catch (err) {
      if (!(err instanceof BadBody)) throw err;
      c.set("outcome", "invalid_request");
      return apiError(c, 400, "invalid_request", err.message);
    }
    const { value: result } = await retryOnWriteConflict(() => withdrawIssue(db, newsletter.slug, Number(id), c.get("key").personId));
    if (result === null) {
      c.set("outcome", "not_found");
      return apiError(c, 404, "not found", "No such issue.");
    }
    c.set("outcome", result.outcome);
    return c.json({ issue_id: Number(id), outcome: result.outcome });
  });

  // Who counts as a sender. Personal addresses, so the repository holds none
  // and staff set them here.
  api.get("/newsletters/:slug/senders", async (c) => {
    const newsletter = await loadNewsletterBySlug(db, c.req.param("slug"));
    if (newsletter === null) return unknownNewsletter(c);
    return c.json({ newsletter: newsletter.slug, senders: await sendersOf(db, newsletter.slug) });
  });

  api.put("/newsletters/:slug/senders", smallBody, async (c) => {
    const newsletter = await loadNewsletterBySlug(db, c.req.param("slug"));
    if (newsletter === null) return unknownNewsletter(c);
    let addresses: string[];
    try {
      const body = check(parseObject(await c.req.text()), { addresses: "string_list", reference: "string" }, ["addresses"], MAX_SENDERS);
      c.set("reference", referenceOf(body));
      const given = body.addresses as string[];
      if (given.length > MAX_SENDERS) throw new BadBody(`"addresses" may have at most ${MAX_SENDERS} entries.`);
      addresses = given.map((text) => {
        const address = senderAddress(text);
        if (address === null) throw new BadBody("Each of the addresses must be an email address.");
        return address;
      });
    } catch (err) {
      if (!(err instanceof BadBody)) throw err;
      c.set("outcome", "invalid_request");
      return apiError(c, 400, "invalid_request", err.message);
    }
    const { value } = await retryOnWriteConflict(() => setSenders(db, newsletter.slug, addresses));
    c.set("outcome", value.added.length + value.removed.length === 0 ? "unchanged" : "saved");
    return c.json({ newsletter: newsletter.slug, senders: value.senders, added: value.added, removed: value.removed });
  });
}
