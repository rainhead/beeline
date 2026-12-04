import { describe, expect, it } from "vitest";
import { Kysely } from "kysely";
import { DuckDbDialect } from "kysely-duckdb";
import type { Dialect } from "kysely";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { en } from "../src/app/messages/en.js";
import { ALL, EMPTY_QUERY, STAFF_READER, listSpecimens, nameDeterminations, specimenPageQuery, type ListingQuery } from "../src/app/listings.js";
import type { Database } from "../src/model.js";
import { SETTLED_SEASON, createMemoryDb, insertCleanSample, rows, scratchPaths } from "./helpers.js";

/**
 * The Determination column of the Specimens listing (beeline-wpqm.7): one cell, two lines, the specimen's newest
 * volunteer determination and its newest expert determination, read by the page alone.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};
const copy = en.listings.specimens;

/** The statement that reads the two determinations, recognised by its window. */
const READS_DETERMINATIONS = "PARTITION BY x.specimen_id, x.is_expert";

const day = (month: number, dayOfMonth: number) => new Date(`${SETTLED_SEASON}-${String(month).padStart(2, "0")}-${String(dayOfMonth).padStart(2, "0")}T12:00:00`);
const dayText = (month: number, dayOfMonth: number) => en.format.date(day(month, dayOfMonth));

/**
 * One sample with five specimens, field numbers 26000001 to 26000005:
 *  1. a volunteer and an expert, each with a determiner and a day; the volunteer's is the newest thing recorded
 *  2. a volunteer only, with no determiner and no date
 *  3. an expert only, known to the year, with a qualifier, recorded most recently of the experts'
 *  4. neither
 *  5. two volunteers and two experts: the newer of each is shown
 * Expert determinations were recorded at 1: five days ago, 3: one day ago, 5: two days ago (and ten days ago).
 */
async function setup() {
  const { instance, conn } = await createMemoryDb();
  const events: string[] = [];
  const db = new Kysely<Database>({
    dialect: new DuckDbDialect({ database: instance, tableMappings: {} }) as unknown as Dialect,
    log: (event) => {
      if (event.level === "query") events.push(event.query.sql);
    },
  });
  const person = async (given: string, family: string) =>
    ((await rows(conn, `INSERT INTO person (display_name, given_name, family_name) VALUES ('${given} ${family}', '${given}', '${family}') RETURNING entity_id`))[0] as [number])[0];
  const staff = await person("Sam", "Staff");
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${staff})`);
  const vera = await person("Vera", "Quillfeather");
  const ed = await person("Ed", "Marlowe");
  await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('family', 'Apidae')`);
  await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'genus', 'Bombus', entity_id FROM animal WHERE scientific_name = 'Apidae'`);
  await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'species', 'Bombus vosnesenskii', entity_id FROM animal WHERE scientific_name = 'Bombus'`);
  await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('genus', 'Andrena')`);
  await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('genus', 'Osmia')`);

  const sampleId = await insertCleanSample(conn, { sample_number: "'A-1'", specimen_count: "5", locality: "'Corvallis'" });
  const specimen: number[] = [];
  for (let n = 1; n <= 5; n++) {
    specimen.push(
      ((await rows(conn, `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sampleId}, ${n}, '2600000${n}') RETURNING entity_id`))[0] as [number])[0],
    );
  }
  const determine = (
    n: number,
    over: { name: string; expert: boolean; by?: number | string | null; on?: string | null; precision?: "month" | "year"; qualifier?: "cf."; ago: string },
  ) =>
    conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_id, determiner_name, determined_on, determined_on_precision, qualifier, recorded_at)
       SELECT ${specimen[n - 1]}, entity_id, ${over.expert}, 'legacy_import',
              ${typeof over.by === "number" ? over.by : "NULL"}, ${typeof over.by === "string" ? `'${over.by}'` : "NULL"},
              ${over.on ? `DATE '${over.on}'` : "NULL"}, ${over.precision ? `'${over.precision}'` : "NULL"},
              ${over.qualifier ? `'${over.qualifier}'` : "NULL"}, now() - INTERVAL ${over.ago}
       FROM animal WHERE scientific_name = '${over.name}'`,
    );
  await determine(1, { name: "Andrena", expert: false, by: vera, on: `${SETTLED_SEASON}-05-02`, ago: "'-1 hours'" });
  await determine(1, { name: "Bombus vosnesenskii", expert: true, by: ed, on: `${SETTLED_SEASON}-06-03`, ago: "'5 days'" });
  await determine(2, { name: "Andrena", expert: false, ago: "'0 hours'" });
  await determine(3, { name: "Bombus vosnesenskii", expert: true, by: "Ed Marlowe", on: `${SETTLED_SEASON}-01-01`, precision: "year", qualifier: "cf.", ago: "'1 days'" });
  await determine(5, { name: "Andrena", expert: false, by: vera, on: `${SETTLED_SEASON}-04-01`, ago: "'30 days'" });
  await determine(5, { name: "Osmia", expert: false, by: vera, on: `${SETTLED_SEASON}-04-09`, ago: "'20 days'" });
  await determine(5, { name: "Andrena", expert: true, by: ed, on: `${SETTLED_SEASON}-03-01`, ago: "'10 days'" });
  await determine(5, { name: "Bombus", expert: true, by: ed, on: `${SETTLED_SEASON}-03-02`, ago: "'2 days'" });

  const app = createApp({
    ...(await scratchPaths()),
    db,
    config: { environment: "sandbox" as const, origin: "http://localhost:3054" },
    inat: unusedInat,
    resolveSession: async () => ({ personId: staff, login: "staff", iconUrl: null }),
  });
  const get = async (path: string) => {
    const res = await app.request(path);
    expect(res.status, path).toBe(200);
    return res;
  };
  return { app, db, events, specimen, get, getText: async (path: string) => (await get(path)).text() };
}

/** What a person reads in the Determination cell of one row: the hidden prefixes are read aloud, so they are kept. */
function cellOf(html: string, fieldNumber: string): string[] {
  const row = html.split("<tr").find((r) => r.includes(`>${fieldNumber}<`));
  if (row === undefined) throw new Error(`no row for ${fieldNumber}`);
  const lines = [...row.matchAll(/<div><span class="visually-hidden">(Volunteer:|Expert:)<\/span>(.*?)<\/div>/gs)];
  return lines.map((m) => `${m[1]} ${m[2]!.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim()}`);
}

const fieldOrder = (html: string) => [...html.matchAll(/>(2600000\d)</g)].map((m) => m[1]!).filter((v, i, all) => all.indexOf(v) === i);

describe("the Determination cell", () => {
  it("shows the volunteer's line, then the expert's, each with its determiner and date", async () => {
    const { getText } = await setup();
    const html = await getText("/specimens?scope=all");
    expect(cellOf(html, "26000001")).toEqual([
      `Volunteer: Andrena (Vera Quillfeather, ${dayText(5, 2)})`,
      `Expert: Bombus vosnesenskii (Ed Marlowe, ${dayText(6, 3)})`,
    ]);
  });

  it("writes a name with its rank styling and a qualifier before the epithet, as the listing always has", async () => {
    const { getText } = await setup();
    const html = await getText("/specimens?scope=all");
    expect(html).toContain("<i>Bombus</i> <i>vosnesenskii</i>");
    expect(html).toContain("<i>Bombus</i> cf. <i>vosnesenskii</i>");
  });

  it("shows a volunteer's line alone, with no parentheses when it has neither a determiner nor a date", async () => {
    const { getText } = await setup();
    const html = await getText("/specimens?scope=all");
    expect(cellOf(html, "26000002")).toEqual(["Volunteer: Andrena", `Expert: ${copy.noExpertDetermination}`]);
  });

  it("shows an expert's line alone, with a year-only date as the year", async () => {
    const { getText } = await setup();
    const html = await getText("/specimens?scope=all");
    expect(cellOf(html, "26000003")).toEqual([`Volunteer: ${copy.noVolunteerDetermination}`, `Expert: Bombus cf. vosnesenskii (Ed Marlowe, ${SETTLED_SEASON})`]);
  });

  it("shows both absences for a specimen nobody has determined, in the quiet style through Absent", async () => {
    const { getText } = await setup();
    const html = await getText("/specimens?scope=all");
    expect(cellOf(html, "26000004")).toEqual([`Volunteer: ${copy.noVolunteerDetermination}`, `Expert: ${copy.noExpertDetermination}`]);
    expect(html).toContain(`<span class="quiet absent">${copy.noExpertDetermination}</span>`);
    expect(html).not.toContain(">not determined<");
  });

  it("shows the newest of each kind when a specimen has several, by recorded_at", async () => {
    const { getText } = await setup();
    const html = await getText("/specimens?scope=all");
    expect(cellOf(html, "26000005")).toEqual([
      `Volunteer: Osmia (Vera Quillfeather, ${dayText(4, 9)})`,
      `Expert: Bombus (Ed Marlowe, ${dayText(3, 2)})`,
    ]);
  });

  it("says each line apart for a screen reader, with a prefix from the message catalog", async () => {
    const { getText } = await setup();
    const html = await getText("/specimens?scope=all");
    expect(html).toContain(`<span class="visually-hidden">${copy.volunteerPrefix}</span>`);
    expect(html).toContain(`<span class="visually-hidden">${copy.expertPrefix}</span>`);
    expect(copy.volunteerPrefix).toBe("Volunteer:");
    expect(copy.expertPrefix).toBe("Expert:");
  });

  it("replaces the Determined by and Determined columns, and has no expert chip", async () => {
    const { getText } = await setup();
    const html = await getText("/specimens?scope=all");
    expect(html).not.toContain("Determined by");
    expect(html).not.toContain("<span>Determined</span>");
    expect(html).toContain("<span>Determination</span>");
    expect(html).not.toContain('class="chip"');
  });
});

describe("the Determination column's menu", () => {
  it("holds one order, Recently determined, with a hint, and today's two filters", async () => {
    const { getText } = await setup();
    const html = await getText("/specimens?scope=all");
    const menu = html.slice(html.indexOf(`aria-label="Determination: sort and filter"`));
    const panel = menu.slice(0, menu.indexOf("</details>"));
    expect(panel).toContain(`>${copy.sortRecentlyDetermined}</a>`);
    expect(panel).toContain(copy.sortRecentlyDeterminedHint);
    expect(panel).not.toContain("A to Z");
    expect(panel).not.toContain("Newest first");
    expect(panel).toContain('name="taxon"');
    expect(panel).toContain('name="det"');
    expect(panel.match(/<a href=/g)).toHaveLength(1);
  });

  it("orders by when the expert determination was recorded, newest first, and the rest last in the listing's own order", async () => {
    const { getText } = await setup();
    const html = await getText("/specimens?scope=all&sort=determined&dir=desc");
    // 3 (a day ago), 5 (two), 1 (five); then 2 (a volunteer's, though recorded last of all) and 4, which have none.
    expect(fieldOrder(html)).toEqual(["26000003", "26000005", "26000001", "26000002", "26000004"]);
    expect(html).toContain('aria-sort="descending"');
  });

  it("puts the specimens with no expert determination last in the other direction too", async () => {
    const { getText } = await setup();
    const html = await getText("/specimens?scope=all&sort=determined&dir=asc");
    expect(fieldOrder(html)).toEqual(["26000001", "26000005", "26000003", "26000002", "26000004"]);
  });
});

describe("an order the page no longer has a column for", () => {
  it("falls back to the date order without an error, and the heading says which order is in force", async () => {
    const { getText } = await setup();
    const byDate = await getText("/specimens?scope=all&sort=date&dir=desc");
    for (const key of ["determiner", "determination"]) {
      const html = await getText(`/specimens?scope=all&sort=${key}&dir=desc`);
      expect(fieldOrder(html), key).toEqual(fieldOrder(byDate));
      expect(html.match(/<th[^>]* aria-sort=/g), key).toHaveLength(1);
    }
  });

  it("is rewritten by the page's query alone: the keys stay valid for the API", () => {
    const query = (sort: ListingQuery["sort"]): ListingQuery => ({ ...EMPTY_QUERY, scope: ALL, sort });
    expect(specimenPageQuery(query("determiner")).sort).toBe("date");
    expect(specimenPageQuery(query("determination")).sort).toBe("date");
    expect(specimenPageQuery(query("determined")).sort).toBe("determined");
    expect(specimenPageQuery(query("field")).sort).toBe("field");
  });
});

describe("who asks for the determinations", () => {
  const ASK: ListingQuery = { ...EMPTY_QUERY, scope: ALL };

  it("the page reads them once, by its specimen ids", async () => {
    const { get, events } = await setup();
    events.length = 0;
    await get("/specimens?scope=all");
    expect(events.filter((e) => e.includes(READS_DETERMINATIONS))).toHaveLength(1);
  });

  it("the download does not read them", async () => {
    const { get, events } = await setup();
    events.length = 0;
    await (await get("/specimens.xlsx?scope=all")).arrayBuffer();
    expect(events.filter((e) => e.includes(READS_DETERMINATIONS))).toHaveLength(0);
  });

  it("listSpecimens reads them only when asked, which is what the API's rows and the upload's comparison rely on", async () => {
    const { db, events } = await setup();
    const plain = await listSpecimens(db, ASK, 0, STAFF_READER, { hostNames: new Map() });
    expect(plain.determinations).toBeUndefined();
    expect(events.filter((e) => e.includes(READS_DETERMINATIONS))).toHaveLength(0);
    const asked = await listSpecimens(db, ASK, 0, STAFF_READER, { hostNames: new Map(), withDeterminations: true });
    expect(asked.determinations?.size).toBe(4);
    expect(events.filter((e) => e.includes(READS_DETERMINATIONS))).toHaveLength(1);
  });

  it("reads nothing for no ids, and gives a specimen with neither kind no entry", async () => {
    const { db, specimen } = await setup();
    expect((await nameDeterminations(db, [])).size).toBe(0);
    const found = await nameDeterminations(db, specimen);
    expect(found.has(specimen[3]!)).toBe(false);
    expect(found.get(specimen[1]!)).toMatchObject({ volunteer: { scientific_name: "Andrena", determiner: null, determined_on: null }, expert: null });
  });
});
