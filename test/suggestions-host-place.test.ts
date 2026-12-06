import { describe, expect, it } from "vitest";
import { createKysely } from "../src/db.js";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { ACTING_COOKIE, IMPERSONATING_COOKIE } from "../src/app/acting.js";
import { en } from "../src/app/messages/en.js";
import { stateRows } from "../src/app/suggestions.js";
import { ALL, EMPTY_QUERY, placeProbes, STAFF_READER, listSamples, listSpecimens, squashSpace, withoutUnknownPlace, PLACE_PICK_MAX_CHARS, type ListingQuery, type Reader } from "../src/app/listings.js";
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

type Suggestion = { value: string; note?: string; kind?: string; key?: string };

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

  // PLACES THAT ARE AWKWARD TO WRITE BACK: a long locality; commas with no space, two spaces and a trailing one; whitespace at an
  // edge (a tab, a newline, a no-break space); a county stored with "County" and no comma; a state spelled out, not its code.
  await sample(wes, { locality: `'Long Locality ${"x".repeat(130)}'`, county: "'Longy'", state_province: "'OR'" });
  await sample(wes, { locality: "'A,B'", county: "'Commy'", state_province: "'OR'" });
  await sample(wes, { locality: "'A,  B'", county: "'Commy'", state_province: "'OR'" });
  await sample(wes, { locality: "'Tail,'", county: "'Commy'", state_province: "'OR'" });
  await sample(wes, { locality: "concat(chr(9), 'Edge Tab')", county: "'Commy'", state_province: "'OR'" });
  await sample(wes, { locality: "concat('Edge Line', chr(10))", county: "'Commy'", state_province: "'OR'" });
  await sample(wes, { locality: "concat('Nbsp', chr(160), 'Place', chr(160))", county: "'Commy'", state_province: "'OR'" });
  await sample(wes, { locality: "'Cloud Meadow'", county: "'Cloud County'", state_province: "'OR'" });
  await sample(wes, { locality: "'Spelled Out'", county: "'Stated'", state_province: "'Oregon'" });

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
  return { db, conn, vera, wes, sam, appFor, listOf };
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

/** The query that picking this suggestion makes: an area by its key, any other place by its text and kind (a locality has none in the list). */
const pickOf = (s: Suggestion): Partial<ListingQuery> =>
  s.kind === "area" ? { area: s.key! } : { place: s.value, placeKind: (s.kind ?? "locality") as ListingQuery["placeKind"] };

describe("the place suggestion list", () => {
  const values = (list: Suggestion[]) => list.map((s) => s.value);
  /** Whether the list offers this place: a locality is written with where it is, so by its name and a comma, or exactly. */
  const has = (list: Suggestion[], name: string) => list.some((s) => s.value === name || s.value.startsWith(`${name}, `));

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
    // Wes is no collector of the withheld one: the locality is written with Beta's county, and Alpha is named nowhere.
    expect(stranger.filter((x) => x.value.startsWith("Split Rail Trail"))).toEqual([{ value: "Split Rail Trail, Beta County, OR" }]);
    expect(JSON.stringify(stranger)).not.toContain("Alpha");
    // Its own collector, and staff, have both rows.
    for (const person of [vera, sam]) {
      const list = (await listOf(await appFor(person), "places")).list;
      expect(values(list).filter((v) => v.startsWith("Split Rail Trail")).sort()).toEqual(["Split Rail Trail, Alpha County, OR", "Split Rail Trail, Beta County, OR"]);
    }
  });

  it("drops the county of a private protected plant's sample too, and keeps the county of an obscured one's", async () => {
    const { appFor, listOf, wes, sam } = await fixture();
    const stranger = (await listOf(await appFor(wes), "places")).list;
    const text = JSON.stringify(stranger);
    expect(text).not.toContain("Taxon Hollow");
    expect(text).not.toContain("Tprivate");
    expect(text).not.toContain("Pollinator Patch");
    expect(values(stranger)).toContain("Douglas County, OR");
    const staff = JSON.stringify((await listOf(await appFor(sam), "places")).list);
    expect(staff).toContain("Taxon Hollow");
    expect(staff).toContain("Tprivate County, OR");
  });

  it("offers a withheld sample's place to its second collector", async () => {
    const { appFor, listOf, wes, vera } = await fixture();
    expect(values((await listOf(await appFor(wes), "places")).list)).toContain("Second Collector Cove, Cove County, OR");
    expect(values((await listOf(await appFor(vera), "places")).list)).toContain("Second Collector Cove, Cove County, OR");
  });

  it("offers an area that holds an open sample as well as a withheld one, and not one that holds only a withheld one", async () => {
    const { appFor, listOf, wes } = await fixture();
    const list = (await listOf(await appFor(wes), "places")).list;
    expect(list).toContainEqual({ value: "Mixed Park", note: "park or reserve", kind: "area", key: "osm:relation/1" });
    expect(has(list, "Hidden Wilderness")).toBe(false);
    // The withheld sample's locality is not offered through the area either.
    expect(has(list, "Mixed Hidden")).toBe(false);
    expect(has(list, "Mixed Open")).toBe(true);
  });

  it("tells two areas of one name apart by their notes, and keeps each its key", async () => {
    const { appFor, listOf, conn, sam } = await fixture();
    await conn.run(
      `INSERT INTO area (source, source_id, kind, name, geom, gazetteer_build) VALUES ('osm', 'relation/2', 'park', 'Mixed Park', 'POINT (0 0)'::GEOMETRY, 'test')`,
    );
    const [[id]] = (await (await conn.run(`SELECT sample_id FROM sample_area WHERE area_source_id = 'relation/1' LIMIT 1`)).getRows()) as [[number]];
    await conn.run(`INSERT INTO sample_area (sample_id, area_source, area_source_id) VALUES (${id}, 'osm', 'relation/2')`);
    const rows = (await listOf(await appFor(sam), "places")).list.filter((x) => x.value === "Mixed Park");
    expect(rows.map((r) => r.key).sort()).toEqual(["osm:relation/1", "osm:relation/2"]);
    expect(new Set(rows.map((r) => r.note)).size).toBe(2);
  });

  it("gives staff who view as a volunteer that volunteer's list, through the app's own switch", async () => {
    const { appFor, listOf, sam, vera } = await fixture();
    const staffApp = await appFor(sam);
    const asStaff = (await listOf(staffApp, "places")).list;
    expect(has(asStaff, "Wes Private Hill")).toBe(true);
    const viewing = (await listOf(staffApp, "places", `${IMPERSONATING_COOKIE}=${encodeURIComponent("Vera Volunteer")}`)).list;
    expect(viewing).toEqual((await listOf(await appFor(vera), "places")).list);
    expect(has(viewing, "Wes Private Hill")).toBe(false);
    expect(has(viewing, "Hidden Hollow")).toBe(true);
  });

  it.each(["staff", "collector", "stranger"] as const)("offers a %s the states, counties and localities of the Place cells that reader's own listing shows, and no others", async (who) => {
    const { appFor, listOf, db, sam, vera, wes } = await fixture();
    const [person, rdr] = who === "staff" ? [sam, reader(sam, true)] : who === "collector" ? [vera, reader(vera)] : [wes, reader(wes)];
    // Wes is the stranger to Vera's withheld samples; Vera collects them, staff see all.
    const list = (await listOf(await appFor(person), "places")).list;
    // The cell says "Benton, OR" and the list says "Benton County, OR": the same county and state, built here from the cell's own fields.
    const rows = (await listSamples(db, { ...EMPTY_QUERY, scope: ALL }, person, rdr, { limit: 1000, offset: 0 })).rows;
    const expected = new Set<string>();
    for (const r of rows) {
      const state = squashSpace(r.state_province ?? "");
      const county = squashSpace(r.county ?? "");
      const suffix = r.country === "USA" && !/ county$/i.test(county) ? " County" : "";
      const label = county === "" ? state : `${county}${suffix}${state === "" ? "" : `, ${state}`}`;
      if (state !== "") expected.add(Object.hasOwn(en.combobox.regions, state) ? en.combobox.regions[state]! : state);
      if (county !== "") expected.add(label);
      const locality = squashSpace(r.locality ?? "");
      if (locality !== "") expected.add(label === "" ? locality : `${locality}, ${label}`);
    }
    const offered = new Set(list.filter((x) => x.kind !== "area").map((x) => x.value));
    expect([...offered].sort()).toEqual([...expected].sort());
    expect(offered.size).toBeGreaterThan(15);
  });

  it("offers states by name with what they are and their code, then counties, then areas, then localities, each alphabetical", async () => {
    const { appFor, listOf, sam } = await fixture();
    const { list } = await listOf(await appFor(sam), "places");
    expect(list.slice(0, 3)).toEqual([
      { value: "British Columbia", note: "province, BC", kind: "state" },
      { value: "Oregon", note: "state, OR", kind: "state" },
      { value: "Washington", note: "state, WA", kind: "state" },
    ]);
    const at = (v: string) => values(list).indexOf(v);
    // Benton is in two states, so two counties; a US county says "County", a regional district does not.
    expect(list).toContainEqual({ value: "Benton County, OR", note: "Oregon", kind: "county" });
    expect(list).toContainEqual({ value: "Benton County, WA", note: "Washington", kind: "county" });
    expect(list).toContainEqual({ value: "Capital, BC", note: "British Columbia", kind: "county" });
    // An area by the name a page shows, with what it is and its key; a county area is the county's own row, not an area's.
    expect(list).toContainEqual({ value: "Ankeny National Wildlife Refuge", note: "wildlife refuge", kind: "area", key: "usfws:13588" });
    expect(list).toContainEqual({ value: "Willamette Valley", note: "ecoregion", kind: "area", key: "epa-cec:7.1.9" });
    expect(list).toContainEqual({ value: "Hidden Wilderness", note: "wilderness", kind: "area", key: "wilderness.net:99" });
    expect(values(list)).not.toContain("Polk County");
    // A locality says where it is, and has no kind of its own (the commonest, so left out of the list).
    expect(list).toContainEqual({ value: "Corvallis Mill Race, Benton County, OR" });
    expect(at("Washington")).toBeLessThan(at("Benton County, OR"));
    expect(at("Capital, BC")).toBeLessThan(at("Ankeny National Wildlife Refuge"));
    expect(at("Willamette Valley")).toBeLessThan(at("Benton Plains, Benton County, WA"));
    // No counts: a row holds a value, a note, a kind and an area's key, and nothing else.
    for (const row of list) expect(Object.keys(row).every((k) => ["value", "note", "kind", "key"].includes(k))).toBe(true);
  });

  it("puts a state whose name or code starts with the typed text first of all", async () => {
    const { appFor, listOf, sam } = await fixture();
    const { list } = await listOf(await appFor(sam), "places");
    const first = (q: string) => search(indexLoaded(list), q).map((o) => o.value);
    expect(first("washing")[0]).toBe("Washington");
    expect(first("or")[0]).toBe("Oregon");
    expect(first("wa")[0]).toBe("Washington");
  });

  it("keeps a withheld sample's place from a volunteer who did not collect it, and gives it to its collector and to staff", async () => {
    const { appFor, listOf, sam, vera, wes } = await fixture();
    const asWes = (await listOf(await appFor(wes), "places")).list;
    const asVera = (await listOf(await appFor(vera), "places")).list;
    const asSam = (await listOf(await appFor(sam), "places")).list;
    for (const hidden of ["Hidden Hollow", "Hidden Wilderness", "Secret Spot", "Secret County, OR", "Pollinator Patch"]) {
      expect(has(asWes, hidden), `${hidden} offered to a stranger`).toBe(false);
      expect(has(asVera, hidden), `${hidden} offered to its collector`).toBe(true);
      expect(has(asSam, hidden), `${hidden} offered to staff`).toBe(true);
    }
    // A place that a visible sample also has is offered to everyone, though a withheld sample has it too.
    for (const list of [asWes, asVera, asSam]) expect(has(list, "Shared Meadow")).toBe(true);
    // Where iNaturalist still shows the county of an obscured sample, so does the list; the state always.
    expect(values(asWes)).toContain("Linn County, OR");
    expect(values(asWes)).toContain("Oregon");
    // The reader's own withheld sample is theirs to be offered.
    expect(has(asWes, "Wes Private Hill")).toBe(true);
    expect(has(asVera, "Wes Private Hill")).toBe(false);
    // Everything a stranger is offered, staff are offered.
    for (const v of values(asWes)) expect(values(asSam)).toContain(v);
  });

  it("gives the person someone acts for their list, not the one the signed-in person has alone", async () => {
    const { appFor, listOf, vera } = await fixture();
    const app = await appFor(vera);
    const alone = (await listOf(app, "places")).list;
    const acting = (await listOf(app, "places", `${ACTING_COOKIE}=${encodeURIComponent("Wes Walker")}`)).list;
    expect(has(alone, "Hidden Hollow")).toBe(true);
    expect(has(alone, "Wes Private Hill")).toBe(false);
    // Acting for Wes reads as Wes does, and Vera's own samples stay hers (a delegate reads a household's records as the household).
    expect(has(acting, "Wes Private Hill")).toBe(true);
    expect(has(acting, "Hidden Hollow")).toBe(true);
  });

  it("offers only picks that stand: applied by the same reader, each finds a sample as the place itself, on both listings", { timeout: 240_000 }, async () => {
    const { appFor, listOf, db, sam, vera, wes } = await fixture();
    for (const [name, who, person] of [
      ["staff", reader(sam, true), sam],
      ["a collector", reader(vera), vera],
      ["a stranger", reader(wes), wes],
    ] as const) {
      const { list } = await listOf(await appFor(person), "places");
      expect(list.length, name).toBeGreaterThan(30);
      for (const row of list) {
        const query = { ...EMPTY_QUERY, scope: ALL, ...pickOf(row) };
        // The page's own reading of the address: a pick that found nothing would come back as the typed words (kind cleared).
        const read = await withoutUnknownPlace(db, query, who);
        const label = `${name}: ${row.value}`;
        if (row.kind !== "area") expect(read.placeKind, label).toBe(row.kind ?? "locality");
        expect((await listSamples(db, read, person, who)).total, `${label} on samples`).toBeGreaterThan(0);
        expect((await listSpecimens(db, read, person, who)).total, `${label} on specimens`).toBeGreaterThan(0);
      }
    }
  });

  it("offers the awkward places, and each reads back as its own place alone", async () => {
    const { appFor, listOf, db, wes } = await fixture();
    const list = (await listOf(await appFor(wes), "places")).list;
    const longOne = list.find((r) => r.value.startsWith("Long Locality"))!;
    expect(longOne.value.length).toBeGreaterThan(100);
    expect(longOne.value.length).toBeLessThanOrEqual(PLACE_PICK_MAX_CHARS);
    for (const v of ["A,B, Commy County, OR", "A,  B, Commy County, OR", "Tail,, Commy County, OR", "Edge Tab, Commy County, OR", "Edge Line, Commy County, OR", "Nbsp Place, Commy County, OR".replace("Nbsp P", "Nbsp\u00a0P")]) {
      expect(values(list).map(squashSpace), v).toContain(squashSpace(v));
    }
    // The whole long text is a place, through the address as the page parses it: it is not cut at the typed limit.
    const res = await (await appFor(wes)).request(`/samples?scope=all&place=${encodeURIComponent(longOne.value)}&place_kind=locality`);
    const html = await res.text();
    expect(html).toContain(`Place: ${longOne.value}`);
    expect(html).toMatch(/1 sample/);
    // "A,B" and "A,  B" are one place once written the same way: a pick of either finds both, and not "Tail,".
    for (const pick of ["A,B, Commy County, OR", "A, B, Commy County, OR"]) {
      const rows = (await listSamples(db, { ...EMPTY_QUERY, scope: ALL, place: pick, placeKind: "locality" }, wes, reader(wes))).rows;
      expect(rows.map((r) => squashSpace(r.locality ?? "")).sort(), pick).toEqual(["A, B", "A,B"]);
    }
    // Case does not stop a pick, nor does "County" in any case.
    for (const pick of ["benton county, or", "BENTON COUNTY, OR", "Benton, OR"]) {
      expect((await listSamples(db, { ...EMPTY_QUERY, scope: ALL, place: pick, placeKind: "county" }, wes, reader(wes))).total, pick).toBe(1);
      expect((await withoutUnknownPlace(db, { ...EMPTY_QUERY, scope: ALL, place: pick, placeKind: "county" }, reader(wes))).placeKind, pick).toBe("county");
    }
    // Whitespace at an edge does not stop a pick, nor does extra whitespace inside.
    for (const pick of ["Edge Tab, Commy County, OR", "  Edge   Tab , Commy,OR"]) {
      expect((await listSamples(db, { ...EMPTY_QUERY, scope: ALL, place: pick, placeKind: "locality" }, wes, reader(wes))).total, pick).toBe(1);
    }
  });

  it("offers a county once however the store spells it, and a state once however the store spells it", async () => {
    const { appFor, listOf, db, wes } = await fixture();
    const list = (await listOf(await appFor(wes), "places")).list;
    const v = values(list);
    // Stored "Cloud County" with no comma: "Cloud County, OR", never "Cloud County County, OR"; either form of it finds it.
    expect(v.filter((x) => x.startsWith("Cloud County"))).toEqual(["Cloud County, OR"]);
    expect(v.some((x) => /county county/i.test(x))).toBe(false);
    for (const place of ["Cloud County, OR", "Cloud, OR"]) {
      expect((await listSamples(db, { ...EMPTY_QUERY, scope: ALL, place, placeKind: "county" }, wes, reader(wes))).total, place).toBe(1);
    }
    // A state stored spelled out ("Oregon") and as its code ("OR") are one row, and either form is found by the pick.
    expect(v.filter((x) => x === "Oregon")).toHaveLength(1);
    expect(v.filter((x) => x === "OR")).toHaveLength(0);
    const byName = (await listSamples(db, { ...EMPTY_QUERY, scope: ALL, place: "Oregon", placeKind: "state" }, wes, reader(wes))).rows;
    expect(byName.map((r) => r.locality)).toContain("Spelled Out");
    expect(byName.map((r) => r.locality)).toContain("Corvallis Mill Race");
    expect(new Set(byName.map((r) => squashSpace(r.state_province ?? ""))).size).toBe(2);
  });

  it("finds a county in its own state through its state, which is a second word to find", async () => {
    const { db, sam } = await fixture();
    const find = async (place: string) =>
      (await listSamples(db, { ...EMPTY_QUERY, scope: ALL, place }, sam, STAFF_READER)).rows.map((r) => r.locality).sort();
    expect(await find("Benton County, WA")).toEqual(["Benton Plains"]);
    expect(await find("Capital, BC")).toEqual(["Victoria Park"]);
  });

  it("is searched by its note as well as its value, states first", () => {
    const options = [
      { value: "Oregon", note: "state, OR", kind: "state" },
      { value: "Washington", note: "state, WA", kind: "state" },
      { value: "Benton County, WA", note: "Washington", kind: "county" },
      { value: "Wallowa County, OR", note: "Oregon", kind: "county" },
      { value: "Wasco County, OR", note: "Oregon", kind: "county" },
      { value: "Washington County, OR", note: "Oregon", kind: "county" },
      { value: "Benton Plains, Benton County, WA" },
    ];
    const find = (q: string) => search(indexLoaded(options), q).map((o) => o.value);
    expect(find("washing")).toEqual(["Washington", "Washington County, OR", "Benton County, WA"]);
    expect(find("wa")).toEqual(["Washington", "Wallowa County, OR", "Wasco County, OR", "Washington County, OR", "Benton County, WA", "Benton Plains, Benton County, WA"]);
    expect(find("or")).toEqual(["Oregon", "Wallowa County, OR", "Wasco County, OR", "Washington County, OR"]);
    expect(find("oregon benton")).toEqual([]);
    expect(find("benton")).toEqual(["Benton County, WA", "Benton Plains, Benton County, WA"]);
  });

  it("finds a state that comes after more than fifty other matches", () => {
    const options = [
      ...Array.from({ length: 60 }, (_, i) => ({ value: `Wa Locality ${i}, King County, WA` })),
      { value: "Washington", note: "state, WA", kind: "state" },
    ];
    const found = search(indexLoaded(options), "wa");
    expect(found).toHaveLength(50);
    expect(found[0]!.value).toBe("Washington");
  });

  it("shows at most fifty at once", () => {
    const many = Array.from({ length: 400 }, (_, i) => ({ value: `Locality ${i}` }));
    expect(search(indexLoaded(many), "loc")).toHaveLength(50);
  });
});

describe("the exact place filter (place_kind and area)", () => {
  const STRANGER: Reader = { staff: false, personIds: [-1] };
  /** The sample numbers a pick finds, by listing, for one reader. */
  async function found(f: Awaited<ReturnType<typeof fixture>>, over: Partial<ListingQuery>, who: Reader, person = f.wes) {
    const query = { ...EMPTY_QUERY, scope: ALL, ...over };
    const samples = (await listSamples(f.db, query, person, who)).rows.map((r) => r.sample_number).sort();
    const specimens = [...new Set((await listSpecimens(f.db, query, person, who)).rows.map((r) => r.sample_number))].sort();
    expect(specimens, "the listings agree").toEqual(samples);
    return samples;
  }
  const where = async (f: Awaited<ReturnType<typeof fixture>>, numbers: string[]) =>
    ((await (await f.conn.run(`SELECT locality FROM sample WHERE sample_number IN (${numbers.map((n) => `'${n}'`).join(",") || "''"}) ORDER BY locality`)).getRows()) as [string][]).map((r) => r[0]);

  it("finds a picked state by its name or its code, and only that state", async () => {
    const f = await fixture();
    const byName = await found(f, { place: "Washington", placeKind: "state" }, STAFF_READER);
    expect(await where(f, byName)).toEqual(["Benton Plains"]);
    expect(await found(f, { place: "WA", placeKind: "state" }, STAFF_READER)).toEqual(byName);
    // Typed, "or" is a word found in any place with it in the text (Victoria); picked, it is the state of Oregon alone.
    const picked = await where(f, await found(f, { place: "Oregon", placeKind: "state" }, STAFF_READER));
    const typed = await where(f, await found(f, { place: "OR" }, STAFF_READER));
    expect(picked).not.toContain("Victoria Park");
    expect(typed).toContain("Victoria Park");
  });

  it("finds a picked county in its own state, not the same name in the other, and a regional district by its bare name", async () => {
    const f = await fixture();
    expect(await where(f, await found(f, { place: "Benton County, OR", placeKind: "county" }, STAFF_READER))).toEqual(["Corvallis Mill Race"]);
    expect(await where(f, await found(f, { place: "Benton County, WA", placeKind: "county" }, STAFF_READER))).toEqual(["Benton Plains"]);
    expect(await where(f, await found(f, { place: "Capital, BC", placeKind: "county" }, STAFF_READER))).toEqual(["Victoria Park"]);
  });

  it("finds a picked locality where it is, so two of one name differ, and a stranger finds only the open one", async () => {
    const f = await fixture();
    const place = (c: string) => `Split Rail Trail, ${c} County, OR`;
    expect((await found(f, { place: place("Beta"), placeKind: "locality" }, STAFF_READER)).length).toBe(1);
    expect((await found(f, { place: place("Alpha"), placeKind: "locality" }, STAFF_READER)).length).toBe(1);
    expect((await found(f, { place: place("Beta"), placeKind: "locality" }, STRANGER)).length).toBe(1);
    // One locality on a withheld and an open sample: staff find both, a stranger the open one.
    const shared = { place: "Shared Meadow, Lane County, OR", placeKind: "locality" as const };
    expect((await found(f, shared, STAFF_READER)).length).toBe(2);
    expect((await found(f, shared, STRANGER)).length).toBe(1);
    expect((await found(f, shared, reader(f.vera), f.vera)).length).toBe(2);
  });

  it("tells a stranger nothing about a withheld sample's place: the same as a place that does not exist", async () => {
    const f = await fixture();
    const hidden = [
      "Hidden Hollow, Linn County, OR", // obscured: locality hidden, county shown
      "Secret Spot, Secret County, OR", // private: both hidden
      "Taxon Hollow, Tprivate County, OR", // private protected plant
      "Pollinator Patch, Douglas County, OR", // obscured protected plant
      "Split Rail Trail, Alpha County, OR",
    ];
    for (const place of hidden) {
      const asked = await found(f, { place, placeKind: "locality" }, STRANGER);
      expect(asked, `${place} to a stranger`).toEqual([]);
      const nothing = await found(f, { place: place.replace(/^[^,]+/, "Not There At All"), placeKind: "locality" }, STRANGER);
      expect(nothing).toEqual(asked);
      expect((await found(f, { place, placeKind: "locality" }, STAFF_READER)).length, `${place} to staff`).toBe(1);
    }
    // The county of an obscured sample is shown, so a picked county finds it; a private one is not.
    expect((await found(f, { place: "Douglas County, OR", placeKind: "county" }, STRANGER)).length).toBe(1);
    expect(await found(f, { place: "Tprivate County, OR", placeKind: "county" }, STRANGER)).toEqual([]);
    expect((await found(f, { place: "Tprivate County, OR", placeKind: "county" }, STAFF_READER)).length).toBe(1);
  });

  it("gives a withheld sample's collectors, first or second, and staff its place", async () => {
    const f = await fixture();
    const hollow = { place: "Hidden Hollow, Linn County, OR", placeKind: "locality" as const };
    expect((await found(f, hollow, reader(f.vera), f.vera)).length).toBe(1);
    expect((await found(f, hollow, reader(f.sam, true), f.sam)).length).toBe(1);
    // Wes is the second collector of Second Collector Cove.
    const cove = { place: "Second Collector Cove, Cove County, OR", placeKind: "locality" as const };
    expect((await found(f, cove, reader(f.wes), f.wes)).length).toBe(1);
    expect(await found(f, cove, STRANGER)).toEqual([]);
  });

  it("reads the pick through the reader the page is drawn for, so staff viewing as another person find what that person does", async () => {
    const f = await fixture();
    const staffApp = await f.appFor(f.sam);
    const path = `/samples?scope=all&place=${encodeURIComponent("Hidden Hollow, Linn County, OR")}&place_kind=locality`;
    const asStaff = await (await staffApp.request(path)).text();
    expect(asStaff).toContain("1 sample");
    const asVera = await (await staffApp.request(path, { headers: { cookie: `${IMPERSONATING_COOKIE}=${encodeURIComponent("Vera Volunteer")}` } })).text();
    expect(asVera).toContain("1 sample");
    const asWes = await (await staffApp.request(path, { headers: { cookie: `${IMPERSONATING_COOKIE}=${encodeURIComponent("Wes Walker")}` } })).text();
    expect(asWes).toContain("0 samples");
  });

  it("finds a picked area by its key, and not through a sample withheld from the reader", async () => {
    const f = await fixture();
    expect((await found(f, { area: "osm:relation/1" }, STAFF_READER)).length).toBe(2);
    expect((await found(f, { area: "osm:relation/1" }, STRANGER)).length).toBe(1);
  });

  it("falls back to the typed words for a pick that is not one, that does not read, or that finds nothing here, never to everything", async () => {
    const f = await fixture();
    const all = (await found(f, {}, STAFF_READER)).length;
    // Each text is no place of its kind, but its words are found in a sample, so a filter applied exactly instead of
    // falling back would find nothing and fail here.
    for (const over of [
      { place: "A,,B", placeKind: "locality" as const }, // an empty part: does not read
      { place: "Benton, Corvallis", placeKind: "state" as const }, // two parts is no state
      { place: "Corvallis", placeKind: "state" as const }, // a locality's name is no state
      { place: "Corvallis Mill Race, Benton County", placeKind: "locality" as const }, // the state is missing
      { place: "Rail Trail, Alpha County, OR", placeKind: "locality" as const }, // no such locality, though a word of it is
      { place: "Benton County, Corvallis", placeKind: "county" as const }, // "Corvallis" is no state
    ]) {
      const label = JSON.stringify(over);
      const words = await found(f, { place: over.place }, STAFF_READER);
      expect(words.length, `${label} is found as words`).toBeGreaterThan(0);
      const asked = await found(f, over, STAFF_READER);
      expect(asked.length, label).toBeLessThan(all);
      expect(asked, label).toEqual(words);
      expect((await withoutUnknownPlace(f.db, { ...EMPTY_QUERY, scope: ALL, ...over }, STAFF_READER)).placeKind, label).toBe("");
    }
    // A pick of 130 characters that does not stand is cut as typed text is, in the page's own query and in its links.
    const long = `Nowhere ${"x".repeat(130)}, Alpha County, OR`;
    const cut = await withoutUnknownPlace(f.db, { ...EMPTY_QUERY, scope: ALL, place: long, placeKind: "locality" }, STAFF_READER);
    expect(cut.place).toHaveLength(100);
    expect(cut.placeKind).toBe("");
    const html = await (await (await f.appFor(f.sam)).request(`/samples?scope=all&place=${encodeURIComponent(long)}&place_kind=locality`)).text();
    expect(html).toContain(`Place containing: ${cut.place}`);
    expect(html).not.toContain("x".repeat(101));
  });

  it("carries a taxon pick and a place pick together, on both listings, through the search form and the links between them", async () => {
    const f = await fixture();
    await f.conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('genus', 'Nomada')`);
    const address = `scope=all&taxon=Nomada&taxon_rank=genus&place=${encodeURIComponent("Benton County, OR")}&place_kind=county`;
    const app = await f.appFor(f.sam);
    const both = ['name="taxon_rank" value="genus"', 'name="place_kind" value="county"'];
    for (const path of ["/samples", "/specimens"]) {
      const res = await app.request(`${path}?${address}`);
      expect(res.status, path).toBe(200);
      const body = await res.text();
      // The search form carries both as hidden fields, and the pills are the picks' own.
      const form = body.slice(body.indexOf('<form class="search"'), body.indexOf("</form>", body.indexOf('<form class="search"')));
      for (const field of both) expect(form, `${path} search form`).toContain(field);
      expect(body).toContain("Benton County, OR");
      // Nothing in the fixture is determined as Nomada, so the taxon pick is in force beside the place.
      expect(body).toMatch(/0 (samples|specimens)/);
    }
    // The links the page draws from its own address carry the picks they keep: the scope switch both, and each pill's
    // remove link the other pick.
    for (const path of ["/samples", "/specimens"]) {
      const html = await (await app.request(`${path}?${address}`)).text();
      const hrefOf = (re: RegExp) => (html.match(re)?.[1] ?? "").replaceAll("&amp;", "&");
      const scope = hrefOf(new RegExp(`href="(${path}\\?scope=mine[^"]*)"`));
      expect(scope, `${path} scope`).toContain("taxon_rank=genus");
      expect(scope, `${path} scope`).toContain("place_kind=county");
      expect(hrefOf(/href="([^"]*)"[^>]*aria-label="Remove the Place filter"/), `${path} remove place`).toContain("taxon_rank=genus");
      expect(hrefOf(/href="([^"]*)"[^>]*aria-label="Remove the Taxon filter"/), `${path} remove taxon`).toContain("place_kind=county");
    }
    // The place alone finds its sample, so the taxon is what narrowed it.
    expect((await found(f, { place: "Benton County, OR", placeKind: "county" }, STAFF_READER)).length).toBe(1);
    expect(await found(f, { place: "Benton County, OR", placeKind: "county", taxon: "Nomada", taxonRank: "genus" }, STAFF_READER)).toEqual([]);
  });

  it("words the pill as the place for a pick and as words for typed text and for every fallback, on both listings", async () => {
    const f = await fixture();
    const app = await f.appFor(f.sam);
    const chip = async (path: string, query: string) => {
      const html = await (await app.request(`${path}?scope=all&${query}`)).text();
      // The pill's text holds no markup, so the capture stops at the first tag.
      return html.match(/<span class="chip">([^<]*) <a /)?.[1] ?? "";
    };
    for (const path of ["/samples", "/specimens"]) {
      expect(await chip(path, "place=Benton+County%2C+OR&place_kind=county"), path).toBe("Place: Benton County, OR");
      expect(await chip(path, "place=Oregon&place_kind=state"), path).toBe("Place: Oregon");
      expect(await chip(path, "place=Corvallis+Mill+Race%2C+Benton+County%2C+OR&place_kind=locality"), path).toBe("Place: Corvallis Mill Race, Benton County, OR");
      expect(await chip(path, "place=benton"), path).toBe("Place containing: benton");
      // A pick that finds nothing is the words typed, and the pill says so.
      expect(await chip(path, "place=Nowhere+County%2C+OR&place_kind=county"), path).toBe("Place containing: Nowhere County, OR");
      expect(await chip(path, "place=Corvallis&place_kind=locality"), path).toBe("Place containing: Corvallis");
    }
    const html = await (await app.request("/samples?scope=all&place=benton")).text();
    expect(html).toContain('aria-label="Remove the Place containing filter"');
  });

  it("draws the same page for a stranger who picks a withheld place as for one who picks a place that is not there", async () => {
    const f = await fixture();
    const app = await f.appFor(f.wes);
    const page = async (path: string, place: string, decoy: string) => {
      const addr = (t: string) => `${path}?scope=all&place=${encodeURIComponent(t)}&place_kind=locality`;
      const enc = (t: string) => new URLSearchParams({ place: t }).toString().slice("place=".length);
      const alike = async (t: string, other: string) =>
        (await (await app.request(addr(t))).text()).split(t).join("PLACE").split(enc(t)).join("PLACE").split(other).join("PLACE");
      return { real: await alike(place, decoy), decoy: await alike(decoy, place) };
    };
    for (const path of ["/samples", "/specimens"]) {
      for (const [place, decoy] of [
        ["Hidden Hollow, Linn County, OR", "Hiddex Hollow, Linn County, OR"], // obscured: the locality is withheld, the county shown
        ["Secret Spot, Secret County, OR", "Secret Spox, Secret County, OR"], // private: the county goes too
        ["Taxon Hollow, Tprivate County, OR", "Taxon Hollox, Tprivate County, OR"], // protected plant, private
      ] as const) {
        const { real, decoy: other } = await page(path, place, decoy);
        // The pill, the box, the hidden kind, the counts and the links: the whole page.
        expect(real, `${path} ${place}`).toBe(other);
        expect(real).toContain("Place containing: PLACE");
        expect(real).toMatch(/0 (samples|specimens)/);
        expect(real).not.toContain('name="place_kind"');
      }
    }
    // The same address for staff finds the sample, so it was the reader that made the difference.
    const staff = await (await f.appFor(f.sam)).request(`/samples?scope=all&place=${encodeURIComponent("Hidden Hollow, Linn County, OR")}&place_kind=locality`);
    expect(await staff.text()).toContain("Place: Hidden Hollow, Linn County, OR");
  });

  it("gives a stranger the same download for a withheld place picked as for a place that is not there, and staff the row", async () => {
    const f = await fixture();
    const get = async (who: number, t: string) => (await (await f.appFor(who)).request(`/samples.csv?scope=all&place=${encodeURIComponent(t)}&place_kind=locality`)).text();
    const real = await get(f.wes, "Hidden Hollow, Linn County, OR");
    const decoy = await get(f.wes, "Hiddex Hollow, Linn County, OR");
    expect(real).toBe(decoy);
    expect(real).not.toContain("Hidden Hollow");
    expect(await get(f.sam, "Hidden Hollow, Linn County, OR")).toContain("Hidden Hollow");
  });

  it("names an area that holds only withheld samples to a stranger no more than a key that is not one", async () => {
    const f = await fixture();
    const app = await f.appFor(f.wes);
    for (const path of ["/samples", "/specimens"]) {
      const page = async (key: string) => (await (await app.request(`${path}?scope=all&area=${encodeURIComponent(key)}`)).text()).split(key).join("KEY").split(encodeURIComponent(key)).join("KEY");
      const real = await page("wilderness.net:99");
      expect(real, path).toBe(await page("wilderness.net:98"));
      expect(real).not.toContain("Hidden Wilderness");
      expect(real).not.toContain("Hidden Hollow");
      // Staff are named the area.
      expect(await (await (await f.appFor(f.sam)).request(`${path}?scope=all&area=wilderness.net:99`)).text()).toContain("Hidden Wilderness");
    }
  });

  it("draws the Place menu's box as a plain named text box, with what the page was drawn with told to the island only", async () => {
    const f = await fixture();
    const app = await f.appFor(f.sam);
    const menu = async (query: string) => {
      const html = await (await app.request(`/samples?scope=all&${query}`)).text();
      const at = html.indexOf("<place-filter-box");
      return html.slice(html.lastIndexOf("<div", at), html.indexOf("</div>", at));
    };
    // Without scripting the box is `place` and nothing else is sent: a pick or an area becomes a word match on its text.
    for (const query of ["place=Benton+County%2C+OR&place_kind=county", "area=usfws%3A13588", "area=usfws%3A13588&place=Marion+County%2C+OR&place_kind=county", ""]) {
      const html = await menu(query);
      expect(html, query).toMatch(/<input id="place" name="place" type="text"/);
      expect(html, query).not.toContain('type="hidden"');
    }
    expect(await menu("place=Benton+County%2C+OR&place_kind=county")).toContain('picked-kind="county"');
    // An area: the box shows its name, and the island is told the address's own place beside it.
    const both = await menu("area=usfws%3A13588&place=Marion+County%2C+OR&place_kind=county");
    expect(both).toContain("Ankeny National Wildlife Refuge");
    expect(both).toContain('picked-area="usfws:13588"');
    expect(both).toContain("area-shown");
    expect(both).toContain('also-place="Marion County, OR"');
  });

  it("decides a place pick once for each page request and download, for staff and for a stranger", async () => {
    const f = await fixture();
    for (const [name, who] of [["staff", f.sam], ["a stranger", f.wes]] as const) {
      const app = await f.appFor(who);
      for (const path of ["/samples", "/specimens", "/samples.csv", "/specimens.xlsx"]) {
        placeProbes.count = 0;
        const res = await app.request(`${path}?scope=all&place=${encodeURIComponent("Benton County, OR")}&place_kind=county`);
        await res.arrayBuffer();
        // A download this reader may not have is refused before any probe; every other request decides once.
        expect(placeProbes.count, `${name} ${path} (${res.status})`).toBe(res.status === 200 ? 1 : 0);
      }
    }
    // A pick that does not stand is decided once too, and the page is then the words.
    placeProbes.count = 0;
    const html = await (await (await f.appFor(f.sam)).request(`/specimens?scope=all&place=${encodeURIComponent("Nowhere County, OR")}&place_kind=county`)).text();
    expect(placeProbes.count).toBe(1);
    expect(html).toContain("Place containing: Nowhere County, OR");
  });

  it("makes one state row of a state spelled out and its code, with the code's note, in whichever order they come", () => {
    for (const order of [["OR", "Oregon"], ["Oregon", "OR"]]) {
      const rows = stateRows(order, en);
      expect(rows, order.join()).toEqual([{ value: "Oregon", note: "state, OR", kind: "state" }]);
    }
  });

  it("reads a county's 'County' the way the list writes it: stripped from a comma form anywhere, from a bare form only in the USA", async () => {
    const f = await fixture();
    await f.conn.run(`UPDATE sample SET county = 'Capital County, BC' WHERE locality = 'Victoria Park'`);
    await insertCleanSample(f.conn, { collector_id: String(f.wes), sample_number: "'ZZ-1'", locality: "'Gulf Hollow'", county: "'Gulf County'", state_province: "'BC'", country: "'CAN'" });
    const list = (await f.listOf(await f.appFor(f.sam), "places")).list.map((r) => r.value);
    expect(list).toContain("Capital, BC"); // the comma form lost its "County"
    expect(list).toContain("Gulf County, BC"); // a bare form outside the USA is left as stored
    const find = async (place: string) =>
      (await listSamples(f.db, { ...EMPTY_QUERY, scope: ALL, place, placeKind: "county" }, f.sam, STAFF_READER)).rows.map((r) => r.locality);
    expect(await find("Capital, BC")).toEqual(["Victoria Park"]);
    expect(await find("Gulf County, BC")).toEqual(["Gulf Hollow"]);
  });

  it("finds a US county stored with its 'County' by a pick that leaves it out, and one stored without it by a pick that has it", async () => {
    const { db, wes } = await fixture();
    const find = async (place: string) =>
      (await listSamples(db, { ...EMPTY_QUERY, scope: ALL, place, placeKind: "county" }, wes, reader(wes))).rows.map((r) => r.locality);
    expect(await find("Cloud, OR")).toEqual(["Cloud Meadow"]);
    expect(await find("Cloud County, OR")).toEqual(["Cloud Meadow"]);
    expect(await find("Benton, OR")).toEqual(["Corvallis Mill Race"]);
    expect(await find("Benton County, OR")).toEqual(["Corvallis Mill Race"]);
  });

  it("works with the filters that have stopped DuckDB before, on both listings", async () => {
    const f = await fixture();
    const pick = { place: "Benton County, OR", placeKind: "county" as const };
    for (const over of [{ det: "undetermined" as const }, { det: "determined" as const }, { genus: "agreed" as const }, { hostRank: "species" as const }, { sort: "determined" as const }]) {
      await found(f, { ...pick, ...over }, STAFF_READER);
      await found(f, { ...pick, ...over }, STRANGER);
    }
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
