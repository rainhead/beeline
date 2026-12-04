-- Newsletters a program sends by email, kept so the site can show them
-- (beeline-2zej.7). The first is Master Melittology's weekly communique.
-- Staff keep writing the email; Beeline sends nothing. A program on a
-- workstation reads the mailbox and posts each issue to the API
-- (src/app/api-newsletters.ts); docs/architecture/newsletters.md describes the
-- area.
--
-- Production is migrated and never rebuilt (ADR 0006), so what DuckDB refuses
-- shapes this file:
--   * A deployed store cannot gain or widen a CHECK, so a newsletter is a row
--     of `newsletter` and not a value checked against a list: adding the
--     Washington atlas's BUZZ is an INSERT, not a rebuilt table.
--   * A key column of a row that other tables refer to cannot be updated, and
--     nothing here is updated at all. An issue is never changed after it
--     arrives; withdrawing one is a row of its own.

CREATE TABLE newsletter (
  slug       TEXT PRIMARY KEY,
  program_id INTEGER NOT NULL REFERENCES program(entity_id),
  name       TEXT NOT NULL,
  list_id    TEXT,
  readers    TEXT NOT NULL,
  CHECK (slug <> ''),
  CHECK (name <> '')
);
COMMENT ON TABLE newsletter IS 'A newsletter a program emails, as configuration and not an entity (ADR 0002): nothing outside refers to one but its issues, by slug. The slug is the one in its addresses and in the API (/programs/MM/communique, /api/v1/newsletters/communique/issues), so it is unique across programs. Who may send an issue is newsletter_sender; who may read it is `readers`.';
COMMENT ON COLUMN newsletter.slug IS 'The newsletter''s name in addresses: lower case letters, such as communique. Unique across programs, because the API names a newsletter by it alone.';
COMMENT ON COLUMN newsletter.program_id IS 'The program the newsletter belongs to, whose page links to it and in whose addresses it sits. Not what decides who may read it: that is `readers`.';
COMMENT ON COLUMN newsletter.name IS 'What a person sees it called.';
COMMENT ON COLUMN newsletter.list_id IS 'The List-Id header of the program''s mailing list it arrives on, which the program that reads the mailbox looks for. Beeline itself never reads it. NULL until it is recorded.';
COMMENT ON COLUMN newsletter.readers IS 'Who may read the newsletter, as src/app/newsletters.ts (mayReadNewsletter) reads it, the one place that decides. signed_in: everyone signed in. Plain text with no CHECK, so a later value (the members of one program) needs no rebuilt table; a value that function does not know lets nobody read.';

CREATE TABLE newsletter_sender (
  newsletter TEXT NOT NULL REFERENCES newsletter(slug),
  address    TEXT NOT NULL,
  added_at   TIMESTAMP NOT NULL DEFAULT current_timestamp,
  PRIMARY KEY (newsletter, address),
  CHECK (address = lower(address) AND address <> '')
);
COMMENT ON TABLE newsletter_sender IS 'The email addresses whose messages count as an issue of a newsletter: the API refuses an issue from any other sender. Personal contact details, so the repository seeds none; staff set the list through the API (PUT /api/v1/newsletters/<slug>/senders), which adds the missing addresses and deletes the ones left out.';
COMMENT ON COLUMN newsletter_sender.address IS 'An email address in lower case, as the From header gives it, without the display name.';
COMMENT ON COLUMN newsletter_sender.added_at IS 'When the address was added, in UTC.';

CREATE TABLE newsletter_issue (
  entity_id   INTEGER PRIMARY KEY DEFAULT nextval('entity_id_seq'),
  newsletter  TEXT NOT NULL REFERENCES newsletter(slug),
  message_id  TEXT NOT NULL,
  sent_at     TIMESTAMP NOT NULL,
  issue_date  DATE NOT NULL,
  subject     TEXT NOT NULL,
  source_html TEXT NOT NULL,
  source_text TEXT NOT NULL,
  received_at TIMESTAMP NOT NULL DEFAULT current_timestamp,
  CHECK (message_id <> ''),
  UNIQUE (newsletter, message_id)
);
COMMENT ON TABLE newsletter_issue IS 'One emailed issue of a newsletter (an entity, ADR 0002). Never updated: a corrected resend is a second issue with the same issue_date, and the pages show the one sent last. Withdrawing one is a row of newsletter_issue_withdrawal. It may carry Zoom links with passcodes and staff phone numbers, so it is read only by people signed in, and no API answer carries source_html.';
COMMENT ON COLUMN newsletter_issue.entity_id IS 'The issue''s identity (ADR 0002), drawn from entity_id_seq.';
COMMENT ON COLUMN newsletter_issue.newsletter IS 'The newsletter it is an issue of: newsletter.slug.';
COMMENT ON COLUMN newsletter_issue.message_id IS 'The email''s Message-ID header, which makes a repeated POST of one message change nothing. Unique within a newsletter: the same message may be an issue of two newsletters.';
COMMENT ON COLUMN newsletter_issue.sent_at IS 'When the message was sent, in UTC: the mailbox''s own record of its arrival, which the program that reads the mailbox sends, not the Date header a sender can set.';
COMMENT ON COLUMN newsletter_issue.issue_date IS 'The calendar day of sent_at in Pacific time (America/Los_Angeles), which the pages call the issue''s date. A DATE with no zone. An issue sent at 07:30 UTC belongs to the previous day.';
COMMENT ON COLUMN newsletter_issue.subject IS 'The subject line as sent.';
COMMENT ON COLUMN newsletter_issue.source_html IS 'The HTML body exactly as received. Cleaned when a page is drawn (src/app/newsletter-clean.ts), so a better rule applies to every issue without rewriting a row. Never leaves by any route as it is: no API answer carries it, and a page shows only the cleaned text.';
COMMENT ON COLUMN newsletter_issue.source_text IS 'The plain-text body as received; empty where the message had none. Shown only when the HTML has nothing left after cleaning.';
COMMENT ON COLUMN newsletter_issue.received_at IS 'When Beeline stored the issue, in UTC.';

CREATE TABLE newsletter_issue_image (
  issue_id     INTEGER NOT NULL REFERENCES newsletter_issue(entity_id),
  cid          TEXT NOT NULL,
  sha256       TEXT NOT NULL,
  content_type TEXT NOT NULL,
  PRIMARY KEY (issue_id, cid),
  CHECK (regexp_full_match(sha256, '[0-9a-f]{64}'))
);
COMMENT ON TABLE newsletter_issue_image IS 'An image an issue carries, which its HTML names as cid:<cid>. The bytes are a file named by the SHA-256 in one flat folder (BEELINE_NEWSLETTER_FILES, src/app/newsletter-files.ts), outside the store and outside the nightly backup: restoring means posting the issues again, which writes any file that is missing.';
COMMENT ON COLUMN newsletter_issue_image.cid IS 'The Content-ID the HTML refers to, without the angle brackets or the cid: prefix.';
COMMENT ON COLUMN newsletter_issue_image.sha256 IS 'The SHA-256 of the image bytes, in lower-case hex, which is the name of the file. Two issues sending the same picture share one file.';
COMMENT ON COLUMN newsletter_issue_image.content_type IS 'The type found from the first bytes when the issue arrived, one of image/png, image/jpeg, image/gif and image/webp, never an SVG. The route that serves the file states this type and no other.';

CREATE TABLE newsletter_issue_withdrawal (
  issue_id     INTEGER PRIMARY KEY REFERENCES newsletter_issue(entity_id),
  withdrawn_by INTEGER NOT NULL REFERENCES person(entity_id),
  withdrawn_at TIMESTAMP NOT NULL DEFAULT current_timestamp
);
COMMENT ON TABLE newsletter_issue_withdrawal IS 'An issue staff took off the site, for example because it showed what it should not have. A row of its own and not a column of the issue, which is never updated. Pages treat a withdrawn issue as absent: it is not the latest, not in the archive, not on the front page and its images are not served. The row is not removed, and nothing puts the issue back.';
COMMENT ON COLUMN newsletter_issue_withdrawal.withdrawn_by IS 'The staff member whose key or session withdrew it.';
COMMENT ON COLUMN newsletter_issue_withdrawal.withdrawn_at IS 'When, in UTC.';

INSERT INTO newsletter (slug, program_id, name, readers)
SELECT 'communique', entity_id, 'Weekly communique', 'signed_in' FROM program WHERE code = 'MM';
