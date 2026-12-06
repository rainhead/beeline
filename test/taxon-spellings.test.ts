import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { CURATED_TAXON_SPELLINGS, loadTaxonSpellings, parseTaxonSpellings, spellingGroup, spellingPairs } from "../src/taxon-spellings.js";

/** The file of spellings the Identify specimens picker leaves out (beeline-4e8c), read strictly. */

const HEADER = "rank,name,offered_name,decided_by,decided_on,reason";
const line = (name: string, offered: string, over: Partial<Record<"rank" | "date" | "by" | "reason", string>> = {}) =>
  `${over.rank ?? "species"},${name},${offered},${over.by ?? "Peter"},${over.date ?? "2026-12-04"},${over.reason ?? "Ecdysis has one."}`;
const file = (...lines: string[]) => [HEADER, ...lines].join("\n") + "\n";

describe("reading the spellings file", () => {
  it("reads a row", () => {
    expect(parseTaxonSpellings(file(line("Lasioglossum aspilurum", "Lasioglossum aspilurus")), "f.csv")).toEqual([
      {
        rank: "species",
        name: "Lasioglossum aspilurum",
        offered_name: "Lasioglossum aspilurus",
        decided_by: "Peter",
        decided_on: "2026-12-04",
        reason: "Ecdysis has one.",
      },
    ]);
  });

  it.each([
    ["a wrong header", "rank,name\nspecies,A b", /header is/],
    ["a header quoted as one field", `"${HEADER}"\n`, /header is/],
    ["a reason whose quote never closes", `${HEADER}\nspecies,Lasioglossum aspilurum,Lasioglossum aspilurus,Peter,2026-12-04,"Ecdysis has one.\n`, /never closed/],
    ["a row of the wrong width", `${HEADER}\nspecies,Lasioglossum aspilurum`, /line 2: 2 fields, expected 6/],
    ["a rank other than species", file(line("Lasioglossum aspilurum", "Lasioglossum aspilurus", { rank: "genus" })), /line 2: 'genus' is not a rank/],
    ["names in different genera", file(line("Lasioglossum aspilurum", "Dufourea aspilurus")), /line 2: .* different genera/],
    ["the same name twice over", file(line("Lasioglossum aspilurum", "Lasioglossum aspilurum")), /line 2: the two names are the same/],
    ["names that differ by more than the ending", file(line("Lasioglossum aspilurum", "Lasioglossum albipes")), /line 2: .* more than the ending/],
    ["a bad date", file(line("Lasioglossum aspilurum", "Lasioglossum aspilurus", { date: "2026-13-45" })), /line 2: decided_on/],
    ["no one who decided", file(line("Lasioglossum aspilurum", "Lasioglossum aspilurus", { by: " " })), /line 2: every row names who decided/],
    ["no reason", file(line("Lasioglossum aspilurum", "Lasioglossum aspilurus", { reason: "" })), /line 2: every row says why/],
    [
      "a name left out twice",
      file(line("Lasioglossum aspilurum", "Lasioglossum aspilurus"), line("Lasioglossum aspilurum", "Lasioglossum aspiluro")),
      /line 3: 'Lasioglossum aspilurum' is decided twice \(line 2\)/,
    ],
    [
      "an offered name that is itself left out",
      file(line("Lasioglossum zonulus", "Lasioglossum zonulum"), line("Lasioglossum zonulum", "Lasioglossum zonula")),
      /line 2: 'Lasioglossum zonulum' is offered here but is itself left out on line 3/,
    ],
  ])("refuses %s, naming the line", (_what, text, message) => {
    expect(() => parseTaxonSpellings(text, "f.csv")).toThrow(message);
  });
});

describe("the real file", () => {
  it("parses and passes every check", () => {
    const rows = loadTaxonSpellings();
    expect(CURATED_TAXON_SPELLINGS.endsWith("/ingest/taxon-spellings.csv")).toBe(true);
    expect(rows).toHaveLength(readFileSync(CURATED_TAXON_SPELLINGS, "utf8").trim().split("\n").length - 1);
    expect(rows.find((r) => r.name === "Lasioglossum aspilurum")?.offered_name).toBe("Lasioglossum aspilurus");
  });
});

describe("twin spellings in the tree", () => {
  const rows = parseTaxonSpellings(file(line("Lasioglossum aspilurum", "Lasioglossum aspilurus"), line("Dufourea marginatus", "Dufourea marginata")), "f.csv");
  const node = (id: number, name: string, rank = "species") => ({ id, rank, name });

  it("pairs the hidden node with the one offered, and no node the tree lacks", () => {
    const nodes = [node(1, "Lasioglossum aspilurum"), node(2, "Lasioglossum aspilurus"), node(3, "Dufourea marginatus")];
    // The tree lacks Dufourea marginata, so that row gives no pair.
    expect(spellingPairs(nodes, rows)).toEqual([{ hidden: 1, offered: 2 }]);
    expect(spellingPairs([node(1, "Lasioglossum aspilurum")], rows)).toEqual([]);
  });

  it("does not join species that only share an epithet, or names of another rank", () => {
    const nodes = [node(1, "Lasioglossum aspilurum"), node(2, "Lasioglossum aspilurus"), node(3, "Andrena aspilurus"), node(4, "Lasioglossum aspilurus", "subspecies")];
    expect(spellingPairs(nodes, rows)).toEqual([{ hidden: 1, offered: 2 }]);
  });

  it("groups a node with its twin whichever of the two it is, and leaves others alone", () => {
    const pairs = [{ hidden: 1, offered: 2 }];
    expect(spellingGroup(pairs, 1)).toEqual([1, 2]);
    expect(spellingGroup(pairs, 2)).toEqual([1, 2]);
    expect(spellingGroup(pairs, 9)).toEqual([9]);
  });

  it("holds each pair of the real file to one genus, so that both spellings share a parent and the filter's walk reaches both", () => {
    for (const r of loadTaxonSpellings()) expect(r.name.split(" ")[0], r.name).toBe(r.offered_name.split(" ")[0]);
  });
});
