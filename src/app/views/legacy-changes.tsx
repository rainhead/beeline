import type { Messages } from "../messages/index.js";
import {
  CATEGORIES,
  LINES,
  lineProgramFile,
  lineUnownedFile,
  OUTCOME_WORDS,
  type ChangeExample,
  type ChangesSummary,
  type LineSummary,
} from "../../legacy-changes.js";
import { RECORD_COLUMN } from "../../legacy-export-rulings.js";
import { describePrograms } from "../../legacy-program.js";
import { programDataHref, type ProgramDataAccess } from "../programs.js";
import { Absent, DataTable, EmptyState, Meta, PageHeader } from "./components/index.js";

/**
 * What new Beeline changed in the old Beeline's records, line by line, for
 * Lincoln Best (beeline-eznn, src/legacy-changes.ts). Admin-gated like
 * /exports, which links here: the examples carry collectors' names.
 *
 * Shown twice (beeline-xazg): on a program's Data tab for that program's
 * records, and for staff on /exports for the records no program owns. The
 * caller cuts the summary to the programs the page may show (`summaryFor`).
 *
 * Read from the summary the legacy-changes job writes each night, never
 * worked out on request. A contents table first, each line's counts in a
 * column for each program, then each heading's lines with what was done,
 * the outcome, a few records, and the line's download.
 */
export function LegacyChangesPage({ m, summary, program }: { m: Messages; summary: ChangesSummary | null; program?: ProgramDataAccess }) {
  const c = m.legacyChanges;
  const heading = program === undefined ? c.heading : c.programHeading(program.name);
  const back = program === undefined ? { href: "/exports", label: c.backToExports } : { href: programDataHref(program.code), label: c.backToData };
  if (summary === null) {
    return (
      <>
        <PageHeader title={heading} lede={c.intro} />
        <p>
          <a href={back.href}>{back.label}</a>
        </p>
        <EmptyState>{c.missing}</EmptyState>
      </>
    );
  }
  const byLine = new Map(summary.lines.map((l) => [l.line, l]));
  const sections = CATEGORIES.map((cat) => ({
    cat,
    lines: LINES.filter((l) => l.category === cat.id && byLine.has(l.id)).map((l) => ({ def: l, sum: byLine.get(l.id)! })),
  })).filter((s) => s.lines.length > 0);
  return (
    <>
      <PageHeader title={heading} lede={c.intro} />
      <p>
        <a href={back.href}>{back.label}</a>
      </p>
      {program === undefined && <Meta block>{c.unownedNote}</Meta>}
      <Meta block>
        {c.written(m.format.dateTime(new Date(summary.writtenAt)), m.format.dateTime(new Date(summary.exportWrittenAt)))}{" "}
        {c.matched(
          Object.values(summary.matched).reduce((t, x) => t + x, 0),
          describePrograms(summary.matched, summary.programs),
        )}{" "}
        {c.duplicated(summary.duplicated)}
      </Meta>
      <h2>{c.contents}</h2>
      {/* Children form: a heading row spans the table, which a column cannot say. */}
      <DataTable columns={[c.colLine, ...summary.programs.map((label) => ({ label, align: "number" as const }))]}>
        {sections.map((s) => (
          <>
            <tr>
              <th colspan={summary.programs.length + 1} scope="colgroup">
                {s.cat.title}
              </th>
            </tr>
            {s.lines.map(({ def, sum }) => (
              <tr>
                <td>
                  <a href={`#${def.id}`}>{def.title}</a>
                </td>
                {summary.programs.map((p) => (
                  <td class="align-number">{m.format.number(sum.records[p] ?? 0)}</td>
                ))}
              </tr>
            ))}
          </>
        ))}
      </DataTable>
      <Meta block>{c.countsNote}</Meta>
      {sections.map((s) => (
        <section>
          <h2>{s.cat.title}</h2>
          <p>{s.cat.intro}</p>
          {s.lines.map(({ def, sum }) => (
            <Line m={m} id={def.id} title={def.title} did={def.did} sum={sum} programs={summary.programs} generation={summary.generation} download={def.download} csvLabel={def.csv?.label} program={program} />
          ))}
        </section>
      ))}
    </>
  );
}

/** One line. Its download names the night's folder, so it is the night this page shows even after a later night is written. */
function Line({
  m,
  id,
  title,
  did,
  sum,
  programs,
  generation,
  download,
  csvLabel,
  program,
}: {
  m: Messages;
  id: string;
  title: string;
  did: string;
  sum: LineSummary;
  programs: string[];
  generation: string;
  /** A download kept elsewhere in place of the line's own, or null for none (ChangeLine.download). */
  download: { href: string; label: string } | null | undefined;
  /** What the line's own download's button says, where it is not a value against a value (ChangeLine.csv). */
  csvLabel: string | undefined;
  /** Set on a program's own page, whose downloads are that program's rows only. */
  program: ProgramDataAccess | undefined;
}) {
  const c = m.legacyChanges;
  const own = program === undefined ? undefined : sum.programFiles?.[program.label];
  return (
    <article id={id}>
      <h3>{title}</h3>
      <p>{did}</p>
      {id === "held_back" && (
        <p>
          <a href={program === undefined ? "/exports/held-back" : `${programDataHref(program.code)}/held-back`}>{c.heldBackLink}</a>
        </p>
      )}
      <p>
        <Meta>
          {c.records(describePrograms(sum.records, programs))} · {c.values(sum.values)}
        </Meta>
      </p>
      <p>
        <Meta>
          {c.outcome}:{" "}
          {sum.outcomes.length === 1
            ? (OUTCOME_WORDS[sum.outcomes[0]!.outcome] ?? sum.outcomes[0]!.outcome)
            : sum.outcomes
                .map((o) => `${OUTCOME_WORDS[o.outcome] ?? o.outcome} (${describePrograms(o.records, programs)})`)
                .join("; ")}
        </Meta>
      </p>
      {sum.examples.length > 0 && (
        <>
          <p>{c.examples}</p>
          <ul>
            {sum.examples.map((e) => (
              <Example m={m} example={e} />
            ))}
          </ul>
        </>
      )}
      {download !== null && (
        <p>
          {download !== undefined ? (
            <a href={program === undefined ? download.href : `${programDataHref(program.code)}/held-back.csv`}>{download.label}</a>
          ) : program === undefined ? (
            <>
              {sum.unownedBytes !== undefined && (
                <a href={`/exports/changes/${generation}/${lineUnownedFile(id)}`}>
                  {csvLabel === undefined ? c.download((sum.unownedBytes / 1e6).toFixed(1)) : c.downloadAs(csvLabel, (sum.unownedBytes / 1e6).toFixed(1))}
                </a>
              )}
              {sum.unownedBytes !== undefined && sum.file !== null && <br />}
              {sum.file !== null && <a href={`/exports/changes/${generation}/${sum.file}`}>{c.downloadEveryProgram(((sum.bytes ?? 0) / 1e6).toFixed(1))}</a>}
            </>
          ) : (
            own !== undefined && (
              <a href={`${programDataHref(program.code)}/changes/${generation}/${lineProgramFile(id, program.label)}`}>
                {csvLabel === undefined ? c.download((own / 1e6).toFixed(1)) : c.downloadAs(csvLabel, (own / 1e6).toFixed(1))}
              </a>
            )
          )}
        </p>
      )}
    </article>
  );
}

/** One record: its field number, linked to its specimen, and each value the line changed on it, old Beeline's first. */
function Example({ m, example: e }: { m: Messages; example: ChangeExample }) {
  const c = m.legacyChanges;
  const value = (v: string | null) => (v === null ? null : v === "" ? <Absent label={c.blank} /> : v);
  return (
    <li>
      {e.specimenId === null ? (
        <>
          {e.fieldNumber} <Meta>({c.noSpecimen})</Meta>
        </>
      ) : (
        <a href={`/specimens/${e.specimenId}`}>{e.fieldNumber}</a>
      )}
      <ul>
        {e.values.map((v) =>
          v.column === RECORD_COLUMN ? (
            <li>
              {v.kind === "tied_second_record" && v.new !== null && v.new !== ""
                ? c.record.tiedTo(v.new)
                : v.new === ""
                  ? c.record.onlyOld
                  : c.record.onlyNew}
              {v.kind in m.heldBack.reason && `: ${m.heldBack.reason[v.kind as keyof typeof m.heldBack.reason]}`}
            </li>
          ) : v.old === null ? (
            <li>
              <code>{v.column}</code>: {c.hiddenPoint}
            </li>
          ) : (
            <li>
              <code>{v.column}</code>: {value(v.old)}, {c.now} {value(v.new)}
            </li>
          ),
        )}
      </ul>
    </li>
  );
}
