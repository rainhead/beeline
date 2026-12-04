import type { Child } from "hono/jsx";
import type { PrintRunState } from "../../model.js";
import type { Messages } from "../messages/index.js";
import type { RunDetail, RunLabelRow, RunListRow, ScopeCounts } from "../print-runs.js";
import { sampleHref, specimenHref } from "../record.js";
import {
  Absent,
  Button,
  Callout,
  Card,
  Chip,
  DataTable,
  EmptyState,
  LinkButton,
  Meta,
  OrAbsent,
  PageHeader,
  SelectField,
  TextField,
} from "./components/index.js";

/**
 * Print runs (beeline-1kb.2): the list with its Prepare form, and one run
 * — the proofing surface and the four buttons. Staff pages, read from the
 * catalog like everything else.
 */

export const printRunHref = (id: number) => `/print-runs/${id}`;

const TONE: Record<PrintRunState, "neutral" | "success" | "warning" | "blocking"> = {
  prepared: "neutral",
  approved: "warning",
  printed: "success",
  mailed: "success",
  canceled: "blocking",
};

export function StateChip({ m, state }: { m: Messages; state: PrintRunState }) {
  return <Chip tone={TONE[state]}>{m.printRuns.state[state] ?? state}</Chip>;
}

function Scope({ m, run }: { m: Messages; run: Pick<RunListRow, "atlas_abbreviation"> }) {
  return run.atlas_abbreviation === null ? <Meta>{m.printRuns.scopeProgram}</Meta> : <>{run.atlas_abbreviation}</>;
}

/** A date the run has not reached yet is said, never left blank. */
function When({ m, at }: { m: Messages; at: Date | null }) {
  return at === null ? <Absent label={m.printRuns.notYet} /> : <>{m.format.day(at)}</>;
}

export function PrintRuns({
  m,
  runs,
  scope,
  nothingPrepared = false,
}: {
  m: Messages;
  runs: RunListRow[];
  scope: ScopeCounts;
  /** The last Prepare found nothing pending in its scope. */
  nothingPrepared?: boolean;
}) {
  const p = m.printRuns;
  const covered = scope.atlases.filter((a) => !a.own).map((a) => a.abbreviation);
  const waiting = (labels: number, samples: number, reprints: number) =>
    labels === 0 && reprints === 0 ? p.prepare.nothingWaiting : p.prepare.waiting(labels, samples, reprints);
  const options: ReadonlyArray<readonly [string, Child]> = [
    ["", `${p.prepare.program} — ${waiting(scope.program.labels, scope.program.samples, scope.program.reprints)}`],
    // Only an atlas that prints its own labels can be a run of its own; the
    // rest are the program's run, which the hint names (src/print-run.ts
    // refuses the others too, so this list is not the guard).
    ...scope.atlases
      .filter((a) => a.own)
      .map((a) => [String(a.atlas_id), `${a.name} — ${waiting(a.labels, a.samples, a.reprints)}`] as const),
  ];
  return (
    <>
      <PageHeader title={p.heading} lede={p.intro} />
      {nothingPrepared && <Callout>{p.prepare.nothingToPrepare}</Callout>}
      {scope.awaiting_place > 0 && <Callout>{p.prepare.awaitingPlace(scope.awaiting_place)}</Callout>}
      {scope.stale_elevation > 0 && <Callout>{p.prepare.staleElevation(scope.stale_elevation)}</Callout>}

      <Card>
        <h2>{p.prepare.heading}</h2>
        <form method="post" action="/print-runs" class="form-column">
          <SelectField
            id="atlas_id"
            name="atlas_id"
            label={p.prepare.scopeLabel}
            value=""
            options={options}
            hint={p.prepare.programCovers(covered)}
          />
          <Meta block>{p.prepare.hint}</Meta>
          <p class="row">
            <Button>{p.prepare.button}</Button>
          </p>
        </form>
      </Card>

      <h2>{p.title}</h2>
      {runs.length === 0 ? (
        <EmptyState>{p.none}</EmptyState>
      ) : (
        <DataTable
          rows={runs}
          columns={[
            {
              label: p.colRun,
              cell: (run) => (
                <a href={printRunHref(run.print_run_id)}>{p.run.title(run.prepared_at, run.atlas_abbreviation)}</a>
              ),
            },
            { label: p.colScope, cell: (run) => <Scope m={m} run={run} /> },
            { label: p.colState, cell: (run) => <StateChip m={m} state={run.state} /> },
            {
              label: p.colPrepared,
              align: "date",
              cell: (run) => (
                <>
                  {m.format.day(run.prepared_at)}
                  <Meta block>{run.prepared_by}</Meta>
                </>
              ),
            },
            { label: p.colLabels, align: "number", cell: (run) => m.format.number(run.label_count) },
            { label: p.colSamples, align: "number", cell: (run) => m.format.number(run.sample_count) },
            { label: p.colCollectors, align: "number", cell: (run) => m.format.number(run.collector_count) },
            { label: p.colSheets, align: "number", cell: (run) => m.format.number(run.sheet_count) },
            { label: p.colPrinted, align: "date", cell: (run) => <When m={m} at={run.printed_at} /> },
            { label: p.colMailed, align: "date", cell: (run) => <When m={m} at={run.mailed_at} /> },
          ]}
        />
      )}
    </>
  );
}

/** The one action the run's state allows next, with the note it may carry. */
function NextAction({ m, run }: { m: Messages; run: RunDetail }) {
  const r = m.printRuns.run;
  const action = printRunHref(run.print_run_id);
  const next =
    run.state === "prepared"
      ? { path: "approve", label: r.approve, hint: r.approveHint }
      : run.state === "approved"
        ? { path: "printed", label: r.markPrinted, hint: r.markPrintedHint }
        : run.state === "printed"
          ? { path: "mailed", label: r.markMailed, hint: r.markMailedHint }
          : null;
  if (next === null) {
    return (
      <Meta block>
        {run.state === "canceled" ? r.canceledAt(m.format.dateTime(run.canceled_at!), run.note) : r.done}
      </Meta>
    );
  }
  const canCancel = run.state === "prepared" || run.state === "approved";
  return (
    <>
      <form id="next-form" method="post" action={`${action}/${next.path}`} class="form-column">
        <TextField id="note" name="note" label={r.note} hint={r.noteHint} value={run.note} />
        <Meta block>{next.hint}</Meta>
      </form>
      {/* One form, two destinations: the note belongs to whichever button is
          pressed, so Cancel submits the same fields to its own action rather
          than an empty form of its own, which lost the reason typed for it. */}
      <p class="row">
        <Button form="next-form">{next.label}</Button>
        {canCancel && (
          <Button form="next-form" formaction={`${action}/cancel`} variant="outlined">
            {r.cancel}
          </Button>
        )}
      </p>
      {canCancel && <Meta block>{r.cancelHint}</Meta>}
    </>
  );
}

export function PrintRun({
  m,
  run,
  labels,
  canDownloadAddresses = false,
  heldForElevation = 0,
}: {
  m: Messages;
  run: RunDetail;
  labels: RunLabelRow[];
  /** Samples this run's Prepare left out for an elevation read at another point (beeline-trl9); shown only on the page the Prepare lands on. */
  heldForElevation?: number;
  /** Whether Beeline holds a key for Ideal Logic, which is where the addresses come from. */
  canDownloadAddresses?: boolean;
}) {
  const r = m.printRuns.run;
  const warned = labels.filter((l) => l.warnings !== null);
  return (
    <>
      <p>
        <a href="/print-runs">{r.back}</a>
      </p>
      <PageHeader
        title={r.title(run.prepared_at, run.atlas_abbreviation)}
        lede={
          <>
            {run.atlas_name === null ? r.scopeProgram : r.scopeAtlas(run.atlas_name)}{" "}
            {r.counts(run.label_count, run.sample_count, run.collector_count, run.sheet_count, run.reprint_count)}
          </>
        }
        meta={
          <>
            <StateChip m={m} state={run.state} /> {r.preparedBy(run.prepared_by, m.format.dateTime(run.prepared_at))}
          </>
        }
      />

      {heldForElevation > 0 && <Callout tone="warning">{r.heldForElevation(heldForElevation)}</Callout>}

      {/* Above the actions: the printer reads it before approving. */}
      {run.held.length > 0 && (
        <Callout tone="warning">
          {r.held(run.held.length)}
          <ul>
            {run.held.map((h) => (
              <li>
                <a href={`/samples/${h.sample_id}`}>{r.heldSample(h.collector, h.sample_number)}</a>: {h.reason}
              </li>
            ))}
          </ul>
        </Callout>
      )}
      {run.outOfDate.length > 0 && (
        <Callout tone="warning">
          {r.outOfDate(run.outOfDate.length)}
          <ul>
            {run.outOfDate.map((o) => (
              <li>
                <a href={`/samples/${o.sample_id}`}>{r.outOfDateSample(o.collector, o.sample_number, o.labels)}</a>:{" "}
                {o.changes.map((c) => r.outOfDateChange(r.outOfDateField[c.field], c.on_label, c.now)).join("; ")}
              </li>
            ))}
          </ul>
        </Callout>
      )}

      <Card>
        {/* A canceled run's labels were never printed and never will be:
            their numbers are burned and its samples are waiting again, so
            there are no sheets to offer. The table below stays, as history. */}
        {run.state !== "canceled" && (
          <p class="row">
            <LinkButton href={`${printRunHref(run.print_run_id)}/labels.pdf`} variant="tonal">
              {r.download}
            </LinkButton>
          </p>
        )}
        {/* A POST, so that nothing prefetches it: each download spends one of
            Ideal Logic's requests for the day. */}
        {run.state !== "canceled" && canDownloadAddresses && (
          <form method="post" action={`${printRunHref(run.print_run_id)}/addresses.csv`} class="row">
            <Button variant="tonal">{r.addresses.button}</Button>
            <Meta>{r.addresses.hint}</Meta>
          </form>
        )}
        <NextAction m={m} run={run} />
      </Card>

      {run.split_samples > 0 && <Callout tone="warning">{r.splitSamples(run.split_samples)}</Callout>}


      {/* Not in a card: only a table that is a direct child of the page gets
          the full-bleed width, and a card boxed this one in beside a
          full-width table of the same columns just below it (Peter,
          2026-09-18). */}
      <h2>{warned.length === 0 ? r.warningsNone : r.warnings(warned.length)}</h2>
      {warned.length > 0 && (
        <>
          <Meta block>{r.warningsIntro}</Meta>
          <LabelTable m={m} labels={warned} />
        </>
      )}

      <h2>{r.labels}</h2>
      {labels.length === 0 ? <EmptyState>{r.noLabels}</EmptyState> : <LabelTable m={m} labels={labels} />}
    </>
  );
}

/** The six strings as they will print, one row per label, in sheet order. */
function LabelTable({ m, labels }: { m: Messages; labels: RunLabelRow[] }) {
  const r = m.printRuns.run;
  return (
    <DataTable
      rows={labels}
      columns={[
        { label: r.colSheet, align: "number", cell: (l) => m.format.number(l.sheet) },
        { label: r.colCell, align: "number", cell: (l) => m.format.number(l.cell) },
        {
          label: r.colNumber,
          align: "code",
          cell: (l) => (
            <>
              <a href={specimenHref(l.specimen_id)}>{l.number_text}</a>
              {l.reprint && (
                <>
                  {" "}
                  <Chip>{r.reprint}</Chip>
                </>
              )}
              {l.sent_to !== null && <Meta block>{r.goesTo(l.sent_to)}</Meta>}
            </>
          ),
        },
        { label: r.colCollector, cell: (l) => l.collector_text },
        { label: r.colDate, align: "date", cell: (l) => l.date_text },
        { label: r.colLocation, cell: (l) => l.location_text },
        { label: r.colCoordinates, align: "code", cell: (l) => l.coordinates_text },
        { label: r.colMethod, cell: (l) => l.method_text },
        { label: r.colSample, align: "code", cell: (l) => <a href={sampleHref(l.sample_id)}>{l.sample_number}</a> },
        { label: r.colWarnings, cell: (l) => <OrAbsent value={l.warnings} label={m.absence.none} /> },
      ]}
    />
  );
}
