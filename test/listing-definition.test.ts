import { describe, expect, it } from "vitest";
import { PROGRAM_MEMBERSHIP } from "../src/model.js";
import { en } from "../src/app/messages/en.js";
import { EMPTY_QUERY, LISTING, listingHref, listingParams, parseListingQuery, type FilterKey, type ListingQuery } from "../src/app/listings.js";

const OPTIONS = { atlasCodes: ["OBA", "WaBA"], programCodes: ["NWR"] };

/** A value that is not the filter's empty one, for every filter. Adding a filter without one fails the first test. */
const NON_DEFAULT: { [K in FilterKey]: ListingQuery[K] } = {
  q: "bombus",
  from: "2026-03-01",
  to: "2026-08-31",
  place: "Benton County",
  area: "county:41003",
  collector: "rainhead",
  member: PROGRAM_MEMBERSHIP,
  taxonId: 4242,
  taxon: "Andrena",
  host: "Salix",
  hostRank: "genus",
  genus: "disagreed",
  protectedPlant: true,
  det: "from_genus",
  year: 2025,
  labels: "waiting",
  ecdysis: "expected",
  kind: "trap",
  qc: "warning",
  flag: "staff_hold",
};

const view = { homeAtlasCode: "OBA", grain: "sample" as const, atlasName: (code: string) => code, area: { kind: "county" as const, name: "Benton" }, taxon: { name: "Nomada", rank: "genus" } };

describe("the listing definitions", () => {
  it("have a representative value for every filter, which differs from its empty one", () => {
    expect(Object.keys(NON_DEFAULT).sort()).toEqual(Object.keys(LISTING.filters).sort());
    for (const key of Object.keys(NON_DEFAULT) as FilterKey[]) expect(NON_DEFAULT[key], key).not.toEqual(EMPTY_QUERY[key]);
  });

  it("round-trip each filter's value through the URL", () => {
    for (const key of Object.keys(NON_DEFAULT) as FilterKey[]) {
      const query = { ...EMPTY_QUERY, [key]: NON_DEFAULT[key] };
      expect(parseListingQuery(listingParams(query), OPTIONS), key).toEqual(query);
    }
  });

  it("round-trip every filter, the scope, the sort, the page and the action at once", () => {
    // A picked taxon decides the filter, so the text beside it is not read back (a test of its own, below).
    const query: ListingQuery = { ...EMPTY_QUERY, ...NON_DEFAULT, taxon: "", scope: "NWR", sort: "host", dir: "desc", page: 3, act: "reprint" };
    expect(parseListingQuery(listingParams(query), OPTIONS)).toEqual(query);
  });

  it("read a taxon_id as the filter and the taxon text beside it as only what the box shows", () => {
    const read = (search: string) => parseListingQuery(new URLSearchParams(search), OPTIONS);
    expect(read("taxon=Nomada&taxon_id=77")).toMatchObject({ taxon: "", taxonId: 77 });
    expect(read("taxon=Nomada")).toMatchObject({ taxon: "Nomada", taxonId: null });
    // Not a whole number: no filter on the pages, and the API is told why.
    const problems: string[] = [];
    expect(parseListingQuery(new URLSearchParams("taxon=Nomada&taxon_id=Nomada"), OPTIONS, (p) => problems.push(p))).toMatchObject({ taxon: "Nomada", taxonId: null });
    expect(problems).toEqual(['"Nomada" is not a taxon_id. Use the whole number the taxonomy gives the taxon, or leave it out.']);
    for (const bad of ["0", "-3", "1.5", "99999999999", "7 "]) expect(read(`taxon_id=${bad}`).taxonId, bad).toBeNull();
  });

  it("word the taxon_id pill with the taxon's name, and clear the id with it", () => {
    const [pill] = LISTING.pills({ ...EMPTY_QUERY, taxonId: 77 }, en, view);
    expect(pill).toMatchObject({ key: "taxonId", label: "Taxon", value: "Nomada", clear: { taxonId: null } });
  });

  it("keep the plain listing out of the URL, and the sort's own direction with it", () => {
    expect(listingHref("/samples", EMPTY_QUERY)).toBe("/samples");
    expect(listingHref("/samples", { ...EMPTY_QUERY, sort: "host", dir: "asc" })).toBe("/samples?sort=host");
    expect(listingHref("/samples", { ...EMPTY_QUERY, sort: "date", dir: "asc" })).toBe("/samples?dir=asc");
  });

  it("write a scope named in the overrides even when it is the default", () => {
    expect(listingHref("/samples", EMPTY_QUERY, { scope: "mine" })).toBe("/samples?scope=mine");
  });

  it("count a filter as filtering, and the scope as not", () => {
    expect(LISTING.isFiltered(EMPTY_QUERY)).toBe(false);
    expect(LISTING.isFiltered({ ...EMPTY_QUERY, scope: "all", sort: "host", page: 2 })).toBe(false);
    for (const key of Object.keys(NON_DEFAULT) as FilterKey[]) {
      expect(LISTING.isFiltered({ ...EMPTY_QUERY, [key]: NON_DEFAULT[key] }), key).toBe(true);
    }
  });

  it("have Clear switch off every filter and nothing else", () => {
    const query: ListingQuery = { ...EMPTY_QUERY, ...NON_DEFAULT, scope: "OBA", sort: "host", page: 3 };
    const cleared = { ...query, ...LISTING.clearFilters };
    expect(cleared).toEqual({ ...EMPTY_QUERY, scope: "OBA", sort: "host", page: 3 });
  });

  it("show a pill for each filter in use, and clearing it switches that filter off", () => {
    for (const key of Object.keys(NON_DEFAULT) as FilterKey[]) {
      const query = { ...EMPTY_QUERY, [key]: NON_DEFAULT[key] };
      const pills = LISTING.pills(query, en, view);
      expect(pills.map((p) => p.key), key).toEqual([key]);
      expect(pills[0]!.label.length + pills[0]!.value.length, key).toBeGreaterThan(0);
      expect({ ...query, ...pills[0]!.clear }, key).toEqual(EMPTY_QUERY);
    }
    expect(LISTING.pills(EMPTY_QUERY, en, view)).toEqual([]);
  });

  it("show the scope as a pill only where the toggle has no position for it", () => {
    const pills = (scope: string) => LISTING.pills({ ...EMPTY_QUERY, scope }, en, view).map((p) => p.key);
    expect(pills("mine")).toEqual([]);
    expect(pills("all")).toEqual([]);
    expect(pills("OBA")).toEqual([]);
    expect(pills("WaBA")).toEqual(["scope"]);
    expect(LISTING.inUse({ ...EMPTY_QUERY, scope: "WaBA" }, "scope", { homeAtlasCode: "OBA" })).toBe(true);
    expect(LISTING.inUse({ ...EMPTY_QUERY, scope: "OBA" }, "scope", { homeAtlasCode: "OBA" })).toBe(false);
    // Clearing the scope's pill goes back to everything, not to mine.
    expect({ ...EMPTY_QUERY, ...LISTING.pills({ ...EMPTY_QUERY, scope: "WaBA" }, en, view)[0]!.clear }.scope).toBe("all");
  });
});
