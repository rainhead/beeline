import type { Context, Hono } from "hono";
import type { Child } from "hono/jsx";
import type { Kysely } from "kysely";
import type { Database } from "../model.js";
import { cleanNewsletterHtml } from "./newsletter-clean.js";
import { IMAGE_TYPES, readImage } from "./newsletter-files.js";
import {
  archiveHref,
  archiveLinks,
  archiveOf,
  imageHref,
  imagesOf,
  issuesOnDay,
  latestIssue,
  loadIssue,
  loadNewsletter,
  mayReadNewsletter,
  withdrawIssue,
  type Issue,
  type IssueSummary,
  type Newsletter,
} from "./newsletters.js";
import type { AppEnv } from "./session.js";
import { NewsletterArchivePage, NewsletterEmptyPage, NewsletterIssuePage } from "./views/newsletters.js";
import { retryOnWriteConflict } from "../write-conflict.js";

/**
 * The pages of a program's newsletters (beeline-2zej.7,
 * docs/architecture/newsletters.md):
 *
 *   /programs/MM/communique                       the latest issue
 *   /programs/MM/communique/archive               every issue, newest first
 *   /programs/MM/communique/archive/2026-12-01    the issue sent last on that day
 *   /programs/MM/communique/archive/2026-12-01/<id>             one issue exactly
 *   /programs/MM/communique/archive/2026-12-01/<id>/images/<sha256>   a picture in it
 *
 * Every route asks `mayReadNewsletter` and nothing else about who may read,
 * and answers a reader it refuses as if the newsletter did not exist. The
 * routes fall through (`next`) where no newsletter has that code and slug,
 * so a program's other pages, such as /programs/MM/data, are untouched.
 */

export interface NewsletterPageDeps {
  db: Kysely<Database>;
  /** The page frame (server.tsx's `page`). */
  page: (c: Context<AppEnv>, title: string, children: Child) => Promise<string>;
  /** The not-found answer (server.tsx's `errorResponse`). */
  notFound: (c: Context<AppEnv>, message: string) => Promise<Response>;
  /** The folder of image files; read when an image is asked for. */
  filesDir: () => string;
  /** The person the page is drawn for: the signed-in person, or the one an admin is viewing Beeline as. */
  viewerOf: (c: Context<AppEnv>) => number | null;
}

/** A `YYYY-MM-DD` that is a real day. */
const isDay = (text: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const when = new Date(`${text}T00:00:00Z`);
  // 2026-13-45 is no date at all, and toISOString throws on one; 2026-02-30 rolls over into March.
  return !Number.isNaN(when.getTime()) && when.toISOString().startsWith(text);
};

export function registerNewsletterPages(app: Hono<AppEnv>, { db, page, notFound, filesDir, viewerOf }: NewsletterPageDeps): void {
  /** The newsletter at the address if this person may read it. Null where there is none or they may not, which look the same. */
  const readable = async (c: Context<AppEnv>): Promise<Newsletter | null> => {
    const newsletter = await loadNewsletter(db, c.req.param("code")!, c.req.param("slug")!);
    if (newsletter === null) return null;
    return (await mayReadNewsletter(db, newsletter, viewerOf(c))) ? newsletter : null;
  };

  /** The cleaned body of an issue, drawn now and not stored. Where the email had no HTML worth showing, its text. */
  const bodyOf = async (newsletter: Newsletter, issue: Issue, imageAlt: string): Promise<{ body: string; textOnly: boolean }> => {
    const have = new Map((await imagesOf(db, issue.id)).map((i) => [i.cid, i.sha256]));
    const cleaned = cleanNewsletterHtml(issue.sourceHtml, {
      imageAlt,
      imageHref: (cid) => {
        const sha256 = have.get(cid);
        return sha256 === undefined ? null : imageHref(newsletter, issue, sha256);
      },
    });
    const empty = cleaned.replace(/<[^>]*>/g, "").trim() === "" && !/<img\b/.test(cleaned);
    return empty ? { body: issue.sourceText.trim(), textOnly: true } : { body: cleaned, textOnly: false };
  };

  const showIssue = async (c: Context<AppEnv>, newsletter: Newsletter, summary: IssueSummary, here: "latest" | "archive") => {
    const m = c.get("m");
    // Withdrawn between the caller's read and this one: it is gone.
    const issue = await loadIssue(db, newsletter.slug, summary.id);
    if (issue === null) return notFound(c, m.newsletters.notFound);
    const day = await issuesOnDay(db, newsletter.slug, issue.date);
    const position = day.findIndex((d) => d.id === issue.id);
    const later = position > 0 ? day[0]! : null;
    const earlier = position === -1 ? [] : day.slice(position + 1);
    const { body, textOnly } = await bodyOf(newsletter, issue, m.newsletters.imageAlt);
    // Nobody should keep a copy of what a withdrawal may take back.
    c.header("cache-control", "no-store");
    return c.html(
      await page(
        c,
        m.newsletters.heading(newsletter.name, m.format.day(new Date(`${issue.date}T12:00:00Z`))),
        <NewsletterIssuePage
          m={m}
          newsletter={newsletter}
          programName={newsletter.programName}
          issue={issue}
          body={body}
          textOnly={textOnly}
          earlier={earlier}
          later={later}
          here={here}
          withdraw={c.get("admin") && !c.get("acting").impersonating}
        />,
      ),
    );
  };

  app.get("/programs/:code/:slug", async (c, next) => {
    const newsletter = await readable(c);
    if (newsletter === null) return next();
    const m = c.get("m");
    const latest = await latestIssue(db, newsletter.slug);
    if (latest === null) {
      return c.html(await page(c, newsletter.name, <NewsletterEmptyPage m={m} newsletter={newsletter} programName={newsletter.programName} />));
    }
    return showIssue(c, newsletter, latest, "latest");
  });

  app.get("/programs/:code/:slug/archive", async (c, next) => {
    const newsletter = await readable(c);
    if (newsletter === null) return next();
    const m = c.get("m");
    const issues = await archiveOf(db, newsletter.slug);
    c.header("cache-control", "no-store");
    return c.html(
      await page(
        c,
        m.newsletters.archiveTitle(newsletter.name),
        <NewsletterArchivePage m={m} newsletter={newsletter} programName={newsletter.programName} issues={issues} links={archiveLinks(newsletter, issues)} />,
      ),
    );
  });

  // The issue sent last on a day.
  app.get("/programs/:code/:slug/archive/:date", async (c, next) => {
    const newsletter = await readable(c);
    if (newsletter === null) return next();
    const date = c.req.param("date");
    const found = isDay(date) ? (await issuesOnDay(db, newsletter.slug, date))[0] : undefined;
    if (found === undefined) return notFound(c, c.get("m").newsletters.notFound);
    return showIssue(c, newsletter, found, "archive");
  });

  // One issue exactly: how an earlier issue of a day is reached.
  app.get("/programs/:code/:slug/archive/:date/:id{[0-9]+}", async (c, next) => {
    const newsletter = await readable(c);
    if (newsletter === null) return next();
    const found = await loadIssue(db, newsletter.slug, Number(c.req.param("id")));
    if (found === null || found.date !== c.req.param("date")) return notFound(c, c.get("m").newsletters.notFound);
    return showIssue(c, newsletter, found, "archive");
  });

  // A picture in an issue, with the type found when it arrived and no other.
  app.get("/programs/:code/:slug/archive/:date/:id{[0-9]+}/images/:sha{[0-9a-f]{64}}", async (c, next) => {
    const newsletter = await readable(c);
    if (newsletter === null) return next();
    const found = await loadIssue(db, newsletter.slug, Number(c.req.param("id")));
    if (found === null || found.date !== c.req.param("date")) return notFound(c, c.get("m").newsletters.notFound);
    const image = (await imagesOf(db, found.id)).find((i) => i.sha256 === c.req.param("sha"));
    // Only a type the issue was accepted with: a row that says anything else is not served.
    if (image === undefined || !(IMAGE_TYPES as readonly string[]).includes(image.contentType)) return notFound(c, c.get("m").newsletters.notFound);
    // The access check above has run, so a withdrawn issue's picture is gone at once: the browser may keep the file
    // but must ask each time, and a 304 is given only to a reader who may still read it.
    const headers = {
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-cache",
      etag: `"${image.sha256}"`,
    };
    if (c.req.header("if-none-match")?.split(",").some((t) => t.trim().replace(/^W\//, "") === headers.etag)) return c.body(null, 304, headers);
    const bytes = await readImage(filesDir(), image.sha256);
    if (bytes === null) return notFound(c, c.get("m").newsletters.notFound);
    return c.body(bytes as unknown as Uint8Array<ArrayBuffer>, 200, { ...headers, "content-type": image.contentType });
  });

  // Staff take an issue off the site. Refused while viewing as somebody else,
  // as every write is, and stated first because the admin flag is off then.
  app.post("/programs/:code/:slug/withdraw/:id{[0-9]+}", async (c, next) => {
    const newsletter = await readable(c);
    if (newsletter === null) return next();
    const m = c.get("m");
    if (c.get("acting").impersonating) return c.text(m.errors.readOnlyImpersonating, 403);
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const done = await retryOnWriteConflict(() => withdrawIssue(db, newsletter.slug, Number(c.req.param("id")), c.get("session").personId));
    if (done.value === null) return notFound(c, m.newsletters.notFound);
    return c.redirect(archiveHref(newsletter));
  });
}
