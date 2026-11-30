import type { Messages } from "../messages/index.js";
import type { ProgramArchive } from "../dwc-archive.js";
import { programDataHref } from "../programs.js";
import { EmptyState, LinkButton, Meta, PageHeader } from "./components/index.js";

/** The current export file, as the page describes it; null when none has been written. */
export interface ExportFile {
  writtenAt: Date;
  bytes: number;
}

/**
 * Admin-gated like /jobs, since what it links to carries names and true
 * coordinates. Data is handled program by program (Peter, 2026-11-30,
 * beeline-xazg), so what belongs to one program is on that program's Data tab
 * (beeline-q8di), open to its leads as well as to admins: its occurrences
 * file in the legacy system's format (beeline-6q8), its old Beeline records
 * held back and changed, its licence and privacy policy, its nightly Darwin
 * Core archives and its files for Ecdysis. This page lists each program with
 * the link to its tab, keeps the one file that spans every program, and links
 * the pages for old Beeline records that belong to no program.
 */
export function Exports({ m, occurrences, programs }: { m: Messages; occurrences: ExportFile | null; programs: ProgramArchive[] }) {
  const e = m.exports;
  return (
    <>
      <PageHeader title={e.heading} lede={e.intro} />
      <h2>{e.programsHeading}</h2>
      <p>{e.programsIntro}</p>
      <ul>
        {programs.map((p) => (
          <li>
            <a href={programDataHref(p.code)}>{e.programData(p.name)}</a>
          </li>
        ))}
      </ul>
      <h2>{e.occurrences}</h2>
      <Meta block>{e.occurrencesNote}</Meta>
      {occurrences === null ? (
        <EmptyState>{e.missing}</EmptyState>
      ) : (
        <p>
          <Meta>
            {e.written(m.format.dateTime(occurrences.writtenAt))} · {e.size((occurrences.bytes / 1e6).toFixed(0))}
          </Meta>{" "}
          <LinkButton href="/exports/occurrences.csv">{e.download}</LinkButton>
        </p>
      )}
      <h2>{e.noProgramHeading}</h2>
      <p>
        <a href="/exports/changes">{m.legacyChanges.linkFromExports}</a>
        <br />
        <a href="/exports/held-back">{m.heldBack.linkFromExports}</a>
      </p>
    </>
  );
}
