import { describe, expect, it } from "vitest";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { en } from "../src/app/messages/en.js";
import { SAMPLE_SORT_KEYS } from "../src/app/listings.js";
import { createKysely } from "../src/db.js";
import { createMemoryDb, insertCleanSample, rows, scratchPaths, SETTLED_SEASON } from "./helpers.js";

/**
 * The Samples listing's Specimens cell by stage, and the Flags column folded into it (beeline-8jj2.4). The stages
 * themselves are test/specimen-stage.test.ts's; this is what the page makes of them. Invented people and sample numbers.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};
const f = en.listings.filters;
const settled = { date_start: `DATE '${SETTLED_SEASON}-07-14'`, date_end: `DATE '${SETTLED_SEASON}-07-14'` };

async function setup() {
  const { instance, conn } = await createMemoryDb();
  const staff = ((await rows(conn, `INSERT INTO person (display_name, given_name, family_name) VALUES ('Sam Staff', 'Sam', 'Staff') RETURNING entity_id`))[0] as [number])[0];
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${staff})`);
  await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('genus', 'Bombus')`);
  const sample = (number: string, count: number, over: Record<string, string> = {}) =>
    insertCleanSample(conn, { collector_id: String(staff), sample_number: `'${number}'`, specimen_count: String(count), ...over });
  let field = 28000001;
  const specimens = async (sampleId: number, numbers: number[]) => {
    const ids: number[] = [];
    for (const n of numbers) {
      const [[id]] = (await rows(conn, `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sampleId}, ${n}, '${field++}') RETURNING entity_id`)) as [[number]];
      ids.push(id);
    }
    return ids;
  };
  const determine = (specimenId: number, expert: boolean) =>
    conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification, determiner_name)
       SELECT ${specimenId}, entity_id, ${expert}, 'worksheet_import', 'Bombus', 'Ada Ash' FROM animal WHERE scientific_name = 'Bombus'`,
    );

  // MIX: an expert, a volunteer, a volunteer and an expert, a bare one and one more place to print: every line but the last three.
  const mix = await sample("12", 6);
  const [m1, m2, m3] = await specimens(mix, [1, 2, 3, 4, 5]);
  await determine(m1!, true);
  await determine(m2!, false);
  await determine(m3!, false);
  await determine(m3!, true);
  // OBAS-00682: a trap with a series number, held back by a missing locality, nothing on paper.
  const held = await sample("OBAS-00682", 3, { locality: "NULL", kind: "'trap'" });
  // Some printed and some waiting under a flag.
  const part = await sample("3", 4, { locality: "NULL" });
  await specimens(part, [1]);
  // A released settled sample the nightly has not placed.
  const awaiting = await sample("5", 2, settled);
  await conn.run(`INSERT INTO sample_entry (sample_id) VALUES (${awaiting})`);
  await conn.run(`INSERT INTO sample_print_release_event (sample_id, action) VALUES (${awaiting}, 'release')`);
  // A settled sample nobody released.
  const never = await sample("9", 2, settled);
  // Everything on paper and nothing else: one line only.
  const done = await sample("7", 1);
  await specimens(done, [1]);
  // Places held back, and a heads-up flag as well (a county missing).
  await sample("10", 2, { locality: "NULL", county: "NULL" });
  // Only a heads-up flag (a county missing).
  const heads = await sample("8", 1, { county: "NULL" });
  await specimens(heads, [1]);
  // Fully printed, and a blocking flag on it: nothing is held back, so only a flag filter says why it is flagged.
  const blocked = await sample("6", 1, { locality: "NULL" });
  await specimens(blocked, [1]);
  const app = createApp({
    ...(await scratchPaths()),
    db: createKysely(instance),
    config: { environment: "sandbox" as const, origin: "http://localhost:3054" },
    inat: unusedInat,
    resolveSession: async () => ({ personId: staff, login: "staff", iconUrl: null }),
  });
  const text = async (path: string) => {
    const res = await app.request(path);
    expect(res.status, path).toBe(200);
    return res.text();
  };
  return { text, conn, ids: { mix, held, part, awaiting, never, done, heads, blocked } };
}

/** The Specimens cell of the row naming a sample, as the lines it shows (its divs), with tags kept to see titles. */
async function cell(text: (path: string) => Promise<string>, sampleNumber: string, path = "/samples?scope=all") {
  const html = await text(path);
  const row = html.split("<tr").find((r) => r.includes(`>${sampleNumber}<`));
  if (row === undefined) throw new Error(`no row for ${sampleNumber}`);
  const td = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]!).find((c) => /specimens?<\/(a|span)>/.test(c));
  if (td === undefined) throw new Error(`no Specimens cell for ${sampleNumber}`);
  return [...td.matchAll(/<div>([\s\S]*?)<\/div>/g)].map((m) => m[1]!);
}
/** The text a row shows: tags removed until none is left (one pass could join "<scr<b>ipt>" into a tag), spaces collapsed. */
const plain = (html: string) => {
  let text = html;
  for (let prev = ""; prev !== text; ) {
    prev = text;
    text = text.replace(/<[^>]*>/g, "");
  }
  return text.replace(/\s+/g, " ").trim();
};

describe("the Specimens cell's lines", () => {
  it("shows each stage above zero, in order, after the total", async () => {
    const { text } = await setup();
    const lines = (await cell(text, "12")).map(plain);
    expect(lines).toEqual([
      "6 specimens",
      f.identifiedByExpertCount(2),
      f.identifiedByVolunteerCount(1),
      f.printedNotIdentifiedCount(2),
      f.labelsReadyCount(1),
    ]);
  });

  it("shows no line for a stage at zero: a sample with everything on paper and nothing named shows one", async () => {
    const { text } = await setup();
    expect((await cell(text, "7")).map(plain)).toEqual(["1 specimen", f.printedNotIdentifiedCount(1)]);
  });

  it("held back: the places a blocking flag holds, then the flag's name, with its explanation on hover", async () => {
    const { text } = await setup();
    const lines = await cell(text, "OBAS-00682");
    expect(lines.map(plain)).toEqual(["3 specimens", `${f.labelsHeldBackCount(3)} (${en.listings.status.flag.missing_required_field})`]);
    expect(lines[1]).toContain(`<span title="${en.qcInstructions.missing_required_field}">${en.listings.status.flag.missing_required_field}</span>`);
    // Plain text, not a link.
    expect(lines[1]).not.toContain("<a ");
  });

  it("a sample with some labels on paper and the rest held back shows both, printed before held back", async () => {
    const { text } = await setup();
    const lines = (await cell(text, "3")).map(plain);
    expect(lines[1]).toBe(f.printedNotIdentifiedCount(1));
    expect(lines[2]).toMatch(new RegExp(`^${f.labelsHeldBackCount(3)} \\(`));
  });

  it("awaiting a place: a released settled sample the nightly has not placed, with its explanation on hover", async () => {
    const { text } = await setup();
    const lines = await cell(text, "5");
    expect(lines.map(plain)).toEqual(["2 specimens", f.labelsAwaitingPlaceCount(2)]);
    expect(lines[1]).toContain(`title="${en.record.sample.printRelease.awaitingPlace}"`);
  });

  it("never printed: a settled sample nobody released", async () => {
    const { text } = await setup();
    expect((await cell(text, "9")).map(plain)).toEqual(["2 specimens", f.neverPrintedCount(2)]);
  });

  it("shows no heads-up flag anywhere in the cell until beeline-oxqm", async () => {
    const { text, ids } = await setup();
    // It does carry one.
    expect(await text("/samples?scope=all&qc=warning")).toContain(`href="/samples/${ids.heads}"`);
    const lines = await cell(text, "8");
    expect(lines.map(plain)).toEqual(["1 specimen", f.printedNotIdentifiedCount(1)]);
    // The kind appears among the menu's options, but nowhere in the rows.
    const html = await text("/samples?scope=all");
    expect(html.slice(html.indexOf("<tbody"))).not.toContain(en.listings.status.flag.missing_recommended_field);
  });

  it("no longer says 'waiting on labels'", async () => {
    const { text } = await setup();
    expect(await text("/samples?scope=all")).not.toContain("waiting on labels");
  });
});

describe("the Flags column folded into the Specimens column", () => {
  it("has no Flags column, no chips and no order by flags", async () => {
    const { text } = await setup();
    const html = await text("/samples?scope=all");
    expect(html).not.toContain("flag-chips");
    expect(html).not.toMatch(/<th[^>]*>\s*(<[^>]*>\s*)*Flags/);
    expect(html).not.toContain("sort=flags");
    // The API still takes it, and a page asked for it shows the order really in force.
    expect([...SAMPLE_SORT_KEYS]).toContain("flags");
    const asked = await text("/samples?scope=all&sort=flags&dir=desc");
    expect(asked).not.toContain("sort=flags");
  });

  it("offers its two filters in the Specimens column's menu, and they still filter", async () => {
    const { text, ids } = await setup();
    const html = await text("/samples?scope=all");
    const menu = html.slice(html.indexOf(`>${en.listings.samples.colSpecimens}<`));
    expect(menu).toContain('name="qc"');
    expect(menu).toContain('name="flag"');
    const row = (id: number) => `href="/samples/${id}"`;
    const blocking = await text("/samples?scope=all&qc=blocking");
    expect(blocking).toContain(row(ids.held));
    expect(blocking).not.toContain(row(ids.done));
    // The page chosen by the flag roll-up still shows the held-back line and its flag names.
    const chosen = await cell(text, "OBAS-00682", "/samples?scope=all&qc=blocking");
    expect(chosen.map(plain)).toEqual(["3 specimens", `${f.labelsHeldBackCount(3)} (${en.listings.status.flag.missing_required_field})`]);
    const kind = await text("/samples?scope=all&flag=missing_required_field");
    expect(kind).toContain(row(ids.held));
    expect(kind).toContain(row(ids.part));
    expect(kind).not.toContain(row(ids.mix));
    // The Specimens column reads as filtered while one is in force.
    expect(kind).toContain(`${en.listings.filters.flagKind}: ${en.listings.status.flag.missing_required_field}`);
  });
});

describe("the flags a filtered row names (beeline-8jj2.4)", () => {
  const flagged = (name: string) => `${f.flaggedNames}: ${name}`;
  const missing = en.listings.status.flag.missing_required_field;

  it("says nothing about a blocked sample whose places are all printed, without a flag filter", async () => {
    const { text } = await setup();
    expect((await cell(text, "6")).map(plain)).toEqual(["1 specimen", f.printedNotIdentifiedCount(1)]);
  });

  it("under qc=blocking, names its blocking flags quietly, each with its explanation on hover", async () => {
    const { text } = await setup();
    const lines = await cell(text, "6", "/samples?scope=all&qc=blocking");
    expect(lines.map(plain)).toEqual(["1 specimen", f.printedNotIdentifiedCount(1), flagged(missing)]);
    expect(lines[2]).toContain(`<span title="${en.qcInstructions.missing_required_field}">${missing}</span>`);
    expect(lines[2]).not.toContain("<a ");
  });

  it("under flag=<kind>, names that kind", async () => {
    const { text } = await setup();
    expect((await cell(text, "6", "/samples?scope=all&flag=missing_required_field")).map(plain).at(-1)).toBe(flagged(missing));
  });

  it("a sample with places held back names its flags on that line only, never twice", async () => {
    const { text } = await setup();
    for (const path of ["/samples?scope=all&qc=blocking", "/samples?scope=all&flag=missing_required_field", "/samples?scope=all&qc=flagged"]) {
      const lines = (await cell(text, "OBAS-00682", path)).map(plain);
      expect(lines, path).toEqual(["3 specimens", `${f.labelsHeldBackCount(3)} (${missing})`]);
    }
  });

  it("keeps a heads-up flag hidden, unless the flag filter is for that kind", async () => {
    const { text } = await setup();
    const quiet = [ "1 specimen", f.printedNotIdentifiedCount(1)];
    expect((await cell(text, "8", "/samples?scope=all&qc=warning")).map(plain)).toEqual(quiet);
    expect((await cell(text, "8", "/samples?scope=all&qc=flagged")).map(plain)).toEqual(quiet);
    expect((await cell(text, "8", "/samples?scope=all&flag=missing_recommended_field")).map(plain)).toEqual([
      ...quiet,
      flagged(en.listings.status.flag.missing_recommended_field),
    ]);
  });

  it("under flag=<heads-up kind>, a sample with places held back names that kind alone on a second line", async () => {
    const { text } = await setup();
    const noCounty = en.listings.status.flag.missing_recommended_field;
    const lines = (await cell(text, "10", "/samples?scope=all&flag=missing_recommended_field")).map(plain);
    expect(lines).toEqual(["2 specimens", `${f.labelsHeldBackCount(2)} (${missing})`, flagged(noCounty)]);
    // Without the filter, or under one for a blocking kind, the heads-up flag stays hidden and nothing repeats.
    expect((await cell(text, "10")).map(plain)).toEqual(["2 specimens", `${f.labelsHeldBackCount(2)} (${missing})`]);
    expect((await cell(text, "10", "/samples?scope=all&flag=missing_required_field")).map(plain)).toEqual(["2 specimens", `${f.labelsHeldBackCount(2)} (${missing})`]);
  });
});
