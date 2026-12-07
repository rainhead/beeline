# ADR 0006: Migrations carry deployed stores forward; the schema stays the schema

**Status:** accepted (2026-08-23) · **Amended** (2026-11-22, beeline-0apa): what
`--check` compares; see the last section · **Amended** by
[ADR 0009](0009-authored-changes-in-the-store.md) (2026-12-06): boot may carry
outside data in once · narrows the "no migration system" stance in
[roadmap.md](../roadmap.md) · operational context in
[ADR 0005](0005-app-process-owns-the-store.md)

## Context

The pre-cutover stance is that the database is blown away and rebuilt from
`schema/*.sql` (ADR 0001: the schema files *are* the schema). That works for
every database that can be rebuilt — dev, tests, the pipeline — and it is why
there has been no migration system.

It does not cover a database nobody wants to rebuild. The sandbox on maderas
holds a full legacy ingest that takes real time to reproduce, and volunteers
are signing in to it. Adding one view to it meant stopping the service, hand
writing a throwaway script, remembering the `CHECKPOINT` rule that keeps
DuckDB ≤ 1.5.5 from corrupting its own WAL (beeline-vyi), and remembering it
again next time. At cutover that same store becomes production, holding
minted field numbers that cannot be regenerated.

## Decision

**`schema/*.sql` remains the source of truth. `migrations/NNNN-slug.sql` are
deltas that bring an already-deployed database up to it.**

- A change is written into `schema/` first, then copied into a migration when
  a deployed store has to catch up. Reading the schema never means replaying
  a history of migrations.
- `schema_migration` records what a database has seen. It is an ordinary
  table in `schema/000_schema_migration.sql`, so a fresh build has it, and
  the tool creates it in stores that predate it.
- **A fresh build is current by construction**, so `db:build` *stamps* every
  migration as applied without running any. Migrations therefore only ever
  run against deployed stores — the only databases that need them.
- Each migration runs in its own transaction; a failure rolls back, is not
  recorded, and stops the run. Every run that changed anything ends with an
  explicit `CHECKPOINT`, so the rule that protects the file is in code rather
  than in an operator's memory.
- `db:migrate --check` diffs a store's tables, views, and columns against a
  database built fresh from the schema — the answer to "did I forget to write
  a migration?", which the duplication above makes possible to get wrong. It
  judges only what the schema declares: a real store also holds the ingestion
  pipeline's staging tables (`ingest/*.sql`), which are nobody's drift.
- Deployment stops the service to migrate: one process owns the store (ADR
  0005), so there is no other moment when the file is free. (On maderas a
  deploy script did that; on Fly the entrypoint migrates before the app
  starts — [the runbook](../runbooks/deploy-fly.md).)

## Consequences

- **A change lands twice** — once in `schema/`, once in `migrations/` — for as
  long as any deployed store lags. That duplication is deliberate: it keeps
  the schema readable as a single current statement. `--check` is what keeps
  the two honest.
- **Some changes are not migratable at all, and the answer is `db:reseed`.**
  DuckDB refuses `ALTER TABLE … DROP COLUMN` on a table anything references,
  and `person` is referenced by nine others — so removing a column from it
  fails however the statement is arranged (confirmed 2026-08-27, 1.5.x:
  *"Cannot alter entry person because there are entries that depend on it"*;
  dropping the dependent views first is not enough). Rebuilding the table
  would mean dropping every table that points at it.

  The store already has a tool for this: `pnpm db:reseed` builds a fresh
  database from `schema/*.sql` and carries the staged sources across, so the
  model is re-derived without the column. It is the same procedure a change to
  `ingest/` needs ([the runbook](../runbooks/deploy-fly.md#re-deriving-the-model-after-a-promotion-change)), and it is
  minutes of downtime rather than a migration. So: write the change in
  `schema/`, write no migration, and reseed on deploy. `--check` will report
  the extra column until then, correctly — the store really has drifted.

- **A deployed store can lack a CHECK that a fresh build has, and `--check`
  will not say so.** DuckDB has no `ALTER TABLE … ADD CONSTRAINT` (confirmed
  2026-08-27, 1.5.x: *"No support for that ALTER TABLE option yet!"*), so a
  migration that adds a column with a constraint on it can add the column and
  not the constraint. `--check` compares `information_schema.columns` and the
  table and view lists, never constraints, so it reports a match. Migrations
  0012 and 0013 are both in that state deliberately.

  So a constraint added this way is not enforced anywhere until the next
  rebuild. When that matters, the invariant needs a second home the deployed
  store *does* get — a view, which migrations carry fine: `sample_elevation_stale`
  (schema/170) is the pattern, stating the rule the CHECK would have enforced
  and answering it as a query instead. Say in the migration which of the two
  applies, because the file is the only place a reader can find out.
- **Blow-away stays the dev stance.** Nobody migrates a local database; they
  rebuild it. Migrations that only ever ran on the sandbox are still worth
  keeping, because the sandbox becomes production at cutover.
- **Ordering is filename order**, and applied names are recorded literally, so
  renaming an applied migration makes it pending again. Don't.
- **Post-cutover this is the only path.** The blow-away era ends in December
  2026; from then on every schema change needs its migration, and the
  `--check` drift report becomes a deploy-time gate rather than a warning.
- **The private store patched itself at boot** (ADR 0003) until it was
  retired on 2026-11-05 (beeline-4tdh): its tables are now in this catalog,
  created by migration 0076 like any other, and production's rows were
  carried across once, at its first boot afterwards, by code since removed
  (beeline-csgv; restoring an older archive is in the runbook). Before that it
  was attached rather than part of this catalog, and patched itself at boot
  outside this mechanism.

### Amendment, 2026-11-22: what `--check` compares (beeline-0apa)

The sentence above says `--check` diffs tables, views and columns. It compared
only their names. Since 2026-11-22 it also compares the `COMMENT` on every
view, table and column that the schema declares, and reports
`comment differs: <name>`. It still compares no view's definition, and the
reason is measured. DuckDB stores a view's text as the version that wrote it
serialised it, so a store migrated under DuckDB 1.x holds text that differs
from a fresh 2.0 build's: on the backup of 2026-11-22, 85 of the 134 views
differed in text (`main.` before function names, `CAST('f' AS BOOLEAN)` for
`false`, `VARCHAR` for `TEXT`, different grouping of nested `UNION`s and
joins) and none differed in meaning (their query plans matched, or differed
only in how a chain of `UNION`s was grouped). A text comparison would fail
every deployed store after each DuckDB upgrade. Forgotten view changes are
instead caught in the test suite, where both sides are written by one DuckDB
(`test/view-migrations.test.ts`): the newest migration that creates or
replaces a view must produce, when replayed on a fresh build, the text and
comment that `schema/` gives. A view that no migration from 0071 on creates
(0071 is the first migration production ran: the ledger in its backup of
2026-11-22 shows every migration up to 0070 stamped at one instant, when the
store was built fresh from `schema/` at cutover, and 0071 run two hours later;
several earlier migrations no longer run) is held by
a hash in `migrations/view-hashes.txt`, which only shrinks. Constraints
and column defaults are not compared either: their stored text depends on the
writing version in the same way, and a deployed store cannot gain a CHECK.

A view reads the views under it as they are when it is queried, so replacing
one view is enough: the views that read it need no migration of their own
(unless a column they use goes away, which fails when they are next queried).

`CREATE OR REPLACE VIEW` removes the view's comment, so a migration that
replaces a view must restate its `COMMENT ON VIEW`; the comment check now
fails a migration that forgets.
