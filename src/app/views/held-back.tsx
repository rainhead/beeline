import { inatObservationUrl } from "../inat-link.js";
import type { Messages } from "../messages/index.js";
import type { HeldBack, HeldBackRecord } from "../held-back.js";
import { programDataHref, type ProgramDataAccess } from "../programs.js";
import { Absent, type CellColumn, DataTable, EmptyState, Meta, PageHeader } from "./components/index.js";

/**
 * The old Beeline's records new Beeline held back, and why (beeline-cel0,
 * src/app/held-back.ts). Admin-gated like /exports, which links here: the
 * records carry collectors' names and observations.
 *
 * Shown twice (beeline-xazg): on a program's Data tab for that program's
 * records, where its leads and admins may open it, and for staff on /exports
 * for the records no program owns. Both read the same page; a program's names
 * itself and holds only its own records.
 *
 * Counts first, a column for each program that has records, then each
 * program's records under a heading of its own, in field-number order.
 * Records holding nothing but a field number are one line: a row each would
 * say nothing.
 */
export function HeldBackPage({ m, heldBack, program }: { m: Messages; heldBack: HeldBack | null; program?: ProgramDataAccess }) {
  const h = m.heldBack;
  const csv = program === undefined ? "/exports/held-back.csv" : `${programDataHref(program.code)}/held-back.csv`;
  const back = program === undefined ? { href: "/exports", label: h.backToExports } : { href: programDataHref(program.code), label: h.backToData };
  return (
    <>
      <PageHeader title={program === undefined ? h.heading : h.programHeading(program.name)} lede={h.intro} />
      <p>
        <a href={back.href}>{back.label}</a>
      </p>
      {program === undefined && <Meta block>{h.unownedNote}</Meta>}
      {heldBack === null ? (
        <EmptyState>{h.noStaging}</EmptyState>
      ) : heldBack.records.length === 0 && heldBack.bare === null ? (
        <EmptyState>{h.none}</EmptyState>
      ) : (
        <>
          <p>
            <a href={csv}>{h.download}</a> <Meta>{h.downloadNote}</Meta>
          </p>
          <h2>{h.reasonsHeading}</h2>
          <DataTable
            rows={heldBack.reasons}
            columns={[
              { label: h.colReason, cell: (r) => h.reason[r.rule] },
              ...heldBack.programs.map((p) => ({
                label: p,
                align: "number" as const,
                cell: (r: (typeof heldBack.reasons)[number]) => m.format.number(r.records[p] ?? 0),
              })),
            ]}
          />
          <Meta block>{h.reasonsNote}</Meta>
          {heldBack.bare !== null && (
            <p>{h.bare(heldBack.bare.fieldNumbers, heldBack.bare.first, heldBack.bare.last, heldBack.bare.records)}</p>
          )}
          {heldBack.records.length > 0 && (
            <>
              <h2>{h.recordsHeading}</h2>
              <Meta block>{h.dateNote}</Meta>
              {/* Fragments, not sections: only a table that is a direct child
                  of the page gets the full-bleed width (main > .table-scroll). */}
              {heldBack.programs.map((program) => (
                <>
                  <h3>{program}</h3>
                  <DataTable rows={heldBack.records.filter((r) => r.program === program)} columns={recordColumns(m)} />
                </>
              ))}
            </>
          )}
        </>
      )}
    </>
  );
}

function recordColumns(m: Messages): CellColumn<HeldBackRecord>[] {
  const h = m.heldBack;
  const blank = <Absent label={h.notWritten} />;
  return [
    { label: h.colFieldNumber, align: "code", cell: (r) => (r.fieldNumber === "" ? blank : r.fieldNumber) },
    { label: h.colCollector, cell: (r) => r.collector ?? blank },
    { label: h.colSample, align: "code", cell: (r) => r.sampleNumber ?? blank },
    { label: h.colSpecimen, align: "code", cell: (r) => r.specimenNumber ?? blank },
    // A date as written in the source, so it may not be a date at all.
    { label: h.colDate, align: "date", cell: (r) => r.date ?? blank },
    {
      label: h.colIdentification,
      cell: (r) =>
        r.expert !== null ? (
          r.expert
        ) : r.volunteer !== null ? (
          <>
            {r.volunteer} <Meta>{h.volunteer}</Meta>
          </>
        ) : (
          blank
        ),
    },
    {
      label: h.colWhy,
      cell: (r) => (
        <>
          {r.rules.length === 0 ? h.noReason : r.rules.map((rule) => h.reason[rule]).join("; ")}
          {r.related !== null && (
            <Meta block>
              {h.related} <a href={`/specimens/${r.related.specimenId}`}>{r.related.fieldNumber}</a>: {r.related.remark}
            </Meta>
          )}
        </>
      ),
    },
    {
      label: h.colObservation,
      cell: (r) => (
        <>
          {r.observationId === null ? (
            blank
          ) : (
            <a href={inatObservationUrl(r.observationId)}>{r.observationId}</a>
          )}
          {r.sample !== null && (
            <Meta block>
              <a href={`/samples/${r.sample.sampleId}`}>{h.sampleLink}</a> {h.sampleCounts(r.sample.counts, r.sample.holds)}
            </Meta>
          )}
        </>
      ),
    },
  ];
}
