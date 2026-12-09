import { describe, expect, it } from "vitest";
import type { InatClient } from "../src/app/auth.js";
import { createKysely } from "../src/db.js";
import { createApp } from "../src/app/server.js";
import { en } from "../src/app/messages/en.js";
import { IMPERSONATING_COOKIE } from "../src/app/acting.js";
import { dateText } from "../src/label-text.js";
import {
  EMPTY_QUERY,
  SPECIMEN_PAGE_SORT_KEYS,
  SPECIMEN_SORT_KEYS,
  STAFF_READER,
  listSpecimens,
  nameLabelLines,
  specimenPageQuery,
  type ListingQuery,
  type SortKey,
} from "../src/app/listings.js";
import { CURRENT_SEASON, createMemoryDb, currentSeasonDate, insertCleanSample, rows, scratchPaths } from "./helpers.js";

/**
 * The Specimens table's Field number, Collectors, and Place and program columns, and the orders its menus dropped
 * (beeline-wpqm.5). The Determination cell has its own file (determination-cell.test.ts).
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};
const copy = en.listings.specimens;

const idOf = async (conn: Parameters<typeof rows>[0], sql: string) => ((await rows(conn, sql)) as [[number]])[0][0];

/**
 * Staff (Sam), a volunteer (Vera, in the Oregon Bee Atlas), Wren (no membership) and Ned (in the Washington Bee Atlas).
 *  - sample OBAS-00611 (Oregon Bee Atlas; collectors Vera then Wren, netted):
 *      specimen 26091201: label printed saying 14 July, the sample's date corrected to 15 July afterwards
 *      specimen 26091202: no label; a reprint has been asked for
 *  - sample WABS-00020 (Washington Bee Atlas; Ned; a trap from 1 to 20 June): specimen 26091203, no label
 *  - sample LOOSE-1 (no atlas; Wren): a specimen with no field number
 *  - sample HIDE-1 (Oregon Bee Atlas; Ned; the observation is private on iNaturalist): specimen 26091204
 */
async function setup() {
  const { instance, conn } = await createMemoryDb();
  const person = (given: string, family: string) =>
    idOf(conn, `INSERT INTO person (display_name, given_name, family_name) VALUES ('${given} ${family}', '${given}', '${family}') RETURNING entity_id`);
  const sam = await person("Sam", "Staffer");
  const vera = await person("Vera", "Larkspur");
  const wren = await person("Wren", "Hollowell");
  const ned = await person("Ned", "Brackett");
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${sam})`);
  await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${sam}, 1, 'sam'), (${vera}, 2, 'vera')`);
  const program = (code: string) => `(SELECT entity_id FROM program WHERE code = '${code}')`;
  await conn.run(`INSERT INTO person_membership (person_id, program_id) VALUES (${vera}, ${program("OBA")}), (${ned}, ${program("WaBA")})`);

  const july = (day: number) => `DATE '${currentSeasonDate(7, day)}'`;
  const oba = await insertCleanSample(conn, {
    collector_id: String(vera),
    atlas_id: program("OBA"),
    sample_number: "'OBAS-00611'",
    specimen_count: "2",
    date_start: july(14),
    date_end: july(14),
  });
  await conn.run(`INSERT INTO sample_collector (sample_id, person_id, position) VALUES (${oba}, ${wren}, 2)`);
  const trap = await insertCleanSample(conn, {
    collector_id: String(ned),
    atlas_id: program("WaBA"),
    sample_number: "'WABS-00020'",
    kind: "'trap'",
    specimen_count: "1",
    state_province: "'WA'",
    county: "'KittitasCo'",
    locality: "'Ellensburg'",
    date_start: `DATE '${currentSeasonDate(6, 1)}'`,
    date_end: `DATE '${currentSeasonDate(6, 20)}'`,
  });
  const loose = await insertCleanSample(conn, { collector_id: String(wren), sample_number: "'LOOSE-1'", specimen_count: "1" });
  const hide = await insertCleanSample(conn, {
    collector_id: String(ned),
    atlas_id: program("OBA"),
    sample_number: "'HIDE-1'",
    specimen_count: "1",
    locality: "'Secret Hollow'",
    geoprivacy: "'private'",
  });
  const specimen = (sample: number, n: number, field: string | null) =>
    idOf(conn, `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, ${n}, ${field === null ? "NULL" : `'${field}'`}) RETURNING entity_id`);
  const first = await specimen(oba, 1, "26091201");
  const second = await specimen(oba, 2, "26091202");
  await specimen(trap, 1, "26091203");
  await specimen(loose, 1, null);
  await specimen(hide, 1, "26091204");

  // The first specimen's label was printed on 14 July; the sample's date was then corrected to 15 July.
  await conn.run(`INSERT INTO print_run (prepared_by) VALUES (${sam})`);
  await conn.run(
    `UPDATE print_run SET approved_by = ${sam}, approved_at = now(), printed_by = ${sam}, printed_at = now() WHERE entity_id = (SELECT max(entity_id) FROM print_run)`,
  );
  await conn.run(
    `INSERT INTO printed_label (print_run_id, specimen_id, sheet, cell, location_text, coordinates_text, date_text, collector_text, method_text, number_text,
                                latitude, longitude, date_start, date_end)
     SELECT (SELECT max(entity_id) FROM print_run), ${first}, 1, 0, 'l', 'c', '14.VII${CURRENT_SEASON}-OBAS00611.1', 'c', 'm', '26091201', 44.5, -123.2, s.date_start, s.date_end
     FROM sample s WHERE s.entity_id = ${oba}`,
  );
  await conn.run(`UPDATE sample SET date_start = ${july(15)}, date_end = ${july(15)} WHERE entity_id = ${oba}`);
  await conn.run(`INSERT INTO reprint_request (specimen_id, requested_by, send_to_person_id) VALUES (${second}, ${sam}, ${vera})`);

  const db = createKysely(instance);
  const paths = await scratchPaths();
  const appAs = (personId: number, login: string) =>
    createApp({
      ...paths,
      db,
      config: { environment: "sandbox" as const, origin: "http://localhost:3054" },
      inat: unusedInat,
      resolveSession: async () => ({ personId, login, iconUrl: null }),
    });
  const staff = appAs(sam, "sam");
  const volunteer = appAs(vera, "vera");
  const text = async (app: ReturnType<typeof appAs>, path: string, headers: Record<string, string> = {}) => {
    const res = await app.request(path, { headers });
    expect(res.status, path).toBe(200);
    return res.text();
  };
  return { db, conn, staff, volunteer, text, ids: { sam, vera, wren, ned, oba, trap, loose, hide, first, second } };
}

/** The `<tr>` holding a marker (a field number, or the words for none). */
function rowOf(html: string, marker: string): string {
  const row = html.split("<tr").find((r) => r.includes(marker));
  if (row === undefined) throw new Error(`no row holding ${marker}`);
  return row;
}
/** The cells of a row, in order, as the HTML between each `<td` and its `</td>`. */
const cellsOf = (row: string) => [...row.matchAll(/<td[^>]*>(.*?)<\/td>/gs)].map((m) => m[1]!);
/** Text with the tags dropped by splitting on them; this compares text in a test and is not a sanitizer. */
const plain = (html: string) => html.split(/<[^>]+>/).join(" ").replace(/\s+/g, " ").trim();
/** A column's heading cell, with its menu. */
const headOf = (html: string, label: string) =>
  html
    .split("<thead")[1]!
    .split("</thead>")[0]!
    .split(/<th[ >]/)
    .find((h) => h.includes(label))!;

describe("the Specimens table's columns", () => {
  it("has six columns, none of them Sample or Atlas", async () => {
    const { staff, text } = await setup();
    const html = await text(staff, "/specimens?scope=all");
    const heads = [...html.split("<thead")[1]!.split("</thead>")[0]!.matchAll(/<th[ >].*?<\/th>/gs)].map((m) => plain(m[0]));
    expect(heads).toHaveLength(6);
    // Each heading cell starts with its label and then holds its menu, whose options name programs.
    const labels = ["Field number", "Date", "Collectors", "Place and program", "Host plant", "Determination"];
    labels.forEach((label, i) => expect(heads[i]!.startsWith(label), label).toBe(true));
    expect(rowOf(html, "26091201").match(/<td/g)).toHaveLength(6);
    expect(html).not.toContain('class="pill"');
  });
});

describe("the Field number cell", () => {
  it("is the number as a link to the specimen, and under it the label's own line as a link to the sample", async () => {
    const { staff, text, ids, conn } = await setup();
    const html = await text(staff, "/specimens?scope=all");
    const cell = cellsOf(rowOf(html, "26091203"))[0]!;
    const specimenId = await idOf(conn, `SELECT entity_id FROM specimen WHERE field_number = '26091203'`);
    expect(cell).toContain(`<a href="/specimens/${specimenId}" data-record-number="/specimens/${specimenId}">26091203</a>`);
    // A trap's line prints both ends of its range; with no label it is composed from the record.
    const line = dateText({
      date_start: new Date(`${currentSeasonDate(6, 1)}T00:00:00Z`),
      date_end: new Date(`${currentSeasonDate(6, 20)}T00:00:00Z`),
      sample_number: "WABS-00020",
      specimen_number: 1,
    });
    expect(line).toMatch(/^1\.VI-20\.VI\d{4}-WABS00020\.1$/);
    expect(cell).toContain(`<a href="/samples/${ids.trap}"><span class="visually-hidden">${copy.sampleLabelPrefix}</span>${line}</a>`);
    expect(cell).not.toContain("pill");
  });

  it("reads the stored line of a printed label, even where the sample's date was corrected afterwards", async () => {
    const { staff, text, ids } = await setup();
    const html = await text(staff, "/specimens?scope=all");
    // The label says 14 July; the sample now says 15 July.
    expect(cellsOf(rowOf(html, "26091201"))[0]).toContain(`<a href="/samples/${ids.oba}"><span class="visually-hidden">${copy.sampleLabelPrefix}</span>14.VII${CURRENT_SEASON}-OBAS00611.1</a>`);
    // A specimen with no label is composed from the sample as it is now.
    expect(cellsOf(rowOf(html, "26091202"))[0]).toContain(`</span>15.VII${CURRENT_SEASON}-OBAS00611.2</a>`);
  });

  it("reads the newest printed run, and ignores a run that has not printed", async () => {
    const { db, conn, ids, text, staff } = await setup();
    // A later run, prepared but not printed, holds another line: that label is not on paper.
    await conn.run(`INSERT INTO print_run (prepared_by) VALUES (${ids.sam})`);
    await conn.run(
      `INSERT INTO printed_label (print_run_id, specimen_id, sheet, cell, location_text, coordinates_text, date_text, collector_text, method_text, number_text,
                                  latitude, longitude, date_start, date_end)
       SELECT (SELECT max(entity_id) FROM print_run), ${ids.first}, 1, 0, 'l', 'c', 'NOT-PRINTED', 'c', 'm', '26091201', 44.5, -123.2, s.date_start, s.date_end
       FROM sample s WHERE s.entity_id = ${ids.oba}`,
    );
    const lines = await nameLabelLines(db, [
      { specimen_id: ids.first, specimen_number: 1, sample_number: "OBAS-00611", date_start: new Date("2026-07-15"), date_end: new Date("2026-07-15") },
    ]);
    expect(lines.get(ids.first)).toBe(`14.VII${CURRENT_SEASON}-OBAS00611.1`);
    expect(await text(staff, "/specimens?scope=all")).not.toContain("NOT-PRINTED");
  });

  it("orders printed runs by when they printed, then by run id, and ignores a canceled run", async () => {
    const { db, conn, ids } = await setup();
    const label = (run: string, text: string) =>
      conn.run(
        `INSERT INTO printed_label (print_run_id, specimen_id, sheet, cell, location_text, coordinates_text, date_text, collector_text, method_text, number_text,
                                    latitude, longitude, date_start, date_end)
         SELECT ${run}, ${ids.first}, 1, 0, 'l', 'c', '${text}', 'c', 'm', '26091201', 44.5, -123.2, s.date_start, s.date_end FROM sample s WHERE s.entity_id = ${ids.oba}`,
      );
    const newRun = async (printedAt: string | null) => {
      const id = await idOf(conn, `INSERT INTO print_run (prepared_by) VALUES (${ids.sam}) RETURNING entity_id`);
      if (printedAt !== null) {
        await conn.run(`UPDATE print_run SET approved_by = ${ids.sam}, approved_at = now(), printed_by = ${ids.sam}, printed_at = TIMESTAMPTZ '${printedAt}' WHERE entity_id = ${id}`);
      }
      return String(id);
    };
    const read = async () =>
      (await nameLabelLines(db, [{ specimen_id: ids.first, specimen_number: 1, sample_number: "OBAS-00611", date_start: new Date("2026-07-15"), date_end: new Date("2026-07-15") }])).get(ids.first);
    // setup() already printed one run now. Two later-printed runs hold different text: the later one shows, whatever the run ids say.
    const later = await newRun("2099-01-02");
    const earlier = await newRun("2099-01-01");
    await label(later, "LATER-PRINTED");
    await label(earlier, "EARLIER-PRINTED");
    expect(await read()).toBe("LATER-PRINTED");
    // A tie on printed_at goes to the higher run id.
    const tieLow = await newRun("2100-01-01");
    const tieHigh = await newRun("2100-01-01");
    await label(tieHigh, "TIE-HIGH-ID");
    await label(tieLow, "TIE-LOW-ID");
    expect(await read()).toBe("TIE-HIGH-ID");
    // A canceled run (never printed) is ignored, even though it is newest by id.
    const canceled = await newRun(null);
    await conn.run(`UPDATE print_run SET canceled_by = ${ids.sam}, canceled_at = now() WHERE entity_id = ${canceled}`);
    await label(canceled, "CANCELED");
    expect(await read()).toBe("TIE-HIGH-ID");
  });

  it("refuses to draw the cells without the page's own reads", async () => {
    const { db } = await setup();
    const { SpecimenListing } = await import("../src/app/views/listings.js");
    const page = await listSpecimens(db, { ...EMPTY_QUERY, scope: "all" }, 0, STAFF_READER, { withDeterminations: true });
    const draw = (p: typeof page) => String(SpecimenListing({ m: en, query: { ...EMPTY_QUERY, scope: "all" }, years: [], currentYear: 2026, page: p, atlases: [], admin: true }));
    const lines = new Map(page.rows.map((r) => [r.specimen_id, "x"] as const));
    expect(() => draw(page)).toThrow(/needs page\.(labelLines|programNames)/);
    expect(() => draw({ ...page, labelLines: lines })).toThrow(/page\.programNames/);
    expect(() => draw({ ...page, programNames: new Map() })).toThrow(/page\.labelLines/);
  });

  it("says 'reprint requested' after the line, where it shows today", async () => {
    const { staff, text } = await setup();
    const html = await text(staff, "/specimens?scope=all");
    expect(plain(cellsOf(rowOf(html, "26091202"))[0]!)).toBe(`26091202 ${copy.sampleLabelPrefix} 15.VII${CURRENT_SEASON}-OBAS00611.2 · ${copy.reprintRequested}`);
    expect(cellsOf(rowOf(html, "26091201"))[0]).not.toContain(copy.reprintRequested);
  });

  it("puts words where the number would be for a specimen with none", async () => {
    const { staff, text, ids } = await setup();
    const html = await text(staff, "/specimens?scope=all");
    const cell = cellsOf(rowOf(html, copy.noFieldNumber))[0]!;
    expect(cell).toMatch(new RegExp(`class="fn-words" data-record-number="/specimens/\\d+">${copy.noFieldNumber}</a>`));
    expect(cell).toContain(`<a href="/samples/${ids.loose}">`);
  });

  it("keeps its order, its Labels filter and its Ecdysis filter", async () => {
    const { staff, text } = await setup();
    const head = headOf(await text(staff, "/specimens?scope=all"), "Field number");
    expect(head).toContain("sort=field");
    expect(head).toContain('name="labels"');
    expect(head).toContain('name="ecdysis"');
  });
});

describe("the Collectors cell", () => {
  const titleOf = (cell: string, name: string) => new RegExp(`title="${name}( \\([A-Z]+\\))?"`).exec(cell)?.[0];

  it("links each short name to the person's page for staff, with the full name and program as hover text", async () => {
    const { staff, text, ids } = await setup();
    const cell = cellsOf(rowOf(await text(staff, "/specimens?scope=all"), "26091201"))[2]!;
    // The login is not read: the address is the person's id, which /people takes as it takes a login.
    expect(cell).toContain(`<a href="/people/${ids.vera}" title="Vera Larkspur (OBA)">V. Larkspur</a>`);
    expect(cell).toContain(`<a href="/people/${ids.wren}" title="Wren Hollowell">W. Hollowell</a>`);
    expect(plain(cell)).toBe("V. Larkspur and W. Hollowell");
  });

  it("is plain text with the same hover text for a volunteer, and no link", async () => {
    const { volunteer, text } = await setup();
    const cell = cellsOf(rowOf(await text(volunteer, "/specimens?scope=all"), "26091201"))[2]!;
    expect(cell).not.toContain("<a ");
    expect(cell).not.toContain("/people/");
    expect(cell).toContain(`<span title="Vera Larkspur (OBA)">V. Larkspur</span>`);
    expect(cell).toContain(`<span title="Wren Hollowell">W. Hollowell</span>`);
  });

  it("is plain text while staff view as a volunteer", async () => {
    const { staff, text } = await setup();
    const html = await text(staff, "/specimens?scope=all", { cookie: `${IMPERSONATING_COOKIE}=${encodeURIComponent("Vera Larkspur")}` });
    const cell = cellsOf(rowOf(html, "26091201"))[2]!;
    expect(cell).not.toContain("<a ");
    expect(cell).not.toContain("/people/");
    expect(titleOf(cell, "Vera Larkspur")).toBe('title="Vera Larkspur (OBA)"');
  });

  it("gives a collector with no membership the full name alone, and the program of one who has", async () => {
    const { staff, text } = await setup();
    const html = await text(staff, "/specimens?scope=all");
    expect(titleOf(cellsOf(rowOf(html, "26091203"))[2]!, "Ned Brackett")).toBe('title="Ned Brackett (WABA)"');
    expect(titleOf(cellsOf(rowOf(html, copy.noFieldNumber))[2]!, "Wren Hollowell")).toBe('title="Wren Hollowell"');
  });

  it("has no order in its menu, and still its collector filter", async () => {
    const { staff, text } = await setup();
    const head = headOf(await text(staff, "/specimens?scope=all"), "Collectors");
    expect(head).not.toContain("sort=");
    expect(head).toContain('name="collector"');
  });
});

describe("the Place and program column", () => {
  it("shows the place, and under it the program's full name", async () => {
    const { staff, text } = await setup();
    const html = await text(staff, "/specimens?scope=all");
    expect(plain(cellsOf(rowOf(html, "26091201"))[3]!)).toBe("Corvallis, BentonCo, OR Oregon Bee Atlas");
    expect(plain(cellsOf(rowOf(html, "26091203"))[3]!)).toContain("Washington Bee Atlas");
  });

  it("says 'At large' for a sample no atlas covers", async () => {
    const { staff, text } = await setup();
    const cell = cellsOf(rowOf(await text(staff, "/specimens?scope=all"), copy.noFieldNumber))[3]!;
    expect(plain(cell)).toMatch(new RegExp(`${en.listings.scope.outside}$`));
  });

  it("holds the place filter and, below it, the program filter, and has no order", async () => {
    const { staff, text } = await setup();
    const head = headOf(await text(staff, "/specimens?scope=all"), "Place and program");
    expect(head).not.toContain("sort=");
    expect(head.indexOf('name="place"')).toBeGreaterThan(0);
    expect(head.indexOf('name="scope"')).toBeGreaterThan(head.indexOf('name="place"'));
    expect(head).toContain("Washington Bee Atlas");
  });

  it("narrows by the program chosen in it, and the column shows it is in use", async () => {
    const { staff, text } = await setup();
    const html = await text(staff, "/specimens?scope=WaBA");
    expect(html).toContain("26091203");
    expect(html).not.toContain("26091201");
    expect(headOf(html, "Place and program")).toContain("data-filtered");
  });

  it("shows a volunteer nothing of a withheld location, as before", async () => {
    const { volunteer, text } = await setup();
    const html = await text(volunteer, "/specimens?scope=all");
    const cell = cellsOf(rowOf(html, "26091204"))[3]!;
    expect(cell).not.toContain("Secret Hollow");
    expect(cell).not.toContain("Benton");
    expect(plain(cell)).toContain(en.listings.locationHidden);
    // The program is not part of the location: it shows as on every other row.
    expect(plain(cell)).toContain("Oregon Bee Atlas");
    expect(html).not.toContain("Secret Hollow");
  });

  it("shows staff that place", async () => {
    const { staff, text } = await setup();
    expect(await text(staff, "/specimens?scope=all")).toContain("Secret Hollow");
  });
});

describe("the orders dropped from the Specimens menus", () => {
  const dropped: SortKey[] = ["number", "collector", "place", "host", "atlas", "determination", "determiner"];

  it("are in no menu on the page, which offers date, field number and recently determined", async () => {
    const { staff, text } = await setup();
    const html = await text(staff, "/specimens?scope=all");
    // The date order in force is the default, so its links leave `sort` out of the address.
    const links = [...html.matchAll(/[?&;]sort=([a-z]+)/g)].map((m) => m[1]!);
    expect(new Set(links)).toEqual(new Set(["field", "determined"]));
    expect(headOf(html, "Date")).toContain("dir=asc");
    expect([...SPECIMEN_PAGE_SORT_KEYS].sort()).toEqual(["date", "determined", "field"]);
  });

  it.each(dropped)("falls back to the default order on the page for ?sort=%s", async (sort) => {
    const { staff, text } = await setup();
    const typed = await text(staff, `/specimens?scope=all&sort=${sort}`);
    const plainPage = await text(staff, "/specimens?scope=all");
    const order = (html: string) => [...html.matchAll(/href="\/specimens\/\d+">([^<]+)</g)].map((m) => m[1]);
    expect(order(typed)).toEqual(order(plainPage));
    expect(headOf(typed, "Date")).toContain('aria-sort="descending"');
    expect(specimenPageQuery({ ...EMPTY_QUERY, sort, dir: "asc" })).toMatchObject({ sort: "date", dir: "desc" });
  });

  it("are still keys the listing and the API take", async () => {
    const { db } = await setup();
    for (const sort of dropped) {
      expect(SPECIMEN_SORT_KEYS as readonly string[], sort).toContain(sort);
      const query: ListingQuery = { ...EMPTY_QUERY, scope: "all", sort };
      const page = await listSpecimens(db, query, 0, STAFF_READER, {});
      expect(page.rows.length, sort).toBeGreaterThan(0);
    }
  });

  it("keeps the orders it offers", () => {
    for (const sort of SPECIMEN_PAGE_SORT_KEYS) expect(specimenPageQuery({ ...EMPTY_QUERY, sort })).toMatchObject({ sort });
  });
});

describe("what the new reads leave alone", () => {
  it("are asked for by the page only, so a download and the API read what they did", async () => {
    const { db } = await setup();
    const plainPage = await listSpecimens(db, { ...EMPTY_QUERY, scope: "all" }, 0, STAFF_READER, {});
    expect(plainPage.labelLines).toBeUndefined();
    expect(plainPage.programNames).toBeUndefined();
    expect(plainPage.collectors.values().next().value![0]).not.toHaveProperty("program_abbreviation");
    const withCells = await listSpecimens(db, { ...EMPTY_QUERY, scope: "all" }, 0, STAFF_READER, { withTableCells: true });
    expect(withCells.labelLines?.size).toBe(withCells.rows.length);
    expect(withCells.rows).toEqual(plainPage.rows);
  });
});
