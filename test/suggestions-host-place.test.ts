import { describe, expect, it } from "vitest";
import { createKysely } from "../src/db.js";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { ACTING_COOKIE, IMPERSONATING_COOKIE } from "../src/app/acting.js";
import { en } from "../src/app/messages/en.js";
import { ALL, EMPTY_QUERY, STAFF_READER, listSamples, listSpecimens, type Reader } from "../src/app/listings.js";
import { indexLoaded, searchLoaded as search } from "../src/app/islands/combobox-model.js";
import { refreshPlantCommonNames } from "../src/plant-common-names.js";
import { createMemoryDb, insertCleanSample, scratchPaths } from "./helpers.js";

/**
 * The host plant and place lists the listings' filter boxes offer
 * (src/app/suggestions.ts, beeline-f32m and beeline-y2ic): what is offered,
 * what is withheld from whom, and that every offered value, filled in and
 * applied, finds a sample.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};

type Suggestion = { value: string; note?: string };

async function fixture() {
  const { instance, conn } = await createMemoryDb();
  const person = async (name: string) => {
    const [given, family] = name.split(" ");
    const [[id]] = (await (
      await conn.run(`INSERT INTO person (display_name, given_name, family_name) VALUES ('${name}', '${given}', '${family}') RETURNING entity_id`)
    ).getRows()) as [[number]];
    return Number(id);
  };
  const vera = await person("Vera Volunteer");
  const wes = await person("Wes Walker");
  const sam = await person("Sam Staff");
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${sam})`);
  // Vera may act for Wes.
  await conn.run(`INSERT INTO person_delegate (person_id, acts_for_id, granted_by) VALUES (${vera}, ${wes}, 'peter')`);

  // Plants: one species with a common name, one retired with nothing after it.
  await conn.run(
    `INSERT INTO inat_taxon (inat_taxon_id, name, rank, rank_level, parent_id, is_active, preferred_common_name)
     VALUES (10, 'Rosaceae', 'family', 30, NULL, true, NULL), (11, 'Rubus', 'genus', 20, 10, true, NULL),
            (12, 'Rubus ursinus', 'species', 10, 11, true, 'Pacific blackberry'),
            (13, 'Salvia', 'genus', 20, NULL, true, NULL)`,
  );
  await conn.run(`INSERT INTO inat_taxon_ancestor VALUES (10, 10, 0), (11, 11, 0), (11, 10, 1), (12, 12, 0), (12, 11, 1), (12, 10, 2), (13, 13, 0)`);
  await refreshPlantCommonNames(conn);

  let n = 0;
  const sample = async (collector: number, over: Record<string, string> = {}) =>
    insertCleanSample(conn, { collector_id: String(collector), sample_number: `'S-${++n}'`, ...over });
  const withAreaSource = async (id: number, source: string, sourceId: string, kind: string, name: string) => {
    await conn.run(
      `INSERT INTO area (source, source_id, kind, name, geom, gazetteer_build) VALUES ('${source}', '${sourceId}', '${kind}', '${name}', 'POINT (0 0)'::GEOMETRY, 'test')
       ON CONFLICT DO NOTHING`,
    );
    await conn.run(
      `INSERT INTO sample_area_derivation (sample_id, latitude, longitude, gazetteer_build, rule_version, derived_at) VALUES (${id}, 44.5646, -123.2620, 'test', 1, current_timestamp)
       ON CONFLICT DO NOTHING`,
    );
    await conn.run(`INSERT INTO sample_area (sample_id, area_source, area_source_id) VALUES (${id}, '${source}', '${sourceId}')`);
  };

  // HOSTS. Two samples on one plant, spelled two ways; a plant observed under a name that is no taxon's; one in lower case that
  // spells the first plant's current name; a plant known only by its genus; and no host.
  await sample(wes, { host_inat_taxon_id: "12", host_name_as_observed: "'Rubus ursinus'", host_rank: "'species'" });
  await sample(wes, { host_inat_taxon_id: "12", host_name_as_observed: "'Rubus vitifolius'", host_rank: "'species'" });
  await sample(wes, { host_name_as_observed: "'Blackberry vine'" });
  await sample(wes, { host_name_as_observed: "'rubus ursinus'" });
  await sample(wes, { host_inat_taxon_id: "13", host_name_as_observed: "'Salvia'", host_rank: "'genus'" });
  await sample(wes);

  // PLACES. Wes's public samples; Vera's samples that are withheld from everyone but her (and staff).
  await sample(wes, { locality: "'Corvallis Mill Race'", county: "'Benton'", state_province: "'OR'" });
  await sample(wes, { locality: "'Benton Plains'", county: "'Benton'", state_province: "'WA'" });
  await sample(wes, { locality: "'Shared Meadow'", county: "'Lane'", state_province: "'OR'" });
  await sample(wes, { locality: "'Victoria Park'", county: "'Capital'", state_province: "'BC'", country: "'CAN'" });
  const ankeny = await sample(wes, { locality: "'Ankeny Marsh'", county: "'Marion'" });
  await withAreaSource(ankeny, "usfws", "13588", "refuge", "ANKENY NATIONAL WILDLIFE REFUGE");
  const valley = await sample(wes, { locality: "'Valley Floor'", county: "'Polk'" });
  await withAreaSource(valley, "epa-cec", "7.1.9", "ecoregion", "Willamette Valley");
  await withAreaSource(valley, "census", "41053", "county", "Polk County");

  const hollow = await sample(vera, { locality: "'Hidden Hollow'", county: "'Linn'", geoprivacy: "'obscured'" });
  await withAreaSource(hollow, "wilderness.net", "99", "wilderness", "Hidden Wilderness");
  await sample(vera, { locality: "'Shared Meadow'", county: "'Lane'", geoprivacy: "'obscured'" });
  await sample(vera, { locality: "'Secret Spot'", county: "'Secret'", geoprivacy: "'private'" });
  await sample(vera, { locality: "'Pollinator Patch'", county: "'Douglas'", taxon_geoprivacy: "'obscured'" });
  // A sample Wes may not see, that is Wes's own: he is offered it.
  await sample(wes, { locality: "'Wes Private Hill'", county: "'Hood River'", geoprivacy: "'obscured'" });

  // A locality on a sample withheld from strangers in one county (private: no county either) and on an open sample in another.
  await sample(vera, { locality: "'Split Rail Trail'", county: "'Alpha'", geoprivacy: "'private'" });
  await sample(wes, { locality: "'Split Rail Trail'", county: "'Beta'" });
  // A protected plant that is private: the county goes too. (Pollinator Patch above is an obscured one: the county stays.)
  await sample(vera, { locality: "'Taxon Hollow'", county: "'Tprivate'", taxon_geoprivacy: "'private'" });
  // Wes is the second collector of a sample withheld from everyone else.
  const cove = await sample(vera, { locality: "'Second Collector Cove'", county: "'Cove'", geoprivacy: "'private'" });
  await conn.run(`INSERT INTO sample_collector (sample_id, person_id, position) VALUES (${cove}, ${wes}, 2)`);
  // An area holding one withheld and one open sample.
  const mixedHidden = await sample(vera, { locality: "'Mixed Hidden'", county: "'Mixy'", geoprivacy: "'obscured'" });
  await withAreaSource(mixedHidden, "osm", "relation/1", "park", "Mixed Park");
  const mixedOpen = await sample(wes, { locality: "'Mixed Open'", county: "'Mixy'" });
  await withAreaSource(mixedOpen, "osm", "relation/1", "park", "Mixed Park");

  await conn.run(
    `INSERT INTO specimen (sample_id, specimen_number, field_number) SELECT entity_id, 1, concat('9', lpad(CAST(entity_id AS TEXT), 7, '0')) FROM sample`,
  );
  const db = createKysely(instance);
  const appFor = async (personId: number | null, environment: "sandbox" | "development" = "sandbox") =>
    createApp({
      ...(await scratchPaths()),
      db,
      config: { environment, origin: "http://localhost:3055" },
      inat: unusedInat,
      resolveSession: async () => (personId === null ? null : { personId, login: "who", iconUrl: null }),
    });
  const listOf = async (app: Awaited<ReturnType<typeof appFor>>, kind: string, cookie?: string) => {
    const res = await app.request(`/suggestions/${kind}.json`, cookie === undefined ? {} : { headers: { cookie } });
    expect(res.status).toBe(200);
    return { res, list: (await res.json()) as Suggestion[] };
  };
  return { db, vera, wes, sam, appFor, listOf };
}

const reader = (personId: number, staff = false): Reader => ({ staff, personIds: staff ? [] : [personId] });

describe("the host plant suggestion list", () => {
  it("offers each plant once, by its current name with the common name beside it, and a name no taxon answers to as observed", async () => {
    const { appFor, listOf, sam } = await fixture();
    const { list, res } = await listOf(await appFor(sam), "host-plants");
    expect(res.headers.get("cache-control")).toBe("private, max-age=600");
    expect(res.headers.get("vary")).toContain("Cookie");
    expect(list).toEqual([
      { value: "Blackberry vine" },
      { value: "Rubus ursinus", note: "pacific blackberry" },
      { value: "Salvia" },
    ]);
  });

  it("never offers two rows that fill the same text, whatever the case", async () => {
    const { appFor, listOf, sam } = await fixture();
    const { list } = await listOf(await appFor(sam), "host-plants");
    const keys = list.map((s) => s.value.toLowerCase());
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("is the same for staff and a volunteer", async () => {
    const { appFor, listOf, sam, vera } = await fixture();
    expect((await listOf(await appFor(sam), "host-plants")).list).toEqual((await listOf(await appFor(vera), "host-plants")).list);
  });

  it("offers a value that, filled in and applied, finds a sample, on both listings and for every reader", async () => {
    const { appFor, listOf, db, sam, vera, wes } = await fixture();
    const { list } = await listOf(await appFor(sam), "host-plants");
    expect(list.length).toBeGreaterThan(0);
    for (const who of [reader(sam, true), reader(vera), reader(wes)]) {
      for (const s of list) {
        const query = { ...EMPTY_QUERY, scope: ALL, host: s.value };
        expect((await listSamples(db, query, sam, who)).total, `${s.value} on samples`).toBeGreaterThan(0);
        expect((await listSpecimens(db, query, sam, who)).total, `${s.value} on specimens`).toBeGreaterThan(0);
      }
    }
  });

  it("finds a plant by its common name in the box, and fills the scientific name", () => {
    const options = [{ value: "Blackberry vine" }, { value: "Rubus ursinus", note: "pacific blackberry" }, { value: "Salvia" }];
    expect(search(indexLoaded(options), "blackberry").map((o) => o.value)).toEqual(["Blackberry vine", "Rubus ursinus"]);
    expect(search(indexLoaded(options), "pacific bl").map((o) => o.value)).toEqual(["Rubus ursinus"]);
    expect(search(indexLoaded(options), "rub").map((o) => o.value)).toEqual(["Rubus ursinus"]);
  });
});

describe("the place suggestion list", () => {
  const values = (list: Suggestion[]) => list.map((s) => s.value);

  it("is kept by nobody: its address is the same for every reader and for the person they act for", async () => {
    const { appFor, listOf, vera } = await fixture();
    const { res } = await listOf(await appFor(vera), "places");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("vary")).toContain("Cookie");
  });

  it("is refused to someone who is not signed in", async () => {
    const { appFor } = await fixture();
    const res = await (await appFor(null)).request("/suggestions/places.json");
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).not.toContain("json");
  });

  it("gives a stranger a locality's open sample's county and never the county of its withheld sample", async () => {
    const { appFor, listOf, wes, vera, sam } = await fixture();
    const stranger = (await listOf(await appFor(wes), "places")).list;
    // Wes is no collector of the withheld one: the locality carries Beta's note, and Alpha is named nowhere.
    expect(stranger.filter((x) => x.value === "Split Rail Trail")).toEqual([{ value: "Split Rail Trail", note: "Beta County, OR" }]);
    expect(JSON.stringify(stranger)).not.toContain("Alpha");
    // Its own collector, and staff, have both rows.
    for (const person of [vera, sam]) {
      const list = (await listOf(await appFor(person), "places")).list;
      expect(list.filter((x) => x.value === "Split Rail Trail").map((x) => x.note).sort()).toEqual(["Alpha County, OR", "Beta County, OR"].sort());
    }
  });

  it("drops the county of a private protected plant's sample too, and keeps the county of an obscured one's", async () => {
    const { appFor, listOf, wes, sam } = await fixture();
    const stranger = (await listOf(await appFor(wes), "places")).list;
    const text = JSON.stringify(stranger);
    expect(text).not.toContain("Taxon Hollow");
    expect(text).not.toContain("Tprivate");
    expect(values(stranger)).not.toContain("Pollinator Patch");
    expect(values(stranger)).toContain("Douglas County, OR");
    const staff = JSON.stringify((await listOf(await appFor(sam), "places")).list);
    expect(staff).toContain("Taxon Hollow");
    expect(staff).toContain("Tprivate County, OR");
  });

  it("offers a withheld sample's place to its second collector", async () => {
    const { appFor, listOf, wes, vera } = await fixture();
    const second = (await listOf(await appFor(wes), "places")).list;
    expect(second).toContainEqual({ value: "Second Collector Cove", note: "Cove County, OR" });
    const first = (await listOf(await appFor(vera), "places")).list;
    expect(first).toContainEqual({ value: "Second Collector Cove", note: "Cove County, OR" });
  });

  it("offers an area that holds an open sample as well as a withheld one, and not one that holds only a withheld one", async () => {
    const { appFor, listOf, wes } = await fixture();
    const list = (await listOf(await appFor(wes), "places")).list;
    expect(list).toContainEqual({ value: "Mixed Park", note: "park or reserve" });
    expect(values(list)).not.toContain("Hidden Wilderness");
    // The withheld sample's locality is not offered through the area either.
    expect(values(list)).not.toContain("Mixed Hidden");
    expect(values(list)).toContain("Mixed Open");
  });

  it("gives staff who view as a volunteer that volunteer's list, through the app's own switch", async () => {
    const { appFor, listOf, sam, vera, wes } = await fixture();
    const staffApp = await appFor(sam);
    const asStaff = (await listOf(staffApp, "places")).list;
    expect(values(asStaff)).toContain("Wes Private Hill");
    const viewing = (await listOf(staffApp, "places", `${IMPERSONATING_COOKIE}=${encodeURIComponent("Vera Volunteer")}`)).list;
    expect(viewing).toEqual((await listOf(await appFor(vera), "places")).list);
    expect(values(viewing)).not.toContain("Wes Private Hill");
    expect(values(viewing)).toContain("Hidden Hollow");
    void wes;
  });

  it.each(["staff", "collector", "stranger"] as const)("offers a %s the localities, notes and counties of the Place cells that reader's own listing shows, and no others", async (who) => {
    const { appFor, listOf, db, sam, vera, wes } = await fixture();
    const [person, rdr] = who === "staff" ? [sam, reader(sam, true)] : who === "collector" ? [vera, reader(vera)] : [wes, reader(wes)];
    // Wes is the stranger to Vera's withheld samples; Vera collects them, staff see all.
    const list = (await listOf(await appFor(person), "places")).list;
    // The cell says "Benton, OR" and the note says "Benton County, OR": the same county and state, built here from the cell's own fields.
    const rows = (await listSamples(db, { ...EMPTY_QUERY, scope: ALL }, person, rdr, { limit: 1000, offset: 0 })).rows;
    const region = (code: string | null) => (code === null || !Object.hasOwn(en.combobox.regions, code) ? undefined : en.combobox.regions[code]);
    const expected = new Set<string>();
    const entry = (value: string, note: string | undefined) => expected.add(`${value}\u0000${note ?? ""}`);
    for (const r of rows) {
      const state = (r.state_province ?? "").trim();
      const county = (r.county ?? "").trim();
      const at = state === "" ? "" : `, ${state}`;
      if (state !== "") entry(state, region(state));
      if (county !== "") entry(`${county}${r.country === "USA" ? " County" : ""}${at}`, region(state));
      if ((r.locality ?? "").trim() !== "") entry(r.locality!.trim(), county === "" ? state || undefined : `${county}${r.country === "USA" ? " County" : ""}${at}`);
    }
    const areaNotes = new Set(Object.values(en.combobox.areaKind));
    const offered = new Set(list.filter((x) => !areaNotes.has(x.note ?? "")).map((x) => `${x.value}\u0000${x.note ?? ""}`));
    expect([...offered].sort()).toEqual([...expected].sort());
    expect(offered.size).toBeGreaterThan(15);
  });

  it("offers states, then counties, then areas, then localities, each alphabetical, with the words that tell them apart", async () => {
    const { appFor, listOf, sam } = await fixture();
    const { list } = await listOf(await appFor(sam), "places");
    expect(list.slice(0, 3)).toEqual([
      { value: "BC", note: "British Columbia" },
      { value: "OR", note: "Oregon" },
      { value: "WA", note: "Washington" },
    ]);
    const at = (v: string) => values(list).indexOf(v);
    // Benton is in two states, so two counties; a US county says "County", a regional district does not.
    expect(list).toContainEqual({ value: "Benton County, OR", note: "Oregon" });
    expect(list).toContainEqual({ value: "Benton County, WA", note: "Washington" });
    expect(list).toContainEqual({ value: "Capital, BC", note: "British Columbia" });
    // An area by the name a page shows, with what it is; a county area is the county's own row, not an area's.
    expect(list).toContainEqual({ value: "Ankeny National Wildlife Refuge", note: "wildlife refuge" });
    expect(list).toContainEqual({ value: "Willamette Valley", note: "ecoregion" });
    expect(list).toContainEqual({ value: "Hidden Wilderness", note: "wilderness" });
    expect(values(list)).not.toContain("Polk County");
    // A locality with its county and state.
    expect(list).toContainEqual({ value: "Corvallis Mill Race", note: "Benton County, OR" });
    expect(at("WA")).toBeLessThan(at("Benton County, OR"));
    expect(at("Capital, BC")).toBeLessThan(at("Ankeny National Wildlife Refuge"));
    expect(at("Willamette Valley")).toBeLessThan(at("Benton Plains"));
    // No counts: a row holds a value and perhaps a note, and nothing else.
    for (const row of list) expect(Object.keys(row).every((k) => k === "value" || k === "note")).toBe(true);
  });

  it("keeps a withheld sample's place from a volunteer who did not collect it, and gives it to its collector and to staff", async () => {
    const { appFor, listOf, sam, vera, wes } = await fixture();
    const asWes = values((await listOf(await appFor(wes), "places")).list);
    const asVera = values((await listOf(await appFor(vera), "places")).list);
    const asSam = values((await listOf(await appFor(sam), "places")).list);
    for (const hidden of ["Hidden Hollow", "Hidden Wilderness", "Secret Spot", "Secret County, OR", "Pollinator Patch"]) {
      expect(asWes, `${hidden} offered to a stranger`).not.toContain(hidden);
      expect(asVera, `${hidden} offered to its collector`).toContain(hidden);
      expect(asSam, `${hidden} offered to staff`).toContain(hidden);
    }
    // A place that a visible sample also has is offered to everyone, though a withheld sample has it too.
    for (const list of [asWes, asVera, asSam]) expect(list).toContain("Shared Meadow");
    // Where iNaturalist still shows the county of an obscured sample, so does the list; the state always.
    expect(asWes).toContain("Linn County, OR");
    expect(asWes).toContain("OR");
    // The reader's own withheld sample is theirs to be offered.
    expect(asWes).toContain("Wes Private Hill");
    expect(asVera).not.toContain("Wes Private Hill");
    // Everything a stranger is offered, staff are offered.
    for (const v of asWes) expect(asSam).toContain(v);
  });

  it("gives the person someone acts for their list, not the one the signed-in person has alone", async () => {
    const { appFor, listOf, vera, wes } = await fixture();
    const app = await appFor(vera);
    const alone = values((await listOf(app, "places")).list);
    const acting = values((await listOf(app, "places", `${ACTING_COOKIE}=${encodeURIComponent("Wes Walker")}`)).list);
    expect(alone).toContain("Hidden Hollow");
    expect(alone).not.toContain("Wes Private Hill");
    // Acting for Wes reads as Wes does, and Vera's own samples stay hers (a delegate reads a household's records as the household).
    expect(acting).toContain("Wes Private Hill");
    expect(acting).toContain("Hidden Hollow");
    void wes;
  });

  it("offers only values that, filled in and applied by the same reader, find a sample, on both listings", async () => {
    const { appFor, listOf, db, sam, vera, wes } = await fixture();
    for (const [who, person] of [
      [reader(sam, true), sam],
      [reader(vera), vera],
      [reader(wes), wes],
    ] as const) {
      const { list } = await listOf(await appFor(person), "places");
      expect(list.length).toBeGreaterThan(10);
      for (const s of list) {
        const query = { ...EMPTY_QUERY, scope: ALL, place: s.value };
        expect((await listSamples(db, query, person, who)).total, `${s.value} on samples`).toBeGreaterThan(0);
        expect((await listSpecimens(db, query, person, who)).total, `${s.value} on specimens`).toBeGreaterThan(0);
      }
    }
    void STAFF_READER;
  });

  it("finds a county in its own state through its state, which is a second word to find", async () => {
    const { db, sam } = await fixture();
    const find = async (place: string) =>
      (await listSamples(db, { ...EMPTY_QUERY, scope: ALL, place }, sam, STAFF_READER)).rows.map((r) => r.locality).sort();
    expect(await find("Benton County, WA")).toEqual(["Benton Plains"]);
    expect(await find("Capital, BC")).toEqual(["Victoria Park"]);
  });

  it("is searched by its note as well as its value, value first", () => {
    const options = [
      { value: "OR", note: "Oregon" },
      { value: "Benton County, OR", note: "Oregon" },
      { value: "Benton Plains", note: "Benton County, WA" },
      { value: "Corvallis Mill Race", note: "Benton County, OR" },
    ];
    expect(search(indexLoaded(options), "benton").map((o) => o.value)).toEqual(["Benton County, OR", "Benton Plains", "Corvallis Mill Race"]);
    expect(search(indexLoaded(options), "oregon").map((o) => o.value)).toEqual(["OR", "Benton County, OR"]);
  });

  it("shows at most fifty at once", () => {
    const many = Array.from({ length: 400 }, (_, i) => ({ value: `Locality ${i}` }));
    expect(search(indexLoaded(many), "loc")).toHaveLength(50);
  });
});

describe("the boxes on the listings", () => {
  it.each(["/samples", "/specimens"])("%s draws the host plant and place boxes as comboboxes that name their lists", async (path) => {
    const { appFor, sam } = await fixture();
    const body = await (await (await appFor(sam)).request(`${path}?scope=all`)).text();
    for (const [id, src] of [
      ["host", "/suggestions/host-plants.json"],
      ["place", "/suggestions/places.json"],
    ]) {
      const at = body.indexOf(`src="${src}"`);
      expect(at, `${id} on ${path}`).toBeGreaterThan(0);
      const box = body.slice(body.lastIndexOf("<beeline-combobox", at), body.indexOf("</beeline-combobox>", at));
      expect(box).toContain('free=""');
      expect(box).toContain(`name="${id}"`);
      expect(box).not.toContain("<datalist");
    }
  });
});
