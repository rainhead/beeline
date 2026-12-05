import { raw } from "hono/html";
import type { Messages } from "../messages/index.js";
import { archiveHref, dayHref, issueHref, newsletterHref, withdrawHref, type IssueSummary, type Newsletter } from "../newsletters.js";
import { extraSubject } from "../newsletter-subject.js";
import { programHref } from "../programs.js";
import { Breadcrumbs, Button, DataTable, EmptyState, Meta, PageHeader } from "./components/index.js";

/**
 * The communique and the newsletters like it (beeline-2zej.7): the latest
 * issue, the archive and one day's issue. Every word is the catalog's; the
 * issue's own words are the email's, cleaned (src/app/newsletter-clean.ts).
 */

/** A `YYYY-MM-DD` day as a person reads it. The day has no zone, so it is read at noon UTC to be the same day wherever the catalog's formatter puts it. */
export const dayText = (m: Messages, iso: string): string => m.format.day(new Date(`${iso}T12:00:00Z`));

function Trail({ m, newsletter, programName, archive }: { m: Messages; newsletter: Newsletter; programName: string; archive: boolean }) {
  return (
    <Breadcrumbs
      label={m.programs.title}
      trail={[
        { href: "/programs", label: m.programs.title },
        { href: programHref(newsletter.programCode), label: programName },
        ...(archive ? [{ href: newsletterHref(newsletter), label: newsletter.name }] : []),
      ]}
    />
  );
}

function Links({ m, newsletter, here }: { m: Messages; newsletter: Newsletter; here: "latest" | "archive" }) {
  return (
    <p>
      {here === "latest" ? <a href={archiveHref(newsletter)}>{m.newsletters.allIssues}</a> : <a href={newsletterHref(newsletter)}>{m.newsletters.latestIssue}</a>}
    </p>
  );
}

/** A newsletter with no issue to show: none was added, or every one was withdrawn. */
export function NewsletterEmptyPage({ m, newsletter, programName }: { m: Messages; newsletter: Newsletter; programName: string }) {
  return (
    <>
      <Trail m={m} newsletter={newsletter} programName={programName} archive={false} />
      <PageHeader title={newsletter.name} />
      <EmptyState>{m.newsletters.nothingYet(newsletter.name)}</EmptyState>
      <Links m={m} newsletter={newsletter} here="latest" />
    </>
  );
}

/**
 * One issue. `body` is the cleaned HTML, or the plain text where the email had
 * no HTML worth showing. `later` is the issue the day's address shows, when
 * this is an earlier one of its day; `earlier` the issues of the day sent
 * before this one.
 */
export function NewsletterIssuePage({
  m,
  newsletter,
  programName,
  issue,
  body,
  textOnly,
  earlier,
  later,
  here,
  withdraw,
}: {
  m: Messages;
  newsletter: Newsletter;
  programName: string;
  issue: IssueSummary;
  body: string;
  textOnly: boolean;
  earlier: IssueSummary[];
  later: IssueSummary | null;
  here: "latest" | "archive";
  /** Staff, and not viewing as somebody else: the page offers to withdraw the issue. */
  withdraw: boolean;
}) {
  const t = m.newsletters;
  const subject = extraSubject(issue.subject, newsletter.name, programName);
  return (
    <>
      <Trail m={m} newsletter={newsletter} programName={programName} archive={here === "archive"} />
      {/* The link is the header's own line, so it sits close under the heading; the extra subject follows the header. */}
      <PageHeader
        title={t.heading(newsletter.name, dayText(m, issue.date))}
        lede={here === "latest" ? <a href={archiveHref(newsletter)}>{t.allIssues}</a> : <a href={newsletterHref(newsletter)}>{t.latestIssue}</a>}
      />
      {subject !== "" && <p>{subject}</p>}
      {later !== null && (
        <p>
          {t.laterSameDay} <a href={dayHref(newsletter, later.date)}>{t.laterLink}</a>
        </p>
      )}
      {earlier.length > 0 && (
        <p>
          {t.earlierSameDay}{" "}
          {earlier.map((e, i) => (
            <>
              {i > 0 && ", "}
              <a href={issueHref(newsletter, e)}>{t.earlierLink(m.format.timeOfDay(e.sentAt), extraSubject(e.subject, newsletter.name, programName))}</a>
            </>
          ))}
        </p>
      )}
      <div class="newsletter-body">{textOnly ? body.split(/\n{2,}/).map((paragraph) => <p class="newsletter-text">{paragraph}</p>) : raw(body)}</div>
      {withdraw && (
        <form method="post" action={withdrawHref(newsletter, issue)} class="form-column">
          <Meta block>{t.withdraw.hint}</Meta>
          <p class="row">
            <Button variant="outlined">{t.withdraw.button}</Button>
          </p>
        </form>
      )}
    </>
  );
}

/** Every issue that is not withdrawn, newest first, each linked to where it is shown. */
export function NewsletterArchivePage({
  m,
  newsletter,
  programName,
  issues,
  links,
}: {
  m: Messages;
  newsletter: Newsletter;
  programName: string;
  issues: IssueSummary[];
  links: Map<number, string>;
}) {
  const t = m.newsletters;
  return (
    <>
      <Trail m={m} newsletter={newsletter} programName={programName} archive={true} />
      <PageHeader title={t.archiveTitle(newsletter.name)} lede={t.archiveIntro} />
      {issues.length === 0 ? (
        <EmptyState>{t.nothingYet(newsletter.name)}</EmptyState>
      ) : (
        <DataTable
          rows={issues}
          columns={[
            { label: t.colDate, cell: (issue) => dayText(m, issue.date) },
            { label: t.colSubject, cell: (issue) => <a href={links.get(issue.id)}>{extraSubject(issue.subject, newsletter.name, programName) || m.newsletters.openIssue}</a> },
          ]}
        />
      )}
    </>
  );
}
