import * as Sentry from "@sentry/node";
import { afterEach, describe, expect, it } from "vitest";
import { initErrorReporting } from "../src/app/error-reporting.js";
import { EMPTY_QUERY, type ListingQuery } from "../src/app/listings.js";
import { EMPTY_ROSTER_QUERY } from "../src/app/roster.js";
import { countListingView, listingAttributes, rosterAttributes } from "../src/app/usage.js";

const volunteer = { admin: false, impersonating: false, actingFor: false };
const staff = { admin: true, impersonating: false, actingFor: false };

// Synthetic free text in the shapes people type: a name, a place, a taxon.
const everyFilter: ListingQuery = {
  ...EMPTY_QUERY,
  scope: "OBA",
  q: "Ada Example",
  from: "2025-04-01",
  to: "2025-09-30",
  place: "Wallowa Mountain Loop",
  collector: "adaexample",
  member: "unrecorded",
  taxon: "Bombus vosnesenskii",
  host: "Ericameria nauseosa",
  det: "undetermined",
  kind: "trap",
  qc: "blocking",
  sort: "host",
  dir: "asc",
  page: 7,
};

describe("listingAttributes", () => {
  it("says a bare listing used nothing", () => {
    expect(listingAttributes("samples", "page", EMPTY_QUERY, volunteer)).toMatchObject({
      listing: "samples",
      format: "page",
      role: "volunteer",
      scope: "mine",
      sort: "date",
      dir: "desc",
      sort_changed: false,
      page: "1",
      filter_count: 0,
      filters: "none",
      "filter.search": false,
      qc: "any",
      member: "any",
    });
  });

  it("counts every filter the listing defines, the labels, Ecdysis and flag filters included", () => {
    // Until beeline-k407 step 4 the list here was written by hand and lacked these three.
    const attrs = listingAttributes(
      "samples",
      "page",
      { ...EMPTY_QUERY, labels: "waiting", ecdysis: "in", flag: "missing_required_field" },
      volunteer,
    );
    expect(attrs).toMatchObject({
      filter_count: 3,
      filters: "labels+ecdysis+flag",
      "filter.labels": true,
      "filter.ecdysis": true,
      "filter.flag": true,
      "filter.area": false,
    });
  });

  it("reports the host plant filters under their address names", () => {
    const attrs = listingAttributes("samples", "page", { ...EMPTY_QUERY, hostRank: "genus", protectedPlant: true }, volunteer);
    expect(attrs).toMatchObject({ filter_count: 2, filters: "host_rank+protected_plant", "filter.host_rank": true, "filter.protected_plant": true });
    expect(attrs).not.toHaveProperty("filter.hostRank");
    expect(attrs).not.toHaveProperty("filter.protectedPlant");
  });

  it("counts a taxon pick and a place pick, the kind of each under its own address name", () => {
    const attrs = listingAttributes("samples", "page", { ...EMPTY_QUERY, taxon: "Nomada", taxonRank: "genus", place: "King County, WA", placeKind: "county" }, volunteer);
    expect(attrs).toMatchObject({
      filter_count: 4,
      filters: "place+place_kind+taxon+taxon_rank",
      "filter.place": true,
      "filter.place_kind": true,
      "filter.taxon": true,
      "filter.taxon_rank": true,
    });
  });

  it("counts the genus agreement filter under its address name", () => {
    const attrs = listingAttributes("specimens", "page", { ...EMPTY_QUERY, genus: "disagreed" }, volunteer);
    expect(attrs).toMatchObject({ filter_count: 1, filters: "genus_agreement", "filter.genus_agreement": true });
  });

  it("names every filter in use and the enumerated values, and none of the text", () => {
    const attrs = listingAttributes("specimens", "csv", everyFilter, staff);
    expect(attrs).toMatchObject({
      role: "staff",
      scope: "OBA",
      sort: "host",
      dir: "asc",
      sort_changed: true,
      page: "6+",
      filter_count: 11,
      filters: "search+from+to+place+collector+member+taxon+host+det+kind+qc",
      "filter.taxon": true,
      qc: "blocking",
      det: "undetermined",
      kind: "trap",
      member: "unrecorded",
    });
    const sent = JSON.stringify(attrs);
    for (const text of ["Ada", "adaexample", "Wallowa", "Bombus", "Ericameria", "2025-04-01"]) {
      expect(sent).not.toContain(text);
    }
  });

  it("keeps staff viewing as a volunteer apart from the volunteer", () => {
    expect(listingAttributes("samples", "page", EMPTY_QUERY, { admin: false, impersonating: true, actingFor: false }).role).toBe(
      "impersonating",
    );
    expect(listingAttributes("samples", "page", EMPTY_QUERY, { ...volunteer, actingFor: true }).acting_for).toBe(true);
  });
});

describe("rosterAttributes", () => {
  it("reduces the search to whether it was used", () => {
    const attrs = rosterAttributes(
      "page",
      { ...EMPTY_ROSTER_QUERY, search: "Ada Example", active: "inactive", suspect: true },
      { ...staff, actingFor: true },
    );
    expect(attrs).toMatchObject({
      listing: "people",
      role: "staff",
      acting_for: true,
      filters: "search+suspect+active",
      "filter.search": true,
      active: "inactive",
      sort_changed: false,
    });
    expect(JSON.stringify(attrs)).not.toContain("Ada");
  });
});

describe("countListingView", () => {
  const sent: unknown[] = [];
  afterEach(async () => {
    await Sentry.close(100);
    sent.length = 0;
  });

  it("does nothing without a DSN, and sends the count once one is set", async () => {
    countListingView(listingAttributes("samples", "page", EMPTY_QUERY, volunteer));
    initErrorReporting(
      { sentryDsn: "https://public@example.invalid/1", environment: "sandbox", release: "test" },
      {
        transport: () => ({
          send: async (envelope: unknown) => {
            sent.push(envelope);
            return {};
          },
          flush: async () => true,
        }),
      },
    );
    countListingView(listingAttributes("samples", "page", everyFilter, staff));
    await Sentry.flush(1000);
    const wire = JSON.stringify(sent);
    expect(wire).toContain("listing.view");
    expect(wire).toContain("search+from+to+place");
    expect(wire).not.toContain("Wallowa");
  });
});
