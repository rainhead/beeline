import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { InatClient } from "../src/app/auth.js";
import { en } from "../src/app/messages/en.js";
import { createApp } from "../src/app/server.js";
import { parseCsv } from "../src/corrections.js";
import { EVENT_END, EVENT_PART, LEGACY_EXPORT_COLUMNS, legacyChangesPath, legacyExportPath, legacyProgramExportPath, writeLegacyExport } from "../src/legacy-export.js";
import { changedSince } from "../src/legacy-changed-since.js";
import { CHANGES_FROM_DAY, pacificDayStart, parseDay } from "../src/legacy-export-history.js";
import { formatSampleChanges, STORE_IDENTITY_SQL, type SampleChange } from "../src/sample-change.js";
import { COPIED_COLUMNS } from "../src/legacy-copy.js";
import { CURRENT_SEASON, rows, scratchPaths } from "./helpers.js";
import { fixture } from "./ecdysis-upload-fixture.js";

/**
 * The date of a row's last change and the "changed since" download of a program's occurrences (GitHub #478).
 * Times are written a day after cutover or later, since the download reads nothing before it.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};
const LOG_HEADER = "at,collector,sample_number,date_start,field,old_value,new_value,author,source,reason,store,sample_id";

async function setup() {
  const f = await fixture();
  const person = async (name: string) => ((await rows(f.conn, `INSERT INTO person (display_name) VALUES ('${name}') RETURNING entity_id`)) as [[number]])[0][0];
  const lead = await person("Lena Lead");
  await f.conn.run(`INSERT INTO program_lead (program_id, person_id) VALUES ((SELECT entity_id FROM program WHERE code = 'BC'), ${lead})`);
  const identity = String(((await rows(f.conn, STORE_IDENTITY_SQL)) as [[string]])[0][0]);
  const logPath = join(f.dir, "sample-change.csv");
  /** Write the sample change log: one entry per call's row, filed under the sample's id as the log does from 15 November 2026. */
  const writeLog = async (entries: Array<{ sample: number; at: string; field: SampleChange["field"]; from: string; to: string; author?: string; source?: SampleChange["source"]; reason?: string }>) => {
    const log = entries.map((e) => ({
      at: e.at, collector: "name:Casey Collector", sample_number: "S1", date_start: "2026-07-14", field: e.field, old_value: e.from, new_value: e.to,
      author: e.author ?? "", source: e.source ?? "observation_promotion", reason: e.reason ?? "", store: identity, sample_id: String(e.sample),
    })) satisfies SampleChange[];
    await writeFile(logPath, `${LOG_HEADER}\n${formatSampleChanges(log)}\n`);
  };
  /** The same, filed the way entries were before 15 November 2026: under the sample's reference, with no store or id. */
  const writeOlderLog = async (entries: Array<{ at: string; field: SampleChange["field"]; from: string; to: string; collector?: string; number: string; date: string }>) => {
    const log = entries.map((e) => ({
      at: e.at, collector: e.collector ?? "name:Casey Collector", sample_number: e.number, date_start: e.date, field: e.field, old_value: e.from, new_value: e.to,
      author: "", source: "legacy_promotion", reason: "", store: "", sample_id: "",
    })) satisfies SampleChange[];
    // The log's first ten cells only, as the file was written then.
    await writeFile(logPath, `${LOG_HEADER.split(",").slice(0, 10).join(",")}\n${formatSampleChanges(log).split("\n").map((l) => l.split(",").slice(0, 10).join(",")).join("\n")}\n`);
  };
  const night = () => writeLegacyExport(f.conn, legacyExportPath(f.dir), { byProgramYear: true, sampleChangesPath: logPath });
  /** The nightly file's rows, by field number, each as an object of its columns. */
  const nightly = async (path = legacyExportPath(f.dir)) => {
    const [header, ...records] = parseCsv((await readFile(path, "utf8")).replace(/^﻿/, "")).filter((r) => !(r.length === 1 && r[0] === ""));
    return new Map(records.map((r) => [r[header!.indexOf("fieldNumber")]!, Object.fromEntries(header!.map((h, i) => [h, r[i]!]))]));
  };
  const appFor = async (personId: number) =>
    createApp({
      ...(await scratchPaths()),
      ecdysisDir: f.dir,
      db: f.db,
      config: { environment: "sandbox" as const, origin: "http://localhost:3054", exportsDir: f.dir },
      inat: unusedInat,
      resolveSession: async () => ({ personId, login: "someone", iconUrl: null }),
    });
  /** Make a specimen's own times old, so only what a test adds counts. */
  const age = (specimen: number) => f.conn.run(`UPDATE specimen SET created_at = TIMESTAMPTZ '2026-01-05 00:00:00+00' WHERE entity_id = ${specimen}`);
  // Every specimen is made on a fixed day, as docs/agents/testing.md asks of a dated fixture, so no test depends on the
  // day it runs: a test that needs another day sets created_at itself after making the specimen.
  const made = f.specimen;
  f.specimen = async (spec) => {
    const specimen = await made(spec);
    await age(specimen.id);
    return specimen;
  };
  return { f, lead, writeLog, writeOlderLog, night, nightly, appFor, age, logPath };
}

describe("beelineModified, the last column of the occurrences file", () => {
  it("is the latest of the specimen's making, determinations (not Ecdysis's), disposition, label printing and sample history", async () => {
    const { f, night, nightly, age, writeLog } = await setup();
    const a = await f.specimen({ field: "BC000001" });
    const b = await f.specimen({ field: "BC000002" });
    const c = await f.specimen({ field: "BC000003" });
    const d = await f.specimen({ field: "BC000004" });
    for (const x of [a, b, c, d]) await age(x.id);
    // a: nothing since its making.
    // b: an Ecdysis identification, which never counts toward the time, however late Beeline loaded it.
    await f.conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification, recorded_at)
       VALUES (${b.id}, (SELECT entity_id FROM animal WHERE scientific_name = 'Bombus mixtus'), true, 'ecdysis_import', 'Bombus mixtus', TIMESTAMPTZ '2026-03-01 00:00:00+00')`,
    );
    await f.conn.run(
      `INSERT INTO ecdysis_identification (record_id, determination_id, loaded_at)
       SELECT 'r1', max(entity_id), TIMESTAMPTZ '2026-12-01 09:30:00+00' FROM determination WHERE specimen_id = ${b.id}`,
    );
    // c: a disposition stated in November, and a sample entry for the observation, which does not count, and one for the locality, which does.
    await f.conn.run(
      `INSERT INTO specimen_disposition (specimen_id, disposition, remarks, stated_by, stated_on, source, recorded_at)
       VALUES (${c.id}, 'missing', 'No pin', 'Ada', DATE '2026-11-10', 'inventory', TIMESTAMPTZ '2026-11-10 12:00:00+00')`,
    );
    await writeLog([
      { sample: c.sample, at: "2026-11-20T10:00:00.250Z", field: "locality", from: "Old", to: "New" },
      { sample: c.sample, at: "2026-12-05T10:00:00.000Z", field: "observation", from: "1", to: "2" },
      // d: a count the file does not show.
      { sample: d.sample, at: "2026-12-06T10:00:00.000Z", field: "specimen_count", from: "1", to: "2" },
    ]);
    await night();
    const rowsOf = await nightly();
    expect(rowsOf.get("BC000001")!.beelineModified).toBe("2026-01-05T00:00:00Z");
    expect(rowsOf.get("BC000002")!.beelineModified).toBe("2026-01-05T00:00:00Z");
    expect(rowsOf.get("BC000003")!.beelineModified).toBe("2026-11-20T10:00:00Z");
    expect(rowsOf.get("BC000004")!.beelineModified).toBe("2026-01-05T00:00:00Z");
  });

  it("counts a label's printing and an in-app determination, and is written as the last column of every file", async () => {
    const { f, night, nightly, age } = await setup();
    const a = await f.specimen({ field: "BC000001" });
    await age(a.id);
    await f.determine(a.id, "Bombus mixtus", { name: "J. Smith" }, true, { recorded: "2026-11-15 08:00:00" });
    const by = "(SELECT min(entity_id) FROM person)";
    const run = ((await rows(f.conn, `INSERT INTO print_run (prepared_by, prepared_at, approved_by, approved_at, printed_by, printed_at) VALUES (${by}, TIMESTAMPTZ '2026-11-15 00:00:00+00', ${by}, TIMESTAMPTZ '2026-11-16 00:00:00+00', ${by}, TIMESTAMPTZ '2026-11-17 18:00:00+00') RETURNING entity_id`)) as [[number]])[0][0];
    await f.conn.run(
      `INSERT INTO printed_label (print_run_id, specimen_id, sheet, cell, location_text, coordinates_text, date_text, collector_text, method_text, number_text, latitude, longitude, date_start, date_end)
       SELECT ${run}, sp.entity_id, 1, 1, 'l', 'c', 'd', 'c', 'm', 'n', 44.5, -123.6, s.date_start, s.date_end FROM specimen sp JOIN sample s ON s.entity_id = sp.sample_id WHERE sp.entity_id = ${a.id}`,
    );
    await night();
    expect((await nightly()).get("BC000001")!.beelineModified).toBe("2026-11-17T18:00:00Z");
    const header = (await readFile(legacyExportPath(f.dir), "utf8")).replace(/^﻿/, "").split("\n")[0]!;
    expect(header.split(",").at(-1)).toBe("beelineModified");
    const part = (await readFile(legacyProgramExportPath(f.dir, "BC", CURRENT_SEASON), "utf8")).replace(/^﻿/, "").split("\n")[0];
    expect(part).toBe(header);
  });

  it("reads entries filed under a sample's reference, as the History panel does, and ignores a sample's arrival in the list of changes", async () => {
    const { f, lead, night, nightly, appFor, age, writeOlderLog } = await setup();
    const a = await f.specimen({ field: "BC000001" });
    await age(a.id);
    // The first fixture sample is S1 collected on 14 July of the current season by Casey Collector.
    const date = `${CURRENT_SEASON}-07-14`;
    await writeOlderLog([
      { at: "2026-11-05T10:00:00.000Z", field: "collector", from: "", to: "name:Casey Collector", number: "S1", date },
      { at: "2026-11-05T10:00:00.000Z", field: "locality", from: "", to: "Umtanum Creek", number: "S1", date },
      { at: "2026-11-12T10:00:00.000Z", field: "locality", from: "Umtanum Creek", to: "Umtanum Ridge", number: "S1", date },
    ]);
    await night();
    expect((await nightly()).get("BC000001")!.beelineModified).toBe("2026-11-12T10:00:00Z");
    const text = await (await (await appFor(lead)).request(`/programs/BC/data/occurrences/changed-since.csv?since=${CHANGES_FROM_DAY}`)).text();
    expect(text).toContain("locality: Umtanum Creek → Umtanum Ridge (the import from old Beeline)");
    // The sample's arrival is the specimen's making, not a list of every field that was filled.
    expect(text).not.toContain("locality: blank → Umtanum Creek");
    expect(text).not.toContain("collector:");
  });

  it("writes a location entry for a sample whose location is hidden from other readers, since the file's readers already hold its true coordinates", async () => {
    const { f, lead, night, nightly, appFor, writeLog } = await setup();
    const a = await f.specimen({ field: "BC000001", sample: { geoprivacy: "'obscured'" } });
    await writeLog([{ sample: a.sample, at: "2026-12-04T11:00:00.000Z", field: "location", from: "49.1021,-123.4", to: "49.1201,-123.4", author: "bzand", source: "app" }]);
    await night();
    const row = (await nightly()).get("BC000001")!;
    expect(row.geoprivacy).toBe("obscured");
    expect(Number(row.decimalLatitude)).toBeGreaterThan(0);
    const text = await (await (await appFor(lead)).request(`/programs/BC/data/occurrences/changed-since.csv?since=2026-12-04`)).text();
    expect(text).toContain("location: 49.1021, -123.4 → 49.1201, -123.4 (bzand)");
  });

  it("is left out of what is copied to the old Beeline", () => {
    expect(COPIED_COLUMNS).not.toContain("beelineModified");
    expect(COPIED_COLUMNS).not.toContain("occurrenceRemarks");
    expect(COPIED_COLUMNS).toHaveLength(LEGACY_EXPORT_COLUMNS.length - 2);
  });
});

describe("the changed-since download of a program's occurrences", () => {
  it("holds the rows changed on or after the day, in the nightly file's own text, with what changed in a last column", async () => {
    const { f, lead, night, nightly, appFor, age, writeLog } = await setup();
    const quiet = await f.specimen({ field: "BC000001" });
    const moved = await f.specimen({ field: "BC000002" });
    const edited = await f.specimen({ field: "BC000003", sample: { locality: "'Trailhead, \"north\" side'" } });
    const identified = await f.specimen({ field: "BC000004" });
    for (const x of [quiet, moved, edited, identified]) await age(x.id);
    await f.conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification, determiner_name, recorded_at)
       VALUES (${identified.id}, (SELECT entity_id FROM animal WHERE scientific_name = 'Bombus vosnesenskii'), true, 'ecdysis_import', 'Bombus vosnesenskii', 'J. Smith', TIMESTAMPTZ '2026-02-01 00:00:00+00')`,
    );
    await f.conn.run(
      `INSERT INTO ecdysis_identification (record_id, determination_id, loaded_at)
       SELECT 'r2', max(entity_id), TIMESTAMPTZ '2026-12-01 09:30:00+00' FROM determination WHERE specimen_id = ${identified.id}`,
    );
    await writeLog([
      // Pacific time is eight hours behind UTC in December: 11:00 UTC on the 4th is 3am on the 4th, and 07:59 UTC on the 4th is 11:59pm on the 3rd.
      { sample: edited.sample, at: "2026-12-04T11:00:00.000Z", field: "location", from: "49.1021,-123.4 ±30 m", to: "49.1201,-123.4 ±30 m", author: "bzand", source: "app", reason: "moved to the trailhead" },
      { sample: edited.sample, at: "2026-12-04T11:00:00.000Z", field: "host", from: "55 Rubus", to: "56 Rubus spectabilis" },
      { sample: edited.sample, at: "2026-11-05T11:00:00.000Z", field: "county", from: "A", to: "B" },
      { sample: quiet.sample, at: "2026-12-04T07:59:00.000Z", field: "locality", from: "x", to: "y" },
      { sample: moved.sample, at: "2026-12-04T12:00:00.000Z", field: "atlas", from: "BC", to: "OBA", author: "bzand", source: "app" },
    ]);
    await f.conn.run(`UPDATE sample_atlas SET atlas_id = (SELECT entity_id FROM program WHERE code = 'OBA') WHERE sample_id = ${moved.sample}`);
    await night();
    const nightlyRows = await nightly();
    const app = await appFor(lead);
    const res = await app.request("/programs/BC/data/occurrences/changed-since.csv?since=2026-12-04");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="occurrences_BC_changed-since-2026-12-04_/);
    const bytes = Buffer.from(await res.arrayBuffer());
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = bytes.toString("utf8");
    const [header, ...records] = parseCsv(text.replace(/^﻿/, "")).filter((r) => !(r.length === 1 && r[0] === ""));
    expect(header).toEqual([...LEGACY_EXPORT_COLUMNS, "beelineChanges"]);
    const at = (r: string[], c: string) => r[header!.indexOf(c)]!;
    const byField = new Map(records.map((r) => [at(r, "fieldNumber"), r]));
    // The identified specimen was loaded on 1 December, so it is not since 4 December; the quiet one's entry was at 11:59pm on the 3rd, Pacific.
    expect([...byField.keys()].sort()).toEqual(["BC000002", "BC000003"]);
    // The text of every shared column is the nightly file's, byte for byte.
    for (const [field, record] of byField) {
      const wanted = nightlyRows.get(field)!;
      for (const column of LEGACY_EXPORT_COLUMNS) expect(at(record, column), `${field} ${column}`).toBe(wanted[column]);
    }
    const raw = text.split("\n");
    const night1 = (await readFile(legacyExportPath(f.dir), "utf8")).split("\n");
    for (const line of raw.slice(1).filter((l) => l !== "")) {
      expect(night1.some((n) => line.startsWith(`${n},`)), line.slice(0, 40)).toBe(true);
    }
    expect(at(byField.get("BC000003")!, "beelineChanges")).toBe("host: Rubus → Rubus spectabilis (iNaturalist); location: 49.1021, -123.4 ±30 m → 49.1201, -123.4 ±30 m (bzand: moved to the trailhead)");
    // Since 5 November the county entry is in too; an earlier day lists everything.
    const earlier = await (await app.request("/programs/BC/data/occurrences/changed-since.csv?since=2026-11-05")).text();
    expect(earlier).toContain("county: A → B");
    // The sample that left lists the program it went to, and the row is the sample's as it stands.
    expect(at(byField.get("BC000002")!, "beelineChanges")).toBe(`atlas: BCBA → OBA (bzand); ${en.legacyExportChanges.movedTo("OBA")}`);
    const all = await (await app.request(`/programs/BC/data/occurrences/changed-since.csv?since=${CHANGES_FROM_DAY}`)).text();
    // The Ecdysis identification alone does not put its specimen in the file.
    expect(all).not.toContain("BC000004");
    expect(all).toMatch(/BC000001[^\n]*locality: x → y/);
  });

  it("does not count the load of the old Beeline's records, which finished on 3 November, as a change", async () => {
    const { f, lead, night, nightly, appFor } = await setup();
    const loaded = await f.specimen({ field: "BC000001" });
    await f.conn.run(`UPDATE specimen SET created_at = TIMESTAMPTZ '2026-11-03 22:24:00+00' WHERE entity_id = ${loaded.id}`);
    await night();
    expect((await nightly()).get("BC000001")!.beelineModified).toBe("2026-11-03T22:24:00Z");
    const text = await (await (await appFor(lead)).request(`/programs/BC/data/occurrences/changed-since.csv?since=${CHANGES_FROM_DAY}`)).text();
    expect(text).not.toContain("BC000001");
  });

  it("lists a sample's entries for a specimen only from the specimen's making on, and does not let earlier ones move its time", async () => {
    const { f, lead, night, nightly, appFor, writeLog } = await setup();
    const a = await f.specimen({ field: "BC000001" });
    await f.conn.run(`UPDATE specimen SET created_at = TIMESTAMPTZ '2026-11-20 00:00:00+00' WHERE entity_id = ${a.id}`);
    await writeLog([
      { sample: a.sample, at: "2026-11-10T10:00:00.000Z", field: "locality", from: "x", to: "before the specimen" },
      { sample: a.sample, at: "2026-11-25T10:00:00.000Z", field: "host", from: "1 A", to: "2 B" },
    ]);
    await night();
    expect((await nightly()).get("BC000001")!.beelineModified).toBe("2026-11-25T10:00:00Z");
    const text = await (await (await appFor(lead)).request(`/programs/BC/data/occurrences/changed-since.csv?since=${CHANGES_FROM_DAY}`)).text();
    expect(text).toContain("host: A → B");
    expect(text).not.toContain("before the specimen");
  });

  it("writes a file for a program whose last specimen moved away, so it can download the departure", async () => {
    const { f, lead, night, appFor, writeLog } = await setup();
    const a = await f.specimen({ field: "BC000001" });
    await writeLog([{ sample: a.sample, at: "2026-12-04T12:00:00.000Z", field: "atlas", from: "BC", to: "OBA", author: "bzand", source: "app" }]);
    await f.conn.run(`UPDATE sample_atlas SET atlas_id = (SELECT entity_id FROM program WHERE code = 'OBA') WHERE sample_id = ${a.sample}`);
    await night();
    // BC holds no specimen now, so no per-year file; its changes file is still written.
    await expect(readFile(legacyProgramExportPath(f.dir, "BC", CURRENT_SEASON), "utf8")).rejects.toThrow();
    const res = await (await appFor(lead)).request("/programs/BC/data/occurrences/changed-since.csv?since=2026-12-04");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("BC000001");
    expect(text).toContain(`atlas: BCBA → OBA (bzand); ${en.legacyExportChanges.movedTo("OBA")}`);
  });

  it("reads a sample that had no atlas row as Master Melittology's, so its first atlas is a departure from it, and its arrival is not", async () => {
    const { f, night, appFor, writeLog, age } = await setup();
    const mm = ((await rows(f.conn, `INSERT INTO person (display_name) VALUES ('Mia Lead') RETURNING entity_id`)) as [[number]])[0][0];
    await f.conn.run(`INSERT INTO program_lead (program_id, person_id) VALUES ((SELECT entity_id FROM program WHERE code = 'MM'), ${mm})`);
    const a = await f.specimen({ field: "BC000001" });
    const b = await f.specimen({ field: "BC000002" });
    await age(a.id);
    await age(b.id);
    await writeLog([
      // a: was filed under no atlas (blank), then BC. Its first fields arrive from nothing in the same pass as its collector.
      { sample: a.sample, at: "2026-12-04T12:00:00.000Z", field: "atlas", from: "", to: "BC", author: "bzand", source: "app" },
      // b: arrives at BC, every field from nothing.
      { sample: b.sample, at: "2026-12-05T12:00:00.000Z", field: "collector", from: "", to: "name:Casey Collector" },
      { sample: b.sample, at: "2026-12-05T12:00:00.000Z", field: "atlas", from: "", to: "BC" },
    ]);
    await night();
    const text = await (await (await appFor(mm)).request("/programs/MM/data/occurrences/changed-since.csv?since=2026-12-04")).text();
    expect(text).toContain("BC000001");
    expect(text).toContain(`atlas: blank → BCBA (bzand); ${en.legacyExportChanges.movedTo("BCBA")}`);
    expect(text).not.toContain("BC000002");
  });

  it("leaves a specimen out whose only change since the day is an Ecdysis identification, and lists one beside another change", async () => {
    const { f, lead, night, nightly, appFor, age, writeLog } = await setup();
    const only = await f.specimen({ field: "BC000001" });
    const beside = await f.specimen({ field: "BC000002" });
    for (const x of [only, beside]) {
      await age(x.id);
      await f.conn.run(
        `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification, determiner_name, recorded_at)
         VALUES (${x.id}, (SELECT entity_id FROM animal WHERE scientific_name = 'Bombus mixtus'), true, 'ecdysis_import', 'Bombus mixtus', 'J. Smith', TIMESTAMPTZ '2026-02-01 00:00:00+00')`,
      );
      await f.conn.run(`INSERT INTO ecdysis_identification (record_id, determination_id, loaded_at) SELECT 'r${x.id}', max(entity_id), TIMESTAMPTZ '2026-12-04 20:00:00+00' FROM determination WHERE specimen_id = ${x.id}`);
    }
    await writeLog([{ sample: beside.sample, at: "2026-12-04T12:00:00.000Z", field: "locality", from: "a", to: "b" }]);
    await night();
    const rowsOf = await nightly();
    expect(rowsOf.get("BC000001")!.beelineModified).toBe("2026-01-05T00:00:00Z");
    const text = await (await (await appFor(lead)).request("/programs/BC/data/occurrences/changed-since.csv?since=2026-12-04")).text();
    expect(text).not.toContain("BC000001");
    expect(text).toContain("BC000002");
    expect(text).toContain("locality: a → b");
    expect(text).toContain("identified: Bombus mixtus, by J. Smith, from Ecdysis");
  });

  it("counts and lists an entry only if it is at or after the specimen's making, to the fraction of a second", async () => {
    const { f, lead, night, nightly, appFor, writeLog } = await setup();
    const before = await f.specimen({ field: "BC000001" });
    const after = await f.specimen({ field: "BC000002" });
    await f.conn.run(`UPDATE specimen SET created_at = TIMESTAMPTZ '2026-11-20 12:00:00.900+00' WHERE entity_id = ${before.id}`);
    await f.conn.run(`UPDATE specimen SET created_at = TIMESTAMPTZ '2026-11-20 12:00:00.100+00' WHERE entity_id = ${after.id}`);
    await writeLog([
      // 800 ms before the specimen was made, in the same second: no change to it.
      { sample: before.sample, at: "2026-11-20T12:00:00.100Z", field: "locality", from: "a", to: "too early" },
      // 800 ms after.
      { sample: after.sample, at: "2026-11-20T12:00:00.900Z", field: "locality", from: "c", to: "in time" },
    ]);
    await night();
    const rowsOf = await nightly();
    expect(rowsOf.get("BC000001")!.beelineModified).toBe("2026-11-20T12:00:00Z");
    expect(rowsOf.get("BC000002")!.beelineModified).toBe("2026-11-20T12:00:00Z");
    const text = await (await (await appFor(lead)).request("/programs/BC/data/occurrences/changed-since.csv?since=2026-11-20")).text();
    expect(text).not.toContain("too early");
    expect(text).toContain("locality: c → in time");
  });

  it("orders two entries within one second by their time, not their words", async () => {
    const { f, lead, night, appFor, writeLog } = await setup();
    const a = await f.specimen({ field: "BC000001" });
    await writeLog([
      // The locality entry is the earlier, and "host" sorts before "locality".
      { sample: a.sample, at: "2026-12-04T12:00:00.100Z", field: "locality", from: "a", to: "b" },
      { sample: a.sample, at: "2026-12-04T12:00:00.900Z", field: "host", from: "1 A", to: "2 B" },
    ]);
    await night();
    const text = await (await (await appFor(lead)).request("/programs/BC/data/occurrences/changed-since.csv?since=2026-12-04")).text();
    expect(text).toMatch(/locality: a → b[^\n]*; host: A → B/);
  });

  it("lists a sample's new specimens as new, and a label printed", async () => {
    const { f, lead, night, appFor } = await setup();
    const made = await f.specimen({ field: "BC000001" });
    await f.conn.run(`UPDATE specimen SET created_at = TIMESTAMPTZ '2026-11-10 00:00:00+00' WHERE entity_id = ${made.id}`);
    await night();
    const text = await (await (await appFor(lead)).request(`/programs/BC/data/occurrences/changed-since.csv?since=${CHANGES_FROM_DAY}`)).text();
    expect(text.trimEnd().split("\n").at(-1)).toMatch(/,new$/);
  });

  it("answers only the program's leads and admins, and refuses a day it cannot answer for", async () => {
    const { f, lead, night, appFor } = await setup();
    await f.specimen({ field: "BC000001" });
    await night();
    const app = await appFor(lead);
    for (const since of ["", "?since=", "?since=yesterday", "?since=2026-02-30", `?since=2026-11-02`]) {
      const res = await app.request(`/programs/BC/data/occurrences/changed-since.csv${since}`);
      expect(res.status, since).toBe(400);
      expect(await res.text(), since).toContain(CHANGES_FROM_DAY);
    }
    // A lead of BC has no business with another program's rows.
    const other = await app.request(`/programs/OBA/data/occurrences/changed-since.csv?since=${CHANGES_FROM_DAY}`);
    expect(other.status).toBe(404);
    expect(other.headers.get("content-disposition")).toBeNull();
    await other.arrayBuffer();
    const nobody = await appFor(f.vic);
    const refused = await nobody.request(`/programs/BC/data/occurrences/changed-since.csv?since=${CHANGES_FROM_DAY}`);
    expect(refused.status).toBe(404);
    await refused.arrayBuffer();
  });

  it("is offered on the Data tab with the earliest day and what it does not report, once the night has written it", async () => {
    const { f, lead, night, appFor } = await setup();
    await f.specimen({ field: "BC000001" });
    const before = await (await (await appFor(lead)).request("/programs/BC/data")).text();
    expect(before).not.toContain(en.programData.changedSince.heading);
    await night();
    const html = await (await (await appFor(lead)).request("/programs/BC/data")).text();
    expect(html).toContain(en.programData.changedSince.heading);
    expect(html).toContain('action="/programs/BC/data/occurrences/changed-since.csv"');
    expect(html).toContain(`min="${CHANGES_FROM_DAY}"`);
    expect(html).toContain("Nov 4, 2026");
    expect(html).toContain(en.programData.changedSince.notReported);
  });

  it("writes a file for every program and removes a stale one of a program that does not exist", async () => {
    const { f, night } = await setup();
    await f.specimen({ field: "BC000001" });
    await night();
    const stale = legacyChangesPath(f.dir, "Gone");
    await writeFile(stale, "old");
    await night();
    await expect(readFile(stale, "utf8")).rejects.toThrow();
    expect((await readFile(legacyChangesPath(f.dir, "BC"), "utf8")).length).toBeGreaterThan(0);
    await mkdir(dirname(stale), { recursive: true });
  });
});

describe("the nightly's handling of the sample history", () => {
  it("does not date a row by a sample's arrival, which is never listed, and holds the invariant", async () => {
    const { f, lead, night, nightly, appFor, writeLog } = await setup();
    const a = await f.specimen({ field: "BC000001" });
    await writeLog([
      // The recorder enters the existing sample again, every field from nothing, long after its specimen was made.
      { sample: a.sample, at: "2026-12-06T10:00:00.000Z", field: "collector", from: "", to: "name:Casey Collector" },
      { sample: a.sample, at: "2026-12-06T10:00:00.000Z", field: "locality", from: "", to: "Umtanum Creek" },
    ]);
    const result = await night();
    expect(result.failure).toBeNull();
    expect((await nightly()).get("BC000001")!.beelineModified).toBe("2026-01-05T00:00:00Z");
    const text = await (await (await appFor(lead)).request("/programs/BC/data/occurrences/changed-since.csv?since=2026-12-04")).text();
    expect(text).not.toContain("BC000001");
  });

  it("skips an entry whose time cannot be read, counts it, and still writes everything", async () => {
    const { f, night, nightly, writeLog } = await setup();
    const a = await f.specimen({ field: "BC000001" });
    await writeLog([
      { sample: a.sample, at: "not a time", field: "locality", from: "a", to: "b" },
      { sample: a.sample, at: "2026-12-06T10:00:00.000Z", field: "host", from: "1 A", to: "2 B" },
    ]);
    const result = await night();
    expect(result.unreadable).toBe(1);
    expect(result.failure).toBeNull();
    expect((await nightly()).get("BC000001")!.beelineModified).toBe("2026-12-06T10:00:00Z");
    expect((await readFile(legacyChangesPath(f.dir, "BC"), "utf8")).length).toBeGreaterThan(0);
  });

  it("writes the whole file and the per-year files from the store alone when the log cannot be read, leaves the changes files of the night before, and says why", async () => {
    const { f, nightly } = await setup();
    await f.specimen({ field: "BC000001" });
    const dir = join(f.dir, "a-directory-is-not-a-log");
    await mkdir(dir);
    await mkdir(dirname(legacyChangesPath(f.dir, "BC")), { recursive: true });
    await writeFile(legacyChangesPath(f.dir, "BC"), "last night's");
    const result = await writeLegacyExport(f.conn, legacyExportPath(f.dir), { byProgramYear: true, sampleChangesPath: dir });
    expect(result.failure).toMatch(/the sample change log could not be read/);
    expect((await nightly()).get("BC000001")!.beelineModified).toBe("2026-01-05T00:00:00Z");
    expect(await readFile(legacyProgramExportPath(f.dir, "BC", CURRENT_SEASON), "utf8")).toContain("BC000001");
    expect(await readFile(legacyChangesPath(f.dir, "BC"), "utf8")).toBe("last night's");
  });

  it("names the program a sample went to when it has no atlas, by the abbreviation the others get, for a blank and for none", async () => {
    const { f, lead, night, appFor, writeLog } = await setup();
    const a = await f.specimen({ field: "BC000001" });
    const b = await f.specimen({ field: "BC000002" });
    await writeLog([
      { sample: a.sample, at: "2026-12-04T12:00:00.000Z", field: "atlas", from: "BC", to: "none" },
      { sample: b.sample, at: "2026-12-04T12:00:00.000Z", field: "atlas", from: "BC", to: "" },
    ]);
    await f.conn.run(`DELETE FROM sample_atlas WHERE sample_id IN (${a.sample}, ${b.sample})`);
    await night();
    const text = await (await (await appFor(lead)).request("/programs/BC/data/occurrences/changed-since.csv?since=2026-12-04")).text();
    expect(text.split(en.legacyExportChanges.movedTo("MM")).length - 1).toBe(2);
    expect(text).not.toContain("no atlas program");
    expect(text).not.toContain("blank program");
  });
});

describe("the download's reading of a file", () => {
  const row = (cells: Record<string, string>, here: string, events: string) =>
    [...LEGACY_EXPORT_COLUMNS.map((c) => cells[c] ?? ""), here, events].join(",");
  const header = [...LEGACY_EXPORT_COLUMNS, "beelineHere", "beelineEvents"].join(",");
  const at = "2026-12-05T10:00:00Z";
  const entry = `${at}${EVENT_PART}${EVENT_PART}locality: a → b`;
  const read = async (text: string) => {
    const pieces: string[] = [];
    for await (const piece of changedSince(Readable.from([text.slice(0, 40), text.slice(40)]), "2026-12-04T08:00:00Z")) pieces.push(piece);
    return pieces.join("");
  };

  it("keeps a value with a quoted line break whole, and a doubled quote, as written", async () => {
    const newline = row({ fieldNumber: "BC1", locality: '"first line\nsecond line, with a comma"', beelineModified: at }, "1", entry);
    const quote = row({ fieldNumber: "BC2", locality: '"the ""north"" side"', beelineModified: at }, "1", entry);
    const out = await read(`\uFEFF${header}\n${newline}\n${quote}\n`);
    expect(out).toContain(`"first line\nsecond line, with a comma"`);
    expect(out).toContain(`"the ""north"" side"`);
    const records = parseCsv(out.replace(/^\uFEFF/, "")).filter((r) => !(r.length === 1 && r[0] === ""));
    expect(records).toHaveLength(3);
    expect(records.map((r) => r.length)).toEqual([LEGACY_EXPORT_COLUMNS.length + 1, LEGACY_EXPORT_COLUMNS.length + 1, LEGACY_EXPORT_COLUMNS.length + 1]);
    expect(records[1]![LEGACY_EXPORT_COLUMNS.indexOf("locality")]).toBe("first line\nsecond line, with a comma");
    expect(records[2]![LEGACY_EXPORT_COLUMNS.indexOf("locality")]).toBe('the "north" side');
    expect(out.match(/locality: a → b/g)).toHaveLength(2);
    // Each row is its source text up to the stored entries, then the list.
    expect(out).toContain(`${newline.slice(0, newline.length - `,1,${entry}`.length)},locality: a → b\n`);
  });

  it("ends an entry's words at the entry separator, and a row at a line break outside quotes", async () => {
    const two = `${at}${EVENT_PART}${EVENT_PART}one${EVENT_END}${at}${EVENT_PART}${EVENT_PART}two`;
    const out = await read(`${header}\n${row({ fieldNumber: "BC3", beelineModified: at }, "1", two)}\n`);
    expect(out.trimEnd().endsWith(",one; two")).toBe(true);
  });
});

describe("the day a download is cut at", () => {
  it("is the start of that day in Pacific time, including days the clocks change", () => {
    expect(pacificDayStart("2026-11-03")).toBe("2026-11-03T08:00:00Z");
    expect(pacificDayStart("2026-11-01")).toBe("2026-11-01T07:00:00Z");
    expect(pacificDayStart("2026-11-02")).toBe("2026-11-02T08:00:00Z");
    expect(pacificDayStart("2027-03-14")).toBe("2027-03-14T08:00:00Z");
    expect(pacificDayStart("2027-03-15")).toBe("2027-03-15T07:00:00Z");
    expect(parseDay("2026-02-30")).toBeNull();
    expect(parseDay("2026-12-04")).toBe("2026-12-04");
  });

  it("reads a file with nothing in it as a header only", async () => {
    const { f } = await setup();
    const path = join(f.dir, "empty.csv");
    await writeFile(path, `${[...LEGACY_EXPORT_COLUMNS, "beelineHere", "beelineEvents"].join(",")}\n`);
    const pieces: string[] = [];
    for await (const piece of changedSince(createReadStream(path, { encoding: "utf8" }), "2026-12-01T00:00:00Z")) pieces.push(piece);
    expect(pieces.join("")).toBe(`﻿${[...LEGACY_EXPORT_COLUMNS, "beelineChanges"].join(",")}\n`);
  });
});
