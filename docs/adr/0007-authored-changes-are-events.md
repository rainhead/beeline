# ADR 0007: Authored changes are events, in a file until cutover

**Status:** accepted (2026-08-28) · sits beside
[ADR 0004](0004-correction-overlay.md), which it deliberately does not change ·
first instance is the person change log (beeline-o22) · second is the sample
change log (beeline-ewl, 2026-08-30 — see the addendum below) · the sample
snapshot carries ids since cutover (beeline-7r0g, 2026-11-13 — second addendum) ·
so does every sample entry, and a sample's history is read by its id
(beeline-zytd, 2026-11-14 — third addendum) · the event change log is a table,
written by whoever makes the change (beeline-2zej.1.1, 2026-11-19 — fourth
addendum) · **superseded in part** by
[ADR 0009](0009-authored-changes-in-the-store.md) (2026-12-06): authored changes
move into the store, and the snapshot and identity rules stay only in its importer

## Context

`data/person-overlay.csv` records every decision staff make about a person —
account bindings, admin grants, membership, delegation, name fixes — with the
author and a reason. It is genuinely useful and was designed on purpose. It is
also **one current row per (`person_ref`, field)**: a later edit replaces the
earlier one, so latest-wins needs no timestamp arithmetic and promotion never
sees app-side duplicates.

That shape answers "who last changed this, and why". It cannot answer *when*,
*what the value was before*, *that it changed twice*, or *who changed it the
first time*. Nothing displayed it either — it is a CSV on a server's disk, and
`person_admin.granted_at`/`granted_by` were the only queryable provenance in
the store, read by nothing.

And it covers only the roster screen. Legacy promotion mints people and binds
accounts wholesale; `ingest/promote-observations.sql` rewrites
`inat_account.login` whenever iNaturalist renames an account. Both used to
leave no trace but the code that did it — which is exactly the class of change
that silently bound three people to the wrong iNat account (beeline-eft).

Two questions hide in "audit", and they want different answers:

- **Provenance** is a property of a value at rest: which source answered, and
  by what authority it holds. The project solves it in five places with
  deliberately different shapes — `sample_location.source`,
  `elevation_source_id`, `sample.atlas_assigned_by`, `determination.channel`,
  `person_admin.granted_by`. Flattening them would lose what each carries; the
  uniformity that pays there is coverage, not shape (beeline-bla).
- **Change auditing** is a sequence of events. That is this ADR, and the shape
  is already settled elsewhere: `schema/040` makes determinations append-only,
  "a correction is a newer event, never an edit".

## Decision

**Authored changes are append-only events, recorded in a file until cutover.**

- A change log is a separate artifact from the overlay beside it. The overlay
  is a set of decisions to *replay*; the log is what *happened*. Bending
  latest-wins into a history would break the merge semantics ADR 0004 exists
  for.
- **A file, not a table** — `data/person-change.csv`, `src/person-change.ts`.
  Both overlays are files because they must survive `pnpm db:build`; a history
  the blow-away erases answers "who changed this" with "nobody, we rebuilt
  it", which is the whole complaint. Unlike the overlays it is *appended* to
  rather than restated, so two processes can write it, a crash cannot truncate
  what is already there, and a malformed row can only cost itself — which is
  why it is read leniently where both overlays are read strictly.
- **Keyed by the overlay's `person_ref`**, never by `entity_id`: that is a
  per-store sequence draw a rebuild redraws, and a log keyed on it reattaches
  every entry to whoever inherited the number (beeline-ten). A rename moves
  the reference, and the log's own `display_name` entries are what follow it —
  **forward only, in file order, and never onto a name the log already knows
  somebody by**. Treating a rename as evidence that two names *are* one person
  is the tempting version and it is wrong: two people whose names swap, or a
  vacated name somebody else is later corrected into, merge into one person
  who then reports the difference between them on every pass, forever.
- **Nothing is recorded when a reference falls silent.** It looks like a
  departure and it is not one: the same silence is a name that became
  ambiguous, a rebuild that respelled it, and a store promoted from a smaller
  corpus. The version that wrote departures made affirmative false statements
  about people standing right there — including unbinding accounts they still
  held — so what the log asserts is what it observed a reference to *say*.
  That a person left is not observable from here.
- **Identity across a moved reference is recognised, never guessed.** A
  reference moves with nothing happening to the person: a namesake arriving
  pushes them off their own name onto their account, and a rebuild that
  respells `MaryJo` as `Mary Jo` moves it with no rename recorded anywhere. So
  a pass matches the store's people against the log's in order of evidence —
  the reference itself; then the name the log last recorded, because a name
  changes only when somebody changes it; then the account. **A person is
  claimed once**, and where two of them carry the same evidence neither is,
  since iteration order deciding who inherits a history is not an answer.
- **Every claim is proposed before any is granted**, because whether a claim
  is safe depends on what the *other* people in the store turn out to be.
  Deciding one person at a time is not a smaller version of this problem; it
  is a different and wrong one, and it produced a fabricated rebinding in
  every review round that looked for one.
- **What cannot be attributed is recorded as nothing, and counted.** Two
  people reaching one history claim nothing. A history whose account somebody
  else in the store now holds is nobody's to claim — because a newcomer who
  takes over the name of a person the last rebuild respelled is *identical in
  evidence* to the person whose account was taken away and who is still here,
  and one of those claims would be a fabricated unbinding of a live account.
  The cost is one-sided on purpose: an account changing hands leaves the
  history it came from unclaimable, so an ordinary shuffle records one of its
  two rebindings and stays silent about the other. Silence in an audit log is
  a gap somebody can go and look into; a fabricated rebinding is a lie about
  the one thing this log exists to make visible.
- **A name the store still carries means its person is still here**, so an
  account may only recognise somebody whose last recorded name nobody answers
  to any more — otherwise a household's login passing to the partner who does
  not hold it hands the newcomer the other's entire history and records it as
  one human being renamed into another.
- **Entries are differences, produced by comparing the store against what the
  log last said.** Not by each writer announcing its intent. So the roster
  screen, legacy promotion, observation promotion, and app boot all produce
  entries through one function reading one query, and a writer that forgets to
  record is caught by the next pass — attributed to that pass rather than to a
  person, which is what `source` says and `author` deliberately does not.
- **State, not instructions.** The log's field vocabulary is what the store
  says about a person, not what the overlay tells it to do (`home_atlas`
  becomes `membership`; a binding is `inat_user_id` and `login` separately). A
  log minted from what a writer *intended* would differ from what a rebuild
  *computes*, and report a change nobody made.

## Consequences

- **The first pass over a corpus is large and the rest are not.** 2,590
  entries for the dev store's 580 people (197 KB, 13 ms to compute); that is
  the baseline the next rebuild diffs against, so recording nothing would make
  every later run report everything. Recording every value on every rebuild —
  580 × 9 fields — was the alternative, and it drowns the signal.
- **Nobody's departure is in the log, and that is deliberate** — see above.
  What a person promotion stops minting leaves behind is their history, which
  simply stops.
- **The log is read in full on each `/people` request.** ~5 ms to parse and
  fold that baseline, inside pages that take 98 ms (the roster) and 25 ms (one
  person) end to end — acceptable at this size, and a reason to keep entries
  per-change rather than per-run.
- **Two people who swap names cannot be told apart**, and each will be
  recorded as having taken on the other's facts. Nothing keyed on a name can
  do better, and no store has ever done it. What is guaranteed instead is that
  the log *settles*: the pass after a swap records the difference once and
  then has nothing more to say, where the version that merged them on rename
  evidence never stopped.
- **A rename is always the last thing a pass says about a person.** Everything
  else it records is filed under the reference that named them when it
  started, so anything written under the old name after the rename would
  belong to a person the next reader has already moved on from — and start a
  second, half-empty record of them that every later pass re-reports in full.
  `FIELD_ORDER` is that rule; it is not cosmetic.
- **A person with no account who comes to share a display name is
  unrecordable** until one or the other is fixed, and the log says so rather
  than guessing. The roster screen refuses to write for them; a pass over the
  store counts them.
- **The default log belongs to the default database.** `pnpm legacy:promote
  scratch.duckdb` records nothing and says so, because diffing one corpus
  against another's history would report mass departures and then their mirror
  image at the next boot. `BEELINE_PERSON_CHANGES` names a log for any other
  store.
- **Promotion seeds the admin roster.** The bootstrap admins hold their rights
  through `seedAdmins` alone, never through an overlay row, so a freshly
  promoted store had nobody who could administer it until the app next booted
  — and the log recorded that gap as a revocation and the boot as a re-grant,
  a flap twice per rebuild that no person performed. The CLI now applies the
  same seed, by the same per-person rule (beeline-2c3.38), before recording.
- **This expires at cutover (December 2026)**, when the store stops being
  disposable. The natural home for authored events is then a table, and the
  file becomes its import. Designing the general mechanism now would mean
  designing around a constraint about to disappear; the per-column inventory
  of what such a mechanism would have to carry is beeline-bla, which usefully
  precedes it.

## Addendum: the sample log, and where it deliberately differs (2026-08-30)

The second instance (`src/sample-change.ts`, beeline-ewl) keeps every
mechanism above — state not instructions, differences against what the log
last said, one query for every producer, moves followed forward-only and
never onto a known reference, the unattributable recorded as nothing and
counted — and varies in three places, each a consequence of the corpus being
67,887 samples wide instead of 580 people:

- **The baseline lives in a snapshot beside the log**, not in the log.
  The person baseline is 2,590 entries read and folded on every request; the
  same trick here is a million rows. `data/sample-state.csv` is one current
  row per sample, restated wholesale by each recording pass (the overlays'
  shape), and the log gets only differences — 11.2 MB of snapshot against a
  log that grows by what actually changed. "What the log last said" *is* the
  snapshot; the consequence is that a reference falling silent is dropped
  from the snapshot, so a history interrupted by a silence reconnects only
  through the log's own recorded moves, where the person log's memory is
  unbounded.
- **The reference is a derived triple** — the primary collector as the
  person overlay names them, the sample number, the start date — carried as
  three columns because a sample number is free text no separator survives.
  Three fields can move it (the person log's one), so the writer files each
  mover under the triple as moved by the movers before it, and the fold
  stays one lookup per entry.
- **A moved reference is recognised by the observation link first**, the
  identity-once-made of beeline-oyq, then by number-and-date where the link
  cannot dispute it. Two samples colliding on one triple — a live
  `duplicate_sample_number` — are recorded as nothing and counted, since one
  reference naming two samples can only hand one the other's history.
- **A snapshot the store mostly does not answer to is refused, not diffed**
  (2026-09-23, beeline-hrw). The person log's baseline is in the log and a
  foreign store can only add to it; this one's baseline is a file another
  store can restate, and the vanishing rule then records the real corpus's
  disappearance as silence and its return as a million arrivals. So a full
  pass whose snapshot has more rows unclaimed than claimed appends nothing,
  restates nothing, and says which file — a refusal in both directions, so
  the scratch store that caused it leaves the real snapshot standing. A
  store that has genuinely replaced the snapshot's deletes the file and the
  next pass is the baseline.

## Addendum: after cutover, the sample snapshot carries ids (2026-11-13)

The decision above keys nothing by `entity_id` because a rebuild redrew ids.
Production was cut over on 3 November 2026 and is never rebuilt
([ADR 0006](0006-migrations-for-deployed-stores.md)), so a sample's id there is now
permanent. The rule had a cost that cutover also exposed. A trap sample
entered in Beeline has no observation, so once its number or start date was
corrected nothing connected it to its history: the next full pass entered it
as a second sample arriving, and entering one was recorded under nobody's
name (beeline-7r0g). A first fix told the pass the reference a sample used to
have; three reviews each found a way the snapshot could be out of step with
the store and hand one sample's row to another, all of them the same
question: whose row is this.

**The snapshot now carries each sample's id, and a row whose id is a sample in
the store is that sample's row.** The log is unchanged: its entries are still
filed, and still read, by collector, number and start date.

- **The ids are believed only by the store that wrote them.** The snapshot's
  first line names the store, by the instant its first migration was recorded
  (`pnpm db:build` and `db:reseed` stamp every migration, so a rebuilt store
  has a new one), and the last id it had handed out (the last value of
  `entity_id_seq`, which a deleted sample does not lower). A pass over any other
  store blanks the ids and matches as it did before them, the refusal of a
  foreign snapshot included. So does a pass over a store whose last id is
  below the snapshot's: that store was put back to an earlier copy, and
  the next sample it enters would take an id the snapshot gives to a sample
  that is gone. A store with no identity (a test's) is never believed.
- **That last guard depends on a full pass running before the restored
  store's ids catch up**, which the pass the app makes as it starts is: it
  sees the lower last id, matches without ids, and writes the file as the store
  now is. If that pass fails, a sample entered afterwards can draw an id the
  snapshot still gives away. A one-sample pass for a sample its caller has
  just made therefore disbelieves every id when a row under some other
  reference already carries the new sample's. A full pass after a failed start has no such check: the
  nightly's own promotion may mint samples on ids the snapshot gives to
  samples that are gone, and its pass would take those rows for them. A
  start whose pass fails is logged, and is the thing to look for after a
  restore. A dev store refreshed from a newer copy of production over an
  older one, keeping the older snapshot, is the same case with no guard at
  all; delete the snapshot when replacing a store.
- **A one-sample pass over a snapshot it does not believe adds no ids** and
  leaves the first line as it was. The full pass after it writes the store's
  own.
- **The id says whose row it is, not how the log is read.** Two rules about
  the reader therefore stand over it. Two samples that swap numbers are
  compared by reference, as before, because the reader will not move a
  history onto a reference it already knows. And no entry is filed for a
  sample standing on a reference where a row will still sit after the pass,
  the row of a sample the pass cannot record: the reader would file those
  entries with that other sample. It is held, and counted, until the row
  moves. This second rule is applied whether or not the ids are believed, so
  a pass over a snapshot with no ids holds a few samples it used to record
  over a contested row.
- **A number and a start date corrected in one save are filed in whichever
  order passes through nobody else's reference.** They are two moves, and
  the reference between them is one the sample never had. Net sample numbers
  restart each day, so sample 4 of the 14th corrected to sample 1 of the 15th
  passes through sample 1 of the 14th when the number is filed first, and
  the reader then carried that sample's history off with the corrected one.
  That filing is as old as the log; ids made it reachable for samples with
  no observation and for one-sample passes. A reference is somebody's when a
  snapshot row is under it or a sample in the store stands on it, which a
  one-sample pass asks the store. Where every order passes through one, the
  sample is held.
- **A one-sample pass follows its sample by id** to a reference nothing else
  sits under, and enters a sample its caller has just made. Where another
  row is under the new reference it records nothing and the full pass, which
  can order the moves, records both.
- **A row that carries an id is dropped only when its sample is gone from
  the store.** Before ids, the row of a live sample the pass could not
  record was dropped unless an observation link or a shared reference kept
  it, and the sample was entered again as arriving later. A row gets its id
  when a pass records its sample, so a sample that was already on a shared
  reference or in a contest when the snapshot first gained ids is kept or
  dropped as before until it is resolved.

What this does not fix: the reader still refuses to move a history onto a
reference the log already knows (beeline-pe4b), and now that unlinked moves
are recorded there are more moves for it to refuse. That needs the log to
carry ids too, which is the move to a table this ADR already expects.

One cost is new. A person renamed, or pushed onto their account by a
namesake, moves the collector part of every one of their samples'
references. A one-sample pass used to leave such a sample to the full pass;
it now follows the id, so whoever next edits one of those samples before the
nightly is entered as the author of its collector change. That is the cost
the collector's edit already accepts for one sample's other pending changes.

## Addendum: every sample entry carries the sample's id, and a history is read by it (2026-11-14)

The addendum above left the log as it was: entries filed and read by collector, number and start date. Its last four rules about the reader existed only for that. Two samples that swapped numbers were compared by reference; a sample standing on a reference where another sample's row would remain was held; a number and a date corrected in one save were filed in an order that passed through nobody else's reference, or held; and a one-sample pass followed its sample only to a reference no other row sat under. Each was a place where the writer knew whose entry it was filing and the reader could not be told. beeline-pe4b was the same limit seen from the reader: a sample renumbered onto a number that a vanished sample's history still sat under was stranded, and its later entries were filed with the vanished sample.

**Every entry now carries two more cells: the identity of the store that filed it and the sample's id in that store (beeline-zytd). A sample's history is the entries with its id.** Those four rules are gone, and so are the order in which a pass appended its entries and the filing of each moved field under the reference as moved so far. A swap is two samples that each changed number.

- **The id on an entry comes from the store, not the snapshot.** The matching in `matchSamples` still decides which snapshot row a sample is compared with, by id where the snapshot's ids are believed and by the three kinds of evidence where they are not. It no longer decides how the entry is read. One rule of that matching changed with this: a row that carries the believed id of a sample that is gone is nobody's, where before it could be claimed by reference, so a sample entered on a deleted sample's number arrives and is not compared with the deleted one's row.
- **The file is not rewritten.** Production's log held 136,674 entries of ten cells on the day of this change. The parser reads a row of ten cells or of twelve, an existing file keeps its ten-column header, and a new file gets the twelve-column one.
- **What was filed before ids is joined to a sample once, by reference.** For a sample with entries of its own, the reference is the one on the first of them: its snapshot row sat under that reference when the entry was filed, which is where the older entries for it were filed too. For a sample with none, nothing about it has been recorded since, and the reference is the one the store derives for it now. The older entries are read as before, by `foldSampleChanges`, which nothing files for any more. On production that fold had refused none of the 51 moves it met, so nothing in it is stranded.
- **Where two samples reach the same older entries, neither is shown them.** That is two samples whose first entries name one reference, or a sample with no entries of its own on a reference that another sample shares or that another sample's first entry names. Each is still shown the entries filed with its own id. Before this, a sample sharing its reference was shown nothing at all.
- **A sample entered as arriving is shown that pass and what follows it.** A pass enters a sample it has no row for with every field changing from nothing, the collector among them, and no other entry says that of the collector. Nothing older is joined, since the writer did not know the sample, and nothing filed earlier under the same id is shown. If the writer failed to recognise a sample it had recorded before, this leaves a gap where there used to be the earlier entries followed by a second arrival.
- **A line in the log says when a store's ids begin again.** A store put back to an earlier copy keeps its identity and hands out the ids above its last one a second time, and the entries already filed under those ids are about samples that are gone. A full pass that finds the store's last id below the snapshot's writes a line saying so, with that last id, and the reader leaves out what was filed before the line under any id above it. So does a pass that finds no snapshot over a log that has entries, since it cannot know what the store was when they were filed, and a one-sample pass for a sample its caller has just made, where the store's last id is below the snapshot's or the new sample already has a row elsewhere; that line names the last id before the new sample's. Such a sample is always entered as arriving and never compared with a row that does not carry its id, so a lost sample entered again under its old number is not filed as its author's edits to the old one. What this does not cover is a sample that a job, not a person, makes on an id drawn a second time before any full pass has run; the pass the app makes as it starts comes first, and a start whose pass fails is logged.
- **That line is also written with no store put back, and then hides nothing.** DuckDB counts the ids a rolled-back transaction drew in the sequence's last value until the store is reopened (measured on 2.0.0: 6 after five rolled-back draws, 1 after reopening). A pass that wrote the snapshot after a failed save therefore records a last id the restarted store reads lower, and the pass at the next start says ids begin again. It names the store's true last id, and nothing was ever filed under an id that was rolled back. That pass also matches every sample without ids, as it has since the snapshot carried them (beeline-dfl6).
- **An entry is read only by the store that filed it.** A dev store rebuilt over a kept log (`pnpm db:build` gives it a new identity) no longer shows what the previous store filed with ids; it still shows what was filed before ids. That gives up, for dev stores, the reason this ADR chose a file. Production is never rebuilt. A dev store replaced by a copy of production has production's identity, so delete its log along with its snapshot.
- **The identity must not change.** It is the instant of the earliest row in `schema_migration`. Nothing deletes those rows today. If migrations are ever squashed, the earliest row's instant has to be kept, or every entry filed with an id disappears from the pages.
- **This release is not rolled back past.** An older release skips rows of twelve cells as unreadable and reads the rest by reference, so it can show a sample the older entries of another one that has since been renumbered away, and its own passes file ten-cell rows that this reader would then take for entries from before ids.

Left as they were: a sample whose collector no reference names is still not recorded. Samples that share collector, number and date were recorded as nothing here (beeline-7eru) and are recorded by their ids from 2026-12-02 (the addendum below).

## Addendum: the event change log is a table, written by whoever makes the change (2026-11-19)

**A word first.** Since 2026-11-19 an *event* in Beeline is the calendar thing: a field day, a talk, a deadline ([CONTEXT.md](../../CONTEXT.md), Event). An entry in a change log is a *change*. This ADR's title, and the tables `person_registration_event` and `person_mailing_event` (`schema/014`), keep the older word, and are the only places that do.

The event change log (`event_change`, beeline-2zej.1.1) is the first change log built as a table, which this ADR expected once the store stopped being rebuilt. It departs from the Decision above in one way, on purpose.

- **The person and sample logs work out each entry.** A pass compares the store with what the log last said, because many writers change those rows (promotion, the nightly, the screens) and no writer can be trusted to remember the log.
- **An event has one writer.** The form and the API both call one function. That function writes the event's row and its change in one transaction, so nothing can change an event without leaving a change, and a test holds the row and the log in agreement.
- **Only the person making the change knows the reason.** "Moved because of smoke" cannot be worked out by comparing two states. A change to an event therefore carries a reason, with its author, its time and its source (the form or the API).

The shape is one row per changed field, with the old value and the new value as text. The event's row holds the current values, because an event has an identity and a page of its own; the latest-row-is-the-answer shape of `person_registration_event` suits a fact about a person and not a thing that is itself listed and linked. A change to an event's place, online link or registration is logged under that name, since those live in tables beside the event.

**Creating an event is not a change.** The event's row says who created it and when.

**This does not decide how the person and sample logs move to tables.** They have many writers, so their method stays the comparison above; only where the entries are kept would change. That design is still beeline-bla's.

What this gives up: a change made to an event's row by anything other than that one function leaves no trace, where the comparison would have caught it on the next pass. The guard is the test, and that nothing else writes the table.

## Addendum: samples on a shared reference are recorded by their ids (2026-12-02)

The 2026-11-14 addendum put each entry's sample id on the entry and left one thing as it was: two samples that share collector, number and start date (a live `duplicate_sample_number`) were recorded as nothing and counted, because the reference could not say which of the two was meant. With ids on entries that reason is gone. On 2 December 2026 the first nightly county stamp for British Columbia changed 4,078 counties and the log recorded 3,880: the 198 others belonged to colliding samples, which production holds 1,903 of, in 882 groups, and are not in the log (beeline-vdd3, which replaces beeline-7eru).

- **A colliding sample has a snapshot row with its id and is compared with that row only.** The snapshot's rows already carry believed ids, and a row that carries one is matched before any evidence by reference and cannot be claimed by a weaker tier. So only the suppression is removed: each colliding sample is matched by its id, and the triple, the observation link and number-and-date are never used for it. A group that resolves, a sample that joins or leaves a group, and two samples that swap numbers are recorded as the changes they are.
- **The first full pass after the release seeds the missing rows and says nothing.** A mark on the snapshot's first line, a fourth cell `colliding_by_id`, says that the pass that wrote the file wrote a row for every colliding sample. Where it is absent, or the ids are not believed, a colliding sample with no row is given one from the store as it stands, with no entries; where it is present, no row means a sample that is new, and it arrives. Taking "no row" as an arrival on the first pass would have appended about 40,000 lines saying that samples created years ago had just been made. The mark is written as found: a full pass and a baseline set it, a one-sample pass passes it through, and a refused pass writes nothing. The pass counts the samples it seeded and the boot message prints the number. What the seed gives up is any change to a colliding sample before that pass: the log does not have it. The 198 counties of 2 December are the known case, filed afterwards by `src/county-stamp-backfill.ts` (an administrator's job, run only on request, which says in each entry's reason that it was filed afterwards).
- **The rows of a colliding triple that carry no id are no longer carried forward.** Once every colliding sample has a row of its own they protect nothing, and on a pass that does not believe ids (the restart of the 2026-11-14 addendum) they were duplicated, about 1,900 rows each time. The cost is that such a pass drops whatever was pending for a colliding sample, as it matches every sample without ids and re-seeds the colliding ones; a collision that resolves in that same pass enters its remaining sample as arriving. The observation links of samples with no collector reference are still carried.
- **The reader shows a sample on a shared reference nothing filed by reference.** `sampleHistory` already withheld the older, id-less entries from a sample with none of its own entries when another sample stood on its reference. It now does so also for a sample that has entries of its own, which colliding samples now do, since such entries could be about either sample. Where a `shared_reference` line stands on the reference, deleting one of the samples does not restore the older entries to the survivor: nothing says whose they were. They can return only to a sample alone on a reference that no such line names. The pages and the exports count the samples on a reference the way the recorder does.
- **The log says which references were shared** (Peter, 2026-12-02, replacing a prefix on the collector cell). A line shaped like `ids_restart`, with the field `shared_reference`, the store, and the collector, number and date of the reference but no sample id, is filed once for each reference that two or more samples stand on: at the seed for every shared reference, and by any later pass that sees one newly shared. A reference that one sample stands on never gets one. The reader gives no sample the older entries under such a reference, and never joins a sample's first entry on it, since nothing says whose they were; an older release skips the line as an unknown field. The collector cell of an entry stays the bare reference. A colliding sample whose snapshot row has no id, in a believed and marked snapshot, arrives; only contested claims and a one-sample pass over an unbelieved file write such rows, and the next full pass gives the sample its row. An authored edit to a colliding sample made before the first successful full pass is lost to the seed, which takes the sample's state as it stands.
- **This release is not rolled back past.** An older release reads a four-cell first line as a header it does not know and re-baselines the snapshot, losing the changes made since, the same cost as each earlier change to the header (Peter, 2026-12-02: accepted).
- **Still not recorded:** a sample whose collector no reference names. That is a separate bead.
