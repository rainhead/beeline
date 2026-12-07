import { describe, expect, it } from "vitest";
import { Kysely } from "kysely";
import { DuckDbDialect } from "kysely-duckdb";
import type { Dialect } from "kysely";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { LISTING, listingHref, EMPTY_QUERY, parseListingQuery } from "../src/app/listings.js";
import { en } from "../src/app/messages/en.js";
import type { Database } from "../src/model.js";
import { createMemoryDb, insertCleanSample, rows, scratchPaths } from "./helpers.js";

/**
 * The `sample` filter of the Specimens listing and the Samples listing's Specimens cell that links to it
 * (beeline-8jj2.3). Invented people and sample numbers only.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};

/**
 * Four samples: `two` with two specimens (on paper: a specimen no print run holds was imported), `one` with a single
 * specimen, `waiting` declared three specimens and holding none (nothing has printed), and `other` with a specimen that
 * must stay out of the others' lists.
 */
async function setup() {
  const { instance, conn } = await createMemoryDb();
  const db = new Kysely<Database>({ dialect: new DuckDbDialect({ database: instance, tableMappings: {} }) as unknown as Dialect });
  const staff = ((await rows(conn, `INSERT INTO person (display_name, given_name, family_name) VALUES ('Sam Staff', 'Sam', 'Staff') RETURNING entity_id`))[0] as [number])[0];
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${staff})`);
  const sample = (number: string, count: number) => insertCleanSample(conn, { collector_id: String(staff), sample_number: `'${number}'`, specimen_count: String(count) });
  const two = await sample("T-2", 2);
  const one = await sample("T-1", 1);
  const waiting = await sample("T-W", 3);
  const other = await sample("T-O", 1);
  let field = 27000001;
  for (const [id, n] of [[two, 2], [one, 1], [other, 1]] as const) {
    for (let i = 1; i <= n; i++) await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${id}, ${i}, '${field++}')`);
  }
  const app = createApp({
    ...(await scratchPaths()),
    db,
    config: { environment: "sandbox" as const, origin: "http://localhost:3054" },
    inat: unusedInat,
    resolveSession: async () => ({ personId: staff, login: "staff", iconUrl: null }),
  });
  const text = async (path: string) => {
    const res = await app.request(path);
    expect(res.status, path).toBe(200);
    return res.text();
  };
  return { two, one, waiting, other, text };
}

const fieldNumbers = (html: string) => [...html.matchAll(/>(2700000\d)</g)].map((m) => m[1]!).filter((v, i, all) => all.indexOf(v) === i);
const link = (id: number) => `href="/specimens?scope=all&amp;sample=${id}"`;
/** The text of the Specimens cell in the row that links to, or names, the sample; tags dropped to compare text in a test. */
const rowOf = (html: string, sampleNumber: string) => {
  const row = html.split("<tr").find((r) => r.includes(`>${sampleNumber}<`));
  if (row === undefined) throw new Error(`no row for ${sampleNumber}`);
  return row;
};

describe("the sample filter on the Specimens listing", () => {
  it("lists only that sample's specimens", async () => {
    const { two, one, text } = await setup();
    expect(fieldNumbers(await text(`/specimens?scope=all&sample=${two}`))).toEqual(["27000001", "27000002"]);
    expect(fieldNumbers(await text(`/specimens?scope=all&sample=${one}`))).toEqual(["27000003"]);
    expect(fieldNumbers(await text("/specimens?scope=all"))).toHaveLength(4);
  });

  it("ignores anything but digits", async () => {
    const { text } = await setup();
    for (const bad of ["abc", "1e3", "-4", "12.5", "", "%201", "1".repeat(16)]) {
      expect(parseListingQuery(new URLSearchParams(`sample=${bad}`), { atlasCodes: [] }).sample, bad).toBe("");
      const html = await text(`/specimens?scope=all&sample=${bad}`);
      expect(fieldNumbers(html), bad).toHaveLength(4);
      expect(html, bad).not.toContain("chip-remove");
    }
  });

  it("shows a pill naming the sample by its number, which clears it, and Clear all clears it", async () => {
    const { two, text } = await setup();
    const html = await text(`/specimens?scope=all&sample=${two}`);
    expect(html).toMatch(/<span class="chip">\s*Sample: T-2\s*<a href="\/specimens\?scope=all" aria-label="[^"]*" class="chip-remove">/);
    // Clear all, with the pill the only filter in force, goes to the plain listing too.
    expect(html.match(/href="\/specimens\?scope=all"/g)!.length).toBeGreaterThanOrEqual(2);
    const [pill] = LISTING.pills({ ...EMPTY_QUERY, sample: String(two) }, en, { grain: "specimen", atlasName: (c) => c, area: undefined, taxonPicked: false, placePicked: false, sampleName: "T-2" });
    expect(pill).toMatchObject({ key: "sample", label: "Sample", value: "T-2", clear: { sample: "" } });
    expect(listingHref("/specimens", { ...EMPTY_QUERY, scope: "all", sample: String(two) }, { ...LISTING.clearFilters, page: 1 })).toBe("/specimens?scope=all");
  });

  it("selects nothing on the Samples listing, and shows no pill there", async () => {
    const { two, text } = await setup();
    const html = await text(`/samples?scope=all&sample=${two}`);
    for (const n of ["T-2", "T-1", "T-W", "T-O"]) expect(html).toContain(`>${n}<`);
    expect(html).not.toContain("chip-remove");
  });
});

describe("the Samples listing's Specimens cell", () => {
  it("starts with the total, linked to that sample's specimens once a label is on paper", async () => {
    const { two, one, text } = await setup();
    const html = await text("/samples?scope=all");
    expect(rowOf(html, "T-2")).toContain(`${link(two)}`);
    expect(rowOf(html, "T-2")).toMatch(/<a class="nowrap" href="[^"]*">2 specimens<\/a>/);
    expect(rowOf(html, "T-1")).toMatch(/<a class="nowrap" href="[^"]*">1 specimen<\/a>/);
    expect(rowOf(html, "T-1")).toContain(link(one));
  });

  it("is plain text while nothing has printed, with the waiting line under it", async () => {
    const { waiting, text } = await setup();
    const row = rowOf(await text("/samples?scope=all"), "T-W");
    expect(row).toContain('<span class="nowrap">3 specimens</span>');
    expect(row).not.toContain(link(waiting));
    expect(row).toContain("3 waiting on labels");
  });
});
