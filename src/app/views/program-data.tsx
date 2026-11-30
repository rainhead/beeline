import type { Child } from "hono/jsx";
import type { Messages } from "../messages/index.js";
import { describeScope, type EcdysisCollection } from "../../fetch-ecdysis.js";
import {
  archiveHref,
  associationsHref,
  beingWritten,
  checkHref,
  idsOf,
  INCLUDE_NONE,
  UPLOAD_CONSTANTS,
  type DownloadView,
  type EcdysisCheck,
  type UploadState,
  type UploadYear,
  readsWholeCollection,
  yearAssociationsHref,
} from "../ecdysis-upload.js";
import { EMPTY_QUERY, listingHref } from "../listings.js";
import { programDataHref, type ProgramDataAccess } from "../programs.js";
import { sharedLicense, type AllYearsEntry, type ArchiveEntry, type ArchiveManifest, type ChecklistEntry } from "../program-archives.js";
import { governanceFor, LICENSES, type LicenseId, type ProgramGovernance } from "../../program-governance.js";
import type { ExportFile } from "./exports.js";
import { Absent, Button, Callout, DataTable, EmptyState, LinkButton, Meta, PageHeader, Step, Steps } from "./components/index.js";

/** The program's collection in Ecdysis, and what can be made for it, or why nothing can. */
export interface EcdysisUploadSection {
  collection: EcdysisCollection;
  state: UploadState;
  /** The finished downloads to list, whatever the state of the read (`downloadViewsOf`). */
  downloads: DownloadView[];
  /** Whether Ecdysis is being checked, or how the last check ended; null before any. */
  check: EcdysisCheck;
  /** The years with labelled specimens, newest first, each with a host plant associations file of its own; empty where the collection is not read whole. */
  associationYears: Array<{ year: number; specimens: number }>;
  /** Set when pressing the button started nothing because another job was running. */
  busy: boolean;
  /** Set when pressing the button started nothing because Ecdysis was checked a few minutes ago. */
  recent: boolean;
}

/** What the page knows about the program's nightly archives. */
export interface ProgramArchives {
  /** The program's ground: null where it has none, which has no archive. */
  scope: string | null;
  /** Null before the first night that wrote archives. */
  manifest: ArchiveManifest | null;
}

/**
 * A program's Data tab (beeline-q8di): the files that leave Beeline for it.
 * For the program's leads and for admins, since the files hold collectors'
 * names and true coordinates (`programDataAccess` states who and why). In
 * order: the licence and privacy policy the program has settled; the upload
 * to Ecdysis, where the program has a collection there, which is what a
 * person acts on; then the nightly Darwin Core archives, which are for
 * reference.
 *
 * The licence and policy read the decisions as they stand now, not as the
 * night's run found them, so a decision merged today shows at once. The file
 * beside them states the licence of the night it was written, so where the
 * two differ the row says which licence the file carries until it is
 * rewritten.
 */
export function ProgramData({
  m,
  program,
  tabs,
  archives,
  governance,
  ecdysis,
  occurrences,
}: {
  m: Messages;
  program: ProgramDataAccess;
  /** The program page's tab bar, drawn above the heading's content. */
  tabs: Child;
  archives: ProgramArchives;
  governance: ProgramGovernance;
  ecdysis: EcdysisUploadSection | null;
  /** This program's occurrences files in the legacy system's format, by year; empty before a night has written them. */
  occurrences: Map<number, ExportFile>;
}) {
  const d = m.programData;
  const entries = archives.manifest?.entries.filter((a) => a.program === program.code) ?? [];
  return (
    <>
      <PageHeader title={d.title(program.name)} lede={d.intro} />
      {tabs}
      <Licences m={m} code={program.code} entries={entries} governance={governance} />
      <OldBeelineFiles m={m} program={program} />
      <FilesByYear m={m} program={program} ecdysis={ecdysis} archives={archives} entries={entries} governance={governance} occurrences={occurrences} />
      {ecdysis !== null && (offersUpload(ecdysis.collection) || readsWholeCollection(ecdysis.collection)) && (
        <Instructions m={m} upload={offersUpload(ecdysis.collection)} associations={readsWholeCollection(ecdysis.collection)} />
      )}
    </>
  );
}

/** A refusal shown at the address of a request that was refused: the sentence, and the way back to the tab. */
export function ProgramDataRefusal({ m, code, text }: { m: Messages; code: string; text: string }) {
  return (
    <>
      <PageHeader title={m.programData.refusedHeading} />
      <Callout tone="warning">{text}</Callout>
      <p>
        <a href={programDataHref(code)}>{m.programData.backToTab}</a>
      </p>
    </>
  );
}

/** Where a program's archive file is downloaded from. */
const dwcaHref = (code: string, file: string) => `${programDataHref(code)}/dwca/${file}`;

/** The licence and privacy policy of each year that has an archive, as the program has settled them so far. */
function Licences({ m, code, entries, governance }: { m: Messages; code: string; entries: ArchiveEntry[]; governance: ProgramGovernance }) {
  const d = m.programData;
  return (
    <>
      <h2>{d.licencesHeading}</h2>
      {entries.length === 0 ? (
        <EmptyState>{d.licencesNone}</EmptyState>
      ) : (
        <DataTable columns={[d.colYear, d.colLicense, d.colPolicy]}>
          {[...entries]
            .sort((a, b) => b.year - a.year)
            .map((entry) => {
              const { license, policy } = governanceFor(governance, code, entry.year);
              return (
                <tr>
                  <td>{entry.year}</td>
                  <td>
                    {license === null ? <Absent label={d.noLicense} spelled /> : <a href={LICENSES[license.license].url}>{LICENSES[license.license].name}</a>}
                  </td>
                  <td>
                    {policy === null ? (
                      <Absent label={d.noPolicy} spelled />
                    ) : policy.url === "" ? (
                      d.policyNoPage
                    ) : (
                      <a href={policy.url}>{d.policyLink}</a>
                    )}
                  </td>
                </tr>
              );
            })}
        </DataTable>
      )}
    </>
  );
}

/** Whether Ecdysis is being checked, or how the last check ended; with the one thing to do about a refusal to start. */
function CheckState({ m, check, busy, recent }: { m: Messages; check: EcdysisCheck; busy: boolean; recent: boolean }) {
  const c = m.programData.ecdysis.check;
  if (recent && check?.state === "finished") return <Callout tone="warning">{c.recent(m.format.dateTime(check.at))}</Callout>;
  if (busy) return <Callout tone="warning">{c.busy}</Callout>;
  if (check === null) return null;
  if (check.state === "running") return <Meta block>{c.running}</Meta>;
  if (check.state === "failed") return <Callout tone="warning">{c.failed(m.format.dateTime(check.at))}</Callout>;
  return <Meta block>{c.finished(m.format.dateTime(check.at))}</Meta>;
}

/**
 * Every file the tab offers, by year (beeline-8dx9.28): one row for each year
 * that has any, newest first, and in it each download available for that year,
 * all drawn as the same kind of button, side by side: the specimens file for
 * Ecdysis (a POST, so its button belongs to the one form above the table, which
 * holds the choices about hidden locations), the host plant associations file
 * and the nightly Darwin Core archive. A file that is not available for a year
 * is absent from its row, or says why where the page already had a reason.
 * Above the table, once: the collection, how fresh the last check of Ecdysis
 * is, the button to check again, and the choices that apply to every specimens
 * file. Below it: what was left out, the files for every year together, and
 * the files already made. The instructions are further down (`Instructions`).
 */
/**
 * The program's pages about its old Beeline records (beeline-xazg). Its occurrences files, in the legacy system's
 * format, are one for each year and so are a column of the files by year, not here.
 */
function OldBeelineFiles({ m, program }: { m: Messages; program: ProgramDataAccess }) {
  const d = m.programData;
  const base = programDataHref(program.code);
  return (
    <>
      <h2>{d.legacyHeading}</h2>
      <p>{d.legacyIntro}</p>
      <p>
        <a href={`${base}/changes`}>{d.legacyChangesLink}</a>
        <br />
        <a href={`${base}/held-back`}>{d.legacyHeldBackLink}</a>
      </p>
    </>
  );
}

function FilesByYear({
  m,
  program,
  ecdysis,
  archives,
  entries,
  governance,
  occurrences,
}: {
  m: Messages;
  program: ProgramDataAccess;
  ecdysis: EcdysisUploadSection | null;
  archives: ProgramArchives;
  entries: ArchiveEntry[];
  governance: ProgramGovernance;
  occurrences: Map<number, ExportFile>;
}) {
  const d = m.programData;
  const e = d.ecdysis;
  // The specimens file is offered to no collection today (Peter, 2026-11-30), and everything about it hides with it.
  const upload = ecdysis !== null && offersUpload(ecdysis.collection);
  // Yearly associations files exist only for a collection Beeline reads whole; Washington is read as a dataset.
  const withAssociations = ecdysis !== null && readsWholeCollection(ecdysis.collection);
  // The nightly archives are for admins only (Peter, 2026-11-30).
  const showArchives = program.admin;
  const state = upload ? (ecdysis?.state ?? null) : null;
  const planYears = new Map((state?.ok ? state.plan.years : []).map((y) => [y.year, y] as const));
  const associations = new Map((ecdysis?.associationYears ?? []).map((y) => [y.year, y.specimens] as const));
  const archiveByYear = new Map(entries.map((a) => [a.year, a] as const));
  const archivesHere = showArchives && archives.manifest !== null && archives.scope !== null;
  const years = [...new Set([...planYears.keys(), ...associations.keys(), ...occurrences.keys(), ...(archivesHere ? archiveByYear.keys() : [])])].sort((a, b) => b - a);
  const archiveOpen = state?.ok === true && state.blocking === null;
  const offered = [...planYears.values()].filter((y) => y.offered && y.eligible.length > 0);
  const anyTaxon = offered.some((y) => y.taxonObscured > 0);
  const anyObserver = offered.some((y) => y.observerObscured > 0);
  const left = offered.flatMap((y) =>
    [
      y.taxonObscured > 0 && e.leftOutTaxon(y.taxonObscured),
      y.observerObscured > 0 && e.leftOutObserver(y.observerObscured),
      y.labelNotDigits > 0 && e.leftOutNotDigits(y.labelNotDigits),
      y.dispositionHeld > 0 && e.leftOutDisposition(y.dispositionHeld),
      y.unusable > 0 && e.leftOutUnusable(y.unusable),
      y.geoprivacyStale > 0 && e.leftOutStale(y.geoprivacyStale),
    ]
      .filter((line): line is string => line !== false)
      .map((line) => e.leftOutLine(y.year, line)),
  );
  const columns = [d.colYear, ...(upload ? [e.colSpecimensFile] : []), ...(withAssociations ? [e.colAssociationsFile] : []), d.colOccurrences, ...(showArchives ? [d.colArchive] : [])];
  const allYears = archivesHere ? archives.manifest!.allYears?.find((a) => a.program === program.code) ?? null : null;
  const checklist = archivesHere ? archives.manifest!.checklists?.find((c) => c.program === program.code) ?? null : null;
  return (
    <>
      <h2>{d.filesHeading}</h2>
      <p>{d.filesIntro({ upload, associations: withAssociations, archives: showArchives, occurrences: occurrences.size > 0 })}</p>
      {upload && ecdysis !== null && state !== null && (
        <>
          <h3>{e.heading}</h3>
          <h4>{e.collection(describeScope(ecdysis.collection))}</h4>
          <Meta block>{e.uploadInto(ecdysis.collection.catalogPrefix)}</Meta>
          {!state.ok ? (
            <Callout tone="warning">
              {state.reason === "stale"
                ? e.refused.stale(m.format.dateTime(state.readAt))
                : state.reason === "dataset"
                  ? e.refused.dataset(describeScope(ecdysis.collection))
                  : e.refused[state.reason]}
            </Callout>
          ) : (
            <>
              <Meta block>{e.readOn(m.format.dateTime(state.plan.readAt))}</Meta>
              {state.blocking !== null && (
                <Callout tone="warning">
                  {beingWritten(state.blocking)
                    ? e.beingWritten
                    : e.downloaded(
                        state.blocking.by,
                        m.format.dateTime(state.blocking.startedAt),
                        state.blocking.year,
                        state.blocking.specimens ?? state.blocking.planned,
                        state.blocking.completedAt !== null,
                      )}
                </Callout>
              )}
            </>
          )}
          <form method="post" action={checkHref(ecdysis.collection)}>
            <Button variant="tonal">{e.readNowButton}</Button>
          </form>
          <CheckState m={m} check={ecdysis.check} busy={ecdysis.busy} recent={ecdysis.recent} />
          {/* The specimens files' choices, once, for every year's button below, which names this form. */}
          <form id={SPECIMENS_FORM} method="post">
            {archiveOpen && (anyTaxon || anyObserver) && (
              <fieldset>
                <legend>{e.choiceLegend}</legend>
                {anyTaxon && (
                  <label>
                    <input type="checkbox" name="includeTaxonObscured" value="1" /> {e.includeTaxon}
                  </label>
                )}
                {anyObserver && (
                  <label>
                    <input type="checkbox" name="includeObserverObscured" value="1" /> {e.includeObserver}
                  </label>
                )}
                <Meta block>{e.choiceWarning}</Meta>
              </fieldset>
            )}
          </form>
        </>
      )}
      {years.length === 0 ? (
        <EmptyState>{upload && state?.ok ? e.nothing : !showArchives ? e.yearAssociations.none : archives.scope === null ? d.archiveNone(program.code) : archives.manifest === null ? d.archivesMissing : d.noSpecimens}</EmptyState>
      ) : (
        <DataTable columns={columns}>
          {years.map((year) => {
            const py = planYears.get(year);
            const entry = archiveByYear.get(year);
            const holds = associations.get(year);
            return (
              <tr>
                <td>{year}</td>
                {upload && ecdysis !== null && (
                  <td>
                    {py === undefined ? null : !py.offered ? (
                      <>
                        <a href={listingHref("/specimens", { ...EMPTY_QUERY, scope: ecdysis.collection.program, year, ecdysis: "not", labels: "printed" })}>
                          {e.notOfferedYear.count(py.eligible.length)}
                        </a>
                        {e.notOfferedYear.rest(py.eligible.length, m.format.list((UPLOAD_CONSTANTS[ecdysis.collection.program]?.years ?? []).map(String)))}
                      </>
                    ) : (
                      <>
                        {archiveOpen && py.eligible.length > 0 && (
                          <Button variant="tonal" form={SPECIMENS_FORM} formaction={archiveHref(ecdysis.collection, year)}>
                            {e.downloadArchive}
                          </Button>
                        )}
                        <Meta block>{e.readyCount(idsOf(py, INCLUDE_NONE).length)}</Meta>
                        {archiveOpen && py.eligible.length > 0 && idsOf(py, INCLUDE_NONE).length === 0 && <Meta block>{e.choiceNeeded}</Meta>}
                      </>
                    )}
                  </td>
                )}
                {withAssociations && ecdysis !== null && (
                  <td>
                    {holds !== undefined && (
                      <>
                        <a href={yearAssociationsHref(ecdysis.collection, year)} aria-label={e.yearAssociations.downloadLabel(year)}>
                          {e.yearAssociations.download}
                        </a>
                        <Meta block>{e.yearAssociations.count(holds)}</Meta>
                      </>
                    )}
                  </td>
                )}
                <td>
                  {occurrences.get(year) !== undefined && (
                    <a href={`${programDataHref(program.code)}/occurrences/${year}.csv`} aria-label={d.occurrencesLabel(program.name, year)}>
                      {d.downloadSized(fileSize(occurrences.get(year)!.bytes))}
                    </a>
                  )}
                </td>
                {showArchives && (
                <td>
                  {archivesHere && entry !== undefined && (
                    <>
                      <a href={dwcaHref(program.code, entry.file)} aria-label={d.archiveDownload(program.name, year)}>
                        {d.downloadSized(fileSize(entry.bytes))}
                      </a>
                      <Meta block>{d.specimenCount(entry.specimens)}</Meta>
                      {/* The licence column reads the decisions as they stand; the file states the licence of the night it was written. */}
                      {entry.license !== (governanceFor(governance, entry.program, entry.year).license?.license ?? null) && (
                        <Meta block>{entry.license === null ? d.archiveLicenseNone : d.archiveLicenseWas(LICENSES[entry.license].name)}</Meta>
                      )}
                    </>
                  )}
                </td>
                )}
              </tr>
            );
          })}
        </DataTable>
      )}
      {state?.ok && state.plan.unspelled.length > 0 && <Meta block>{e.unspelled(state.plan.unspelled.join(", "))}</Meta>}
      {left.length > 0 && (
        <>
          <h4>{e.leftOut}</h4>
          <ul>
            {left.map((line) => (
              <li>{line}</li>
            ))}
          </ul>
        </>
      )}
      {checklist !== null && (
        <p>
          {d.checklist(checklist.taxa)}{" "}
          <a href={dwcaHref(program.code, checklist.file)} aria-label={d.checklistDownload(program.name)}>
            {d.downloadSized(fileSize(checklist.bytes))}
          </a>
        </p>
      )}
      {allYears !== null && (
        <AllYears m={m} code={program.code} entry={allYears} name={program.name} license={sharedLicense(governance, program.code, entries.map((a) => a.year))} />
      )}
      {showArchives && <Callout tone="warning">{d.archivesCaution(upload)}</Callout>}
      {upload && ecdysis !== null && ecdysis.downloads.length > 0 && (
        <>
          <h3>{e.downloadsHeading}</h3>
          <Meta block>{e.downloadsNote}</Meta>
          <ul>
            {ecdysis.downloads.map((dl) => (
              <li>
                {e.downloadItem(
                  dl.by,
                  m.format.dateTime(dl.startedAt),
                  dl.year,
                  dl.specimens ?? dl.planned,
                  dl.notKnown,
                  dl.established,
                  dl.completedAt !== null ? "prepared" : beingWritten(dl) ? "preparing" : "unfinished",
                )}{" "}
                {e.downloadChoice(dl.include.taxonObscured, dl.include.observerObscured)}{" "}
                {dl.completedAt !== null && (
                  <a href={associationsHref(ecdysis.collection, dl.id)} aria-label={e.associationsDownload(dl.year)}>
                    {e.downloadAssociations}
                  </a>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

/** Whether any year of the collection is offered a specimens file (`UPLOAD_CONSTANTS`). */
const offersUpload = (collection: EcdysisCollection): boolean => (UPLOAD_CONSTANTS[collection.program]?.years.length ?? 0) > 0;

/** The id of the one form that holds the choices every specimens file's button submits. */
const SPECIMENS_FORM = "ecdysis-specimens";

/** How to load each Ecdysis file, below the list of files: the specimens file's steps and the associations file's. */
function Instructions({ m, upload, associations }: { m: Messages; upload: boolean; associations: boolean }) {
  const e = m.programData.ecdysis;
  return (
    <>
      <h2>{e.instructionsHeading}</h2>
      {upload && (
        <>
      <h3>{e.specimensInstructionsHeading}</h3>
      <p>{e.intro}</p>
      <Steps note={e.steps.localities}>
        <Step>{e.steps.readNow}</Step>
        <Step>{e.steps.download}</Step>
        <Step>{e.steps.collection}</Step>
        <Step>{e.steps.uploadPage}</Step>
        <Step>{e.steps.importChecks}</Step>
        <Step>{e.steps.report}</Step>
        <Step>{e.steps.associations}</Step>
        <Step>{e.steps.extendedImport}</Step>
        <Step>{e.steps.hasHost}</Step>
        <Step>{e.steps.readAgain}</Step>
      </Steps>
        </>
      )}
      {associations && (
        <>
          <h3>{e.yearAssociations.heading}</h3>
          <p>{e.yearAssociations.intro}</p>
          <Steps>
            <Step>{e.yearAssociations.steps.download}</Step>
            <Step>{e.yearAssociations.steps.extendedImport}</Step>
            <Step>{e.yearAssociations.steps.hasHost}</Step>
            <Step>{e.yearAssociations.steps.again}</Step>
          </Steps>
        </>
      )}
    </>
  );
}

/** A file's size the way a person reads it: kilobytes until it is a megabyte. */
const fileSize = (bytes: number) =>
  bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`;

/**
 * A program's archive of every year (beeline-9bnm), above its years. The
 * licence is read from the decisions as they stand, as the years' column is,
 * and the file's own is said where the two differ.
 */
function AllYears({ m, code, entry, name, license }: { m: Messages; code: string; entry: AllYearsEntry; name: string; license: LicenseId | null }) {
  const d = m.programData;
  // The notice is a paragraph of its own, so it follows the download's paragraph and is not inside it.
  return (
    <>
      <p>
        {d.allYears(entry.specimens, entry.firstYear, entry.lastYear)} {license === null ? d.allYearsNoLicense : d.allYearsLicense(LICENSES[license].name)}{" "}
        <a href={dwcaHref(code, entry.file)} aria-label={d.allYearsDownload(name)}>
          {d.downloadSized(fileSize(entry.bytes))}
        </a>
      </p>
      {entry.license !== license && (
        <Meta block>
          {entry.license === null
            ? d.archiveLicenseNone
            : license === null
              ? d.allYearsLicenseDropped(LICENSES[entry.license].name)
              : d.archiveLicenseWas(LICENSES[entry.license].name)}
        </Meta>
      )}
    </>
  );
}
