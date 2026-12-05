import { sql, type Kysely } from "kysely";
import type { Database } from "../model.js";
import { oregonToday } from "../oregon-today.js";

/**
 * The newsletters a program emails, and the issues kept so the site can show
 * them (beeline-2zej.7, docs/architecture/newsletters.md). This file reads
 * them and is the only writer, with src/app/api-newsletters.ts calling it.
 *
 * An issue is never updated. A corrected resend is another issue, and
 * withdrawing one is a row of its own. The HTML an issue arrived with
 * (`source_html`) is read only by the page that draws it, through
 * src/app/newsletter-clean.ts, and is never part of what this file returns
 * for an API answer: `IssueSummary` has no field for it.
 */

export interface Newsletter {
  slug: string;
  name: string;
  /** The code of the program it belongs to: MM. */
  programCode: string;
  /** The name of that program, for a page's breadcrumbs. */
  programName: string;
  /** Who may read it, as `mayReadNewsletter` understands it. */
  readers: string;
}

/** An issue without its text: what a list, the front page and the API say of one. */
export interface IssueSummary {
  id: number;
  newsletter: string;
  messageId: string;
  sentAt: Date;
  /** The Pacific calendar day, `YYYY-MM-DD`. */
  date: string;
  subject: string;
  withdrawn: boolean;
}

/** An issue with the body the page draws. Only the pages read this. */
export interface Issue extends IssueSummary {
  sourceHtml: string;
  sourceText: string;
}

export interface IssueImage {
  cid: string;
  sha256: string;
  contentType: string;
}

// --- Where things are --------------------------------------------------------

/** A newsletter's page: its latest issue. */
export const newsletterHref = (n: Pick<Newsletter, "programCode" | "slug">) => `/programs/${encodeURIComponent(n.programCode)}/${n.slug}`;
export const archiveHref = (n: Pick<Newsletter, "programCode" | "slug">) => `${newsletterHref(n)}/archive`;
/** The issue sent last on a day. An earlier issue of the same day has `issueHref` as well. */
export const dayHref = (n: Pick<Newsletter, "programCode" | "slug">, date: string) => `${archiveHref(n)}/${date}`;
/** One issue exactly, whatever else was sent that day. */
export const issueHref = (n: Pick<Newsletter, "programCode" | "slug">, issue: Pick<IssueSummary, "date" | "id">) =>
  `${dayHref(n, issue.date)}/${issue.id}`;
export const imageHref = (n: Pick<Newsletter, "programCode" | "slug">, issue: Pick<IssueSummary, "date" | "id">, sha256: string) =>
  `${issueHref(n, issue)}/images/${sha256}`;
export const withdrawHref = (n: Pick<Newsletter, "programCode" | "slug">, issue: Pick<IssueSummary, "id">) =>
  `${newsletterHref(n)}/withdraw/${issue.id}`;

// --- Who may read ------------------------------------------------------------

/**
 * Whether this person may read this newsletter. The one place that decides:
 * the latest issue, the archive, a day, an image and the front page's line all
 * ask it, so a later newsletter limited to one program's members changes this
 * and nothing else. Today the only rule is `signed_in`, and a person who is
 * signed in is the only one the app lets reach a page at all; a `readers`
 * value this function does not know lets nobody in.
 *
 * An issue may carry Zoom links with passcodes and staff phone numbers, which
 * is why it is never public.
 */
export async function mayReadNewsletter(_db: Kysely<Database>, newsletter: Pick<Newsletter, "readers">, personId: number | null): Promise<boolean> {
  if (personId === null) return false;
  switch (newsletter.readers) {
    case "signed_in":
      return true;
    default:
      return false;
  }
}

// --- Reading -----------------------------------------------------------------

/** The newsletter at an address, by the code of its program and its slug. */
export async function loadNewsletter(db: Kysely<Database>, programCode: string, slug: string): Promise<Newsletter | null> {
  const row = await db
    .selectFrom("newsletter")
    .innerJoin("program", "program.entity_id", "newsletter.program_id")
    .select(["newsletter.slug", "newsletter.name", "newsletter.readers", "program.code as program_code", "program.name as program_name"])
    .where("program.code", "=", programCode)
    .where("newsletter.slug", "=", slug)
    .executeTakeFirst();
  return row === undefined ? null : { slug: row.slug, name: row.name, readers: row.readers, programCode: row.program_code, programName: row.program_name };
}

/** The newsletter the API names by its slug alone. */
export async function loadNewsletterBySlug(db: Kysely<Database>, slug: string): Promise<Newsletter | null> {
  const row = await db
    .selectFrom("newsletter")
    .innerJoin("program", "program.entity_id", "newsletter.program_id")
    .select(["newsletter.slug", "newsletter.name", "newsletter.readers", "program.code as program_code", "program.name as program_name"])
    .where("newsletter.slug", "=", slug)
    .executeTakeFirst();
  return row === undefined ? null : { slug: row.slug, name: row.name, readers: row.readers, programCode: row.program_code, programName: row.program_name };
}

/** Every newsletter of a program, for the program's page to link to. */
export async function newslettersOf(db: Kysely<Database>, programCode: string): Promise<Newsletter[]> {
  const rows = await db
    .selectFrom("newsletter")
    .innerJoin("program", "program.entity_id", "newsletter.program_id")
    .select(["newsletter.slug", "newsletter.name", "newsletter.readers", "program.code as program_code", "program.name as program_name"])
    .where("program.code", "=", programCode)
    .orderBy("newsletter.slug")
    .execute();
  return rows.map((r) => ({ slug: r.slug, name: r.name, readers: r.readers, programCode: r.program_code, programName: r.program_name }));
}

/**
 * What the front page says of each newsletter this person may read: its
 * latest issue that is not withdrawn. A newsletter with none is left out.
 */
export async function frontPageIssues(db: Kysely<Database>, personId: number | null): Promise<{ newsletter: Newsletter; issue: IssueSummary }[]> {
  const rows = await db
    .selectFrom("newsletter")
    .innerJoin("program", "program.entity_id", "newsletter.program_id")
    .select(["newsletter.slug", "newsletter.name", "newsletter.readers", "program.code as program_code", "program.name as program_name"])
    .orderBy("newsletter.slug")
    .execute();
  const out: { newsletter: Newsletter; issue: IssueSummary }[] = [];
  for (const r of rows) {
    const newsletter: Newsletter = { slug: r.slug, name: r.name, readers: r.readers, programCode: r.program_code, programName: r.program_name };
    if (!(await mayReadNewsletter(db, newsletter, personId))) continue;
    const issue = await latestIssue(db, newsletter.slug);
    if (issue !== null) out.push({ newsletter, issue });
  }
  return out;
}

const summaryColumns = [
  "i.entity_id",
  "i.newsletter",
  "i.message_id",
  "i.sent_at",
  "i.subject",
  sql<string>`CAST(i.issue_date AS TEXT)`.as("issue_date"),
  sql<boolean>`EXISTS (SELECT 1 FROM newsletter_issue_withdrawal w WHERE w.issue_id = i.entity_id)`.as("withdrawn"),
] as const;

type SummaryRow = { entity_id: number; newsletter: string; message_id: string; sent_at: Date | string; subject: string; issue_date: string; withdrawn: boolean };

const summaryOf = (r: SummaryRow): IssueSummary => ({
  id: Number(r.entity_id),
  newsletter: r.newsletter,
  messageId: r.message_id,
  sentAt: new Date(r.sent_at),
  date: r.issue_date,
  subject: r.subject,
  withdrawn: r.withdrawn,
});

/** Issues that are not withdrawn, newest first: by when they were sent, and by id where two were sent at one instant. */
const shown = (db: Kysely<Database>, slug: string) =>
  db
    .selectFrom("newsletter_issue as i")
    .select(summaryColumns)
    .where("i.newsletter", "=", slug)
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM newsletter_issue_withdrawal w WHERE w.issue_id = i.entity_id)`)
    .orderBy("i.sent_at", "desc")
    .orderBy("i.entity_id", "desc");

/** The newest issue that is not withdrawn: what the newsletter's page and the front page show. */
export async function latestIssue(db: Kysely<Database>, slug: string): Promise<IssueSummary | null> {
  const row = await shown(db, slug).limit(1).executeTakeFirst();
  return row === undefined ? null : summaryOf(row);
}

/** Every issue that is not withdrawn, newest first. */
export async function archiveOf(db: Kysely<Database>, slug: string): Promise<IssueSummary[]> {
  return (await shown(db, slug).execute()).map(summaryOf);
}

/**
 * What the archive links each issue to: the day's address for the issue sent
 * last that day, and the issue's own for any earlier one, since the day's
 * address shows the later.
 */
export function archiveLinks(n: Pick<Newsletter, "programCode" | "slug">, issues: readonly IssueSummary[]): Map<number, string> {
  const seen = new Set<string>();
  const links = new Map<number, string>();
  for (const issue of issues) {
    links.set(issue.id, seen.has(issue.date) ? issueHref(n, issue) : dayHref(n, issue.date));
    seen.add(issue.date);
  }
  return links;
}

/** The issues of one Pacific day that are not withdrawn, the one sent last first. */
export async function issuesOnDay(db: Kysely<Database>, slug: string, date: string): Promise<IssueSummary[]> {
  return (await shown(db, slug).where(sql<boolean>`i.issue_date = CAST(${date} AS DATE)`).execute()).map(summaryOf);
}

/** One issue with its body, if it is this newsletter's and is not withdrawn. */
export async function loadIssue(db: Kysely<Database>, slug: string, id: number): Promise<Issue | null> {
  const row = await db
    .selectFrom("newsletter_issue as i")
    .select([...summaryColumns, "i.source_html", "i.source_text"])
    .where("i.newsletter", "=", slug)
    .where("i.entity_id", "=", id)
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM newsletter_issue_withdrawal w WHERE w.issue_id = i.entity_id)`)
    .executeTakeFirst();
  return row === undefined ? null : { ...summaryOf(row), sourceHtml: row.source_html, sourceText: row.source_text };
}

export async function imagesOf(db: Kysely<Database>, issueId: number): Promise<IssueImage[]> {
  const rows = await db
    .selectFrom("newsletter_issue_image")
    .select(["cid", "sha256", "content_type"])
    .where("issue_id", "=", issueId)
    .orderBy("cid")
    .execute();
  return rows.map((r) => ({ cid: r.cid, sha256: r.sha256, contentType: r.content_type }));
}

/** An issue as it is, withdrawn or not, without its body: for the API's answers about one. */
export async function findIssueByMessageId(db: Kysely<Database>, slug: string, messageId: string): Promise<IssueSummary | null> {
  const row = await db.selectFrom("newsletter_issue as i").select(summaryColumns).where("i.newsletter", "=", slug).where("i.message_id", "=", messageId).executeTakeFirst();
  return row === undefined ? null : summaryOf(row);
}

export async function findIssue(db: Kysely<Database>, slug: string, id: number): Promise<IssueSummary | null> {
  const row = await db.selectFrom("newsletter_issue as i").select(summaryColumns).where("i.newsletter", "=", slug).where("i.entity_id", "=", id).executeTakeFirst();
  return row === undefined ? null : summaryOf(row);
}

// --- Writing -----------------------------------------------------------------

/** The Pacific calendar day an instant falls on: an issue sent at 07:30 UTC belongs to the day before. */
export const pacificDay = (instant: Date): string => oregonToday(instant);

export interface NewIssue {
  newsletter: string;
  messageId: string;
  sentAt: Date;
  subject: string;
  html: string;
  text: string;
  images: IssueImage[];
}

/**
 * Keep an issue, once. A message already kept changes nothing, and the answer
 * is the issue that was kept. Two requests for one message arriving together
 * leave one row: the loser either loses a write conflict, which the caller
 * retries (retryOnWriteConflict), or breaks the unique message id, in which
 * case the issue the winner kept is read and answered.
 */
export async function storeIssue(db: Kysely<Database>, input: NewIssue): Promise<{ issue: IssueSummary; created: boolean }> {
  const known = await findIssueByMessageId(db, input.newsletter, input.messageId);
  if (known !== null) return { issue: known, created: false };
  let id: number | null;
  try {
    id = await db.transaction().execute(async (trx) => {
      const existing = await findIssueByMessageId(trx, input.newsletter, input.messageId);
      if (existing !== null) return null;
      const row = await trx
        .insertInto("newsletter_issue")
        .values({
          newsletter: input.newsletter,
          message_id: input.messageId,
          sent_at: input.sentAt.toISOString(),
          issue_date: pacificDay(input.sentAt),
          subject: input.subject,
          source_html: input.html,
          source_text: input.text,
        })
        .returning("entity_id")
        .executeTakeFirstOrThrow();
      const issueId = Number(row.entity_id);
      if (input.images.length > 0) {
        await trx
          .insertInto("newsletter_issue_image")
          .values(input.images.map((image) => ({ issue_id: issueId, cid: image.cid, sha256: image.sha256, content_type: image.contentType })))
          .execute();
      }
      return issueId;
    });
  } catch (err) {
    // An identical request got in first and the unique message id refused this one as it committed. DuckDB then ends
    // the transaction itself, so Kysely's rollback fails with "cannot rollback - no transaction is active" and hides
    // the key error (seen when two identical requests ran at once); matching the error's words would never see it. So what the store holds
    // decides: where the issue is there, it is the winner's and is answered. Where it is not, the failure was
    // something else (a write conflict is retried by the caller) and is thrown.
    const winner = await findIssueByMessageId(db, input.newsletter, input.messageId);
    if (winner === null) throw err;
    return { issue: winner, created: false };
  }
  // Read outside the try: a failure here is not a lost race, and must not be answered as "already kept".
  if (id !== null) return { issue: (await findIssue(db, input.newsletter, id))!, created: true };
  const winner = await findIssueByMessageId(db, input.newsletter, input.messageId);
  if (winner === null) throw new Error("the issue was neither stored nor found");
  return { issue: winner, created: false };
}

/**
 * Take an issue off the site. A row of its own, never a change to the issue.
 * Nothing puts it back. A second withdrawal changes nothing.
 */
export async function withdrawIssue(
  db: Kysely<Database>,
  slug: string,
  issueId: number,
  personId: number,
): Promise<{ outcome: "withdrawn" | "unchanged" } | null> {
  try {
    return await db.transaction().execute(async (trx) => {
      const issue = await findIssue(trx, slug, issueId);
      if (issue === null) return null;
      if (issue.withdrawn) return { outcome: "unchanged" as const };
      await trx.insertInto("newsletter_issue_withdrawal").values({ issue_id: issueId, withdrawn_by: personId }).execute();
      return { outcome: "withdrawn" as const };
    });
  } catch (err) {
    // Two withdrawals at once: the other one's row broke the primary key as this one committed. DuckDB then ends the
    // transaction itself, so Kysely's own rollback fails with "cannot rollback - no transaction is active" and hides
    // the key error (seen when two identical requests ran at once), which is why this reads what the store holds and does not match the
    // error's words. It is read outside the transaction. An issue that is not withdrawn means it was something else.
    const now = await findIssue(db, slug, issueId);
    if (now === null || !now.withdrawn) throw err;
    return { outcome: "unchanged" };
  }
}

// --- Who may send ------------------------------------------------------------

/** The address in a From header or a plain address, lower case, or null where there is none. */
export function senderAddress(text: string): string | null {
  const trimmed = text.trim();
  const angled = /<([^<>]+)>\s*$/.exec(trimmed);
  const address = (angled === null ? trimmed : angled[1]!).trim().toLowerCase();
  return /^[^\s@<>"]+@[^\s@<>"]+$/.test(address) ? address : null;
}

export async function sendersOf(db: Kysely<Database>, slug: string): Promise<string[]> {
  return (await db.selectFrom("newsletter_sender").select("address").where("newsletter", "=", slug).orderBy("address").execute()).map((r) => r.address);
}

export async function isAcceptedSender(db: Kysely<Database>, slug: string, address: string): Promise<boolean> {
  const row = await db.selectFrom("newsletter_sender").select("address").where("newsletter", "=", slug).where("address", "=", address).executeTakeFirst();
  return row !== undefined;
}

/**
 * Make these the newsletter's accepted senders: the missing addresses are
 * added and the ones left out are deleted, in one transaction.
 */
export async function setSenders(db: Kysely<Database>, slug: string, addresses: readonly string[]): Promise<{ added: string[]; removed: string[]; senders: string[] }> {
  const wanted = [...new Set(addresses)].sort();
  return db.transaction().execute(async (trx) => {
    const current = await sendersOf(trx, slug);
    const added = wanted.filter((a) => !current.includes(a));
    const removed = current.filter((a) => !wanted.includes(a));
    if (added.length > 0) await trx.insertInto("newsletter_sender").values(added.map((address) => ({ newsletter: slug, address }))).execute();
    if (removed.length > 0) await trx.deleteFrom("newsletter_sender").where("newsletter", "=", slug).where("address", "in", removed).execute();
    return { added, removed, senders: wanted };
  });
}
