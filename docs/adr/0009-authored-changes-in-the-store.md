# ADR 0009: Authored changes live in the store, as acts, decisions and effects

**Status:** accepted (2026-12-06, Peter; the data model) · supersedes the
"in a file" half of [ADR 0007](0007-authored-changes-are-events.md) and its
snapshot and identity rules, outside the importer · amends
[ADR 0004](0004-correction-overlay.md) (what the merge base is) and
[ADR 0006](0006-migrations-for-deployed-stores.md) (boot may carry outside data
in once) · first step: the snapshot as a table (beeline-j5bd, pull request 539)
· each later step gets its own review before code

## Context

ADR 0007 kept authored changes in files "until cutover", because the overlays
and logs had to survive `pnpm db:build`, which throws the store away. Cutover
has happened. Production is migrated and never rebuilt (ADR 0006), so that
reason no longer holds there, and the files now cost more than they save:

- **The overlays keep only the latest decision.** A newer row for a field
  replaces the older one, so an earlier decision survives only where a log
  happened to catch its effect.
- **History is inferred, not recorded.** No writer records its own change. A
  pass compares the store with a snapshot of what the log last said and
  appends the differences. On the backup of 2026-11-24, 167 of 138,916 log
  entries had an author; the rest were found by the pass. A crash between a
  correction and its pass leaves the edit to be recorded later under the
  pass's name.
- **The snapshot makes every correction slow.** The pass reads and rewrites
  the whole 13 MB snapshot file on the app's one thread. On production on
  2026-12-06 a locality correction took 18 to 37 seconds and stalled every
  other request (beeline-j5bd). A collector's own edit costs the same.

Peter's view of change, in his words: "data is mostly immutable, and …
recalculating a value means looking at the versioned data used to produce the
current value, recalculating against the new value (or alternately, history of
changes), and recording pointers to those new values." Two rulings shape this
record: branching is for Dialictus to explore, and "a single timeline / single
sequence number per store is a nice constraint so long as it is workable
operationally, given our request model and shared DuckDB."

His Dialictus note on earlier states (`dialictus/docs/research/2026-12-earlier-states.md`)
separates two ways of finding an earlier state: by a position in the log, or
by a value in the facts. This record uses both, for different questions.

## Decision

**Authored changes are kept in the store as three kinds of record: an act, the
decisions a person made in it, and the effects it had. The store's sequence
numbers the acts, and orders recording only. Where Beeline needs to know what
something was "then", a record points at the version it read.**

### The records

- **`change`, one row per act.** An act is one correction someone made, or one
  pass of a job. Its id comes from `entity_id_seq` (ADR 0002). It carries when
  (UTC), the person's id and their login as it then was, the source, the
  reason, the request reference, the act that caused it, and the job run it
  belongs to.
- **`authored_decision`, what a person decided.** Only for an assertion that
  stands against a source that keeps changing: an override of an
  observation's value, a binding of a person to an account. It carries the
  field, the value (null withdraws the decision), the base value the source
  gave when they decided, the observation load they were looking at, and the
  key that outlives a store (`inat:<observation>`). A trap count or a release
  is an act with effects and no decision.
- **`entity_change`, what changed as a result.** One row for each field of each
  entity an act changed: the versions of an entity's stated values. For a
  person's act the writer records them in its own transaction. For promotion
  they are found by comparing the store with `sample_state`.
- **`sample_state`, the latest stated value of every field of every sample.**
  A cache of `entity_change`, kept so that a pass compares without reading
  history. NULL means the log has never stated that field.

A decision is not its effect. A "no floral host" decision can change nothing;
a point correction also changes the county, elevation and areas, which the
author never named. So a point correction is two acts, the second naming the
first as its cause.

The override tables keep the typed value in force and gain a pointer to the
decision that set it. `sample` and the other model tables are still updated in
place: they are the current reading of the versions, not the only record.
Determinations, print runs, releases, observation loads and `event_change`
keep their own append-only tables.

### Logical time

- **The change id orders recording, and promises order within one sample.**
  The act's transaction draws it first and inserts the `change` row before
  its decisions and effects, which refer to it. Every act takes one turn,
  held from the draw to the commit. DuckDB draws a sequence outside
  transactions, so without the turn two overlapping acts could commit in the
  other order. The turn stays short because an act works out what it will
  write before taking it: what the turn covers is the inserts and the
  commit.
- **No clock row.** A single row updated by every act would make any
  correction that overlaps a promotion fail, because DuckDB fails the second
  writer of a row and does not make it wait.
- **The turn is never held through a whole promotion.** Corrections that go
  through today must not newly wait for one.
- **Order across samples is not promised** until something reads the number as
  a cursor. The number must not leave the store until then: a store restored
  from a backup hands the same numbers to different acts.
- **The number never decides whether a value is current.** Content does, as
  Stelis ADR 0005 says: a number cannot see a value go A, B, A.
- **"Then" in the domain is a value, not a position.** What a label printed,
  what load a person saw, what the labels carried in April and Beeline learned
  in December: each is a pointer to a load, a decision or a print run. An act's
  place in the log says when Beeline recorded it, not when it was true. So an
  act has one time, and no second "effective" time.

### Printing names what it read

A printed label records the observation load it was printed from and the
decisions in force for its sample. "What the observation said when this label
printed" is then a join (beeline-hhtr), and a label that differs from what the
rules derive from the versions it names is a fault to report.

### The past, kept as it is

- **The existing logs are imported verbatim,** every line as text, into tables
  of their own. They are the permanent record of the past.
- **Which sample or person each old line belongs to is a derived table**, with
  the rule that placed it. It can be recomputed without touching a permanent
  row. The 136,674 entries filed before ids existed are placed by today's
  reader (`sampleHistory`).
- **No change ids are drawn for the past.** A sample's history is one view:
  its imported lines in order of time and then line, followed by its effects in
  order of change id.

### Outside the store

- **A journal file.** One line for each committed act, with its decisions and
  effects, written after the commit, never read by the app for its own work,
  and kept in the nightly archive. Today the files beside the store survive a
  damaged store or a return to the copy made before a migration; the journal
  keeps that property. The store is its source: the journal's last line names
  the highest change id it holds, and after each commit, and again at boot,
  every act above that id is appended in order. So a process that stops
  between a commit and its append loses nothing while the store survives,
  and the journal catches up at the next boot. What is lost is only an act
  committed in the moments before the store itself was destroyed.
- **After a restore.** A restored store hands out again the change ids it had
  not reached, so ids in the journal can repeat. At boot, a store whose
  highest change id is below the journal's last one has been put back: boot
  appends a line saying so, naming the store's highest change id, and from
  that line on the journal follows the restored store. A reader takes the
  journal in the stretches between such lines. The acts that were lost are the
  ones between the restored store's highest change id and the restore line. A
  person goes through them and repeats each act a person made, through the
  API: a decision by its value, and an act with no decision (a trap count, a
  release) by the new values its effects record. Acts of a job, such as a
  nightly promotion, are not repeated; the next run derives them again.
- **What a polled source said is kept whole.** Beeline keeps every distinct
  iNaturalist response (`observation_load`). It keeps only the latest pull of
  the old Beeline, and on 2026-12-06 the label text of 78 samples was
  recovered only from a dump that happened to survive on the old host. Each
  pull is kept, named by its content, until the last import after the old
  Beeline closes on 31 December 2026.
- **These stay files:** the registry mark (its purpose is to be outside the
  store), print-run PDFs (a cache), uploads and newsletter files (blobs, hashed
  in the store), the Ecdysis archive (fetched, can be fetched again), and the
  curated person overlay in git.

### Schema rules for these tables

- `entity_change` and `authored_decision` refer to `change` by a declared
  foreign key. On DuckDB 2.0.1 that fixes only `change`'s existing columns
  against being dropped or renamed; a column can still be added to it, and the
  referring tables stay free (measured 2026-12-06; beeline-27zt corrects the
  older statement in `schema/075`).
- Nothing refers to `sample` or `person`: history must outlive a deleted
  sample or a merged person. Views hold those rules, and tests keep the views
  empty.
- Code names these tables' columns and never writes by position: a column
  added by migration lands last on a deployed store and possibly elsewhere in a
  fresh build.

### After a store is put back

With the snapshot in the store, a store restored to an earlier copy no longer
records the reversals the way today's pass does when the file is ahead. A
check by the highest sample id would miss a restore that only undid changes
to existing samples, so the check compares values. At boot, for each sample
and field, the latest value the log states is compared with `sample_state`.
Where they differ, the store is behind the log: the pass writes a marker line
naming the restore and records the reversals, as today's pass does, so the
history does not describe changes the store no longer has. Once the log is in
the store (step 5) it is restored with the store, and the journal's highest
change id, compared with the store's, does this job instead.

**Addendum (2026-12-08, beeline-j5bd): a recorded position, not a comparison
of every value.** Comparing every value of every sample at each boot did not
say whether a difference was a restore or only a table write lost after its log
append (a crash between the two, or a write the store refused), and it flagged
rows the import had seeded without entries. Peter decided instead that the
table records how far into the log it reflects.

- **The position.** The one-row table `sample_state_position` holds the log's
  size in bytes, written in the same transaction as every write to
  `sample_state`. It also holds a fingerprint (SHA-256) of the up to 4,096 bytes
  just before that offset, which says which log the position belongs to. A log
  that is missing, shorter, does not end a line at the position, or whose bytes
  there differ is another store's or was rewritten: nothing is checked or
  recorded, and the process is put on hold (below). An operator who knows the
  log is right deletes the row, and the next boot takes the log's end as the
  position.
- **The boot check** reads only the log after the position. For each sample and
  field it states, it compares the latest value with the table's cell. Where
  the store already says what the log says, a table write was lost: the cell is
  set to the log's value and nothing is recorded. Where the store does not, the
  store is behind the log, which is a restore: the cell is set to the log's
  value, one `restore_found` line is filed, and the full pass records the
  reversal. The tail is folded in file order with `ids_restart` as a cutoff and
  from each sample's last arrival, as the history is read.
- **Closing the gap before every pass.** At the start of every pass over the
  table, the log's end is compared with the position. The first pass of a
  process (the app's boot, or a command-line run) runs the full check, so a
  command-line run on a restored store cannot move the position past a restore.
  Later passes repair the gap quietly as lost writes, since a running process
  cannot have had its store put back. The position a pass writes is the end of
  the range it accounted for, not the log's size afterwards, so an append by
  something that is not a pass lands in the next pass's gap and is not skipped.
- **A hold.** More than 50 samples looking restored, a log that is not the
  table's, or a check that failed puts a hold on the process: every pass is
  refused, and the routes that record sample history answer 503 before saving.
  A restore over the limit is accepted for one boot by setting
  `BEELINE_ACCEPT_RESTORE` to the number of samples found.
- **A snapshot file beside a filled table** no longer wins. It is renamed
  aside, and what an older release logged meanwhile is repaired from the log.

## Consequences

- The slow correction ends with the snapshot table, before any history moves.
- Matching a snapshot row to a sample without a trusted id, store identity,
  `ids_restart`, `shared_reference` and the refusal of a foreign snapshot
  remain only inside the importer, which stays as long as an archive that
  needs it is kept (monthly archives are kept a year).
- A dev store built by `pnpm db:build` starts with no authored history. A copy
  of a nightly backup is used when real history is wanted, as `bench/` does.
- `pnpm person:apply` applies only curated rows that have no decision yet, so a
  bare replay can no longer revert a renamed login.
- What a pass finds stays history by inference for machine writers. Making
  promotion record its own effects in its transaction is not planned: it would
  enlarge promotion's transaction and its conflicts to close a gap the next
  pass already closes.
- Derived values that point at the inputs they came from (as
  `sample_area_derivation` already does for areas) are a later step, not this
  one.

### Amendments

- **ADR 0004**, "no stored old value plays any role in merging": the base the
  merge compares against is the value stored on the decision. The load the
  author saw is kept beside it as provenance. The ADR's own reviews of
  2026-08-22 and 2026-09-25 already record that the code works this way.
- **ADR 0006:** boot code may carry data from outside the store in once, in one
  transaction, recorded in `store_import`, as the private-store carry did.
- **ADR 0007:** "a file, not a table", "keyed by person_ref, never by
  entity_id", the snapshot's first line and the identity rules are superseded
  outside the importer. That entries are found by comparison stays true for
  machine writers; decisions are announced by their writers, as the event
  change log already does.

## Order of work

Each step is useful alone, and each later one gets a review before code.

1. A benchmark of a correction's cost and the stall it causes.
2. The snapshot as a table, matched by id, with the marker after a restore.
   The slow correction ends here.
3. `change` and the short turn around its id; the journal begins, before any
   file stops being written.
4. The person log moved and imported, as a pilot (3,381 entries).
5. The sample log moved and imported; readers switched.
6. Sample decisions written with their effects in one transaction; the
   nightly replay of the overlay file removed.
7. Printed labels name the load and decisions they read.
8. Removal of the file code, once the archives that need the importer have
   aged out.
9. Later: pointers from derived values to their inputs.
