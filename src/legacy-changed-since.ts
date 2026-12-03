import { LEGACY_EXPORT_COLUMNS, EVENT_END, EVENT_PART } from "./legacy-export.js";

/**
 * The "changed since" download of a program's occurrences (GitHub #478), cut from the file the nightly run wrote for
 * the program (`legacyChangesPath`): its rows changed since cutover, each with the entries the history holds for it
 * and their times. This reads that file and keeps the rows whose `beelineModified` is on or after the start of the
 * day asked for (Pacific time, inclusive), then writes them with a last column `beelineChanges` in place of the
 * stored entries, listing those that are on or after that day.
 *
 * The rows are copied as the text the nightly run wrote, never read and written again, so their columns are byte for
 * byte those of the nightly file. The work is one pass over a file that holds only the rows that changed, with
 * nothing read from the store, so a request costs about what sending the file does.
 */

/** The columns the nightly run's file has after the export's own: whether the row is the program's now, and its entries. */
const HERE = LEGACY_EXPORT_COLUMNS.length;
const EVENTS = HERE + 1;
const MODIFIED = LEGACY_EXPORT_COLUMNS.indexOf("beelineModified");

/** The extra columns the nightly run's file ends with, for the one query that writes it. */
export const CHANGES_FILE_EXTRA_COLUMNS = ["beelineHere", "beelineEvents"] as const;

/** What a quoted field says, or an unquoted one. */
const unquote = (field: string): string => (field.startsWith('"') ? field.slice(1, -1).replaceAll('""', '"') : field);

/** A field as the file writes one: quoted only where it has to be. */
const cell = (text: string): string => (/[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text);

/**
 * Split a stream of CSV text into its records, each as the raw text with no line end. A record ends at a line end
 * outside quotes, which doubled quotes inside a quoted field do not disturb.
 */
async function* records(source: AsyncIterable<string>): AsyncGenerator<string> {
  let pending = "";
  let quoting = false;
  for await (const chunk of source) {
    let from = 0;
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk.charCodeAt(i);
      if (c === 34) quoting = !quoting;
      else if (c === 10 && !quoting) {
        yield pending + chunk.slice(from, i);
        pending = "";
        from = i + 1;
      }
    }
    pending += chunk.slice(from);
  }
  if (pending !== "") yield pending;
}

/** Where each field of a raw record starts, and where it ends (not counting the comma). */
function bounds(raw: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let start = 0;
  let quoting = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c === 34) quoting = !quoting;
    else if (c === 44 && !quoting) {
      out.push([start, i]);
      start = i + 1;
    }
  }
  out.push([start, raw.length]);
  return out;
}

const BOM = "﻿";

/**
 * The download's text, in pieces, from the file's text as a stream (the caller opens the file once, so its time and its
 * rows are of one file): the file's header with `beelineChanges` last, then each row changed on or after
 * `dayStart` (an instant, written as the file writes one, such as the result of `pacificDayStart`). A row that is
 * no longer the program's, because its sample's atlas moved, is kept only where an entry says it left, and then
 * lists those entries alone.
 */
export async function* changedSince(source: AsyncIterable<string>, dayStart: string): AsyncGenerator<string> {
  let header = true;
  for await (const raw of records(source)) {
    const text = header ? raw.replace(BOM, "") : raw;
    const at = bounds(text);
    if (at.length !== EVENTS + 1) throw new Error(`a row of the file has ${at.length} fields, not ${EVENTS + 1}`);
    // Everything the nightly file wrote up to the stored entries, as written.
    const shared = text.slice(0, at[HERE - 1]![1]);
    if (header) {
      header = false;
      yield `${BOM}${shared},beelineChanges\n`;
      continue;
    }
    const here = text.slice(at[HERE]![0], at[HERE]![1]) === "1";
    const modified = unquote(text.slice(at[MODIFIED]![0], at[MODIFIED]![1]));
    const entries = unquote(text.slice(at[EVENTS]![0], at[EVENTS]![1]))
      .split(EVENT_END)
      .filter((e) => e !== "")
      .map((e) => {
        const [time, left, ...words] = e.split(EVENT_PART);
        return { time: time!, left: left === "L", words: words.join(EVENT_PART) };
      })
      .filter((e) => e.time >= dayStart);
    // Whole seconds on purpose: the day starts on a whole second, and `modified` is written to the second.
    if (here ? modified < dayStart : !entries.some((e) => e.left)) continue;
    const listed = here ? entries : entries.filter((e) => e.left);
    yield `${shared},${cell(listed.map((e) => e.words).join("; "))}\n`;
  }
}
