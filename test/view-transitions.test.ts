import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { MOST_ENTERING, namedRows, rowChange, rowTransitionName } from "../src/app/islands/determine/transition.js";
import { recordPath } from "../src/app/islands/record-transition.js";

describe("rowChange: which batch rows an addition or removal touches", () => {
  it("names the arriving rows, and nothing below them, for rows added at the end", () => {
    const change = rowChange([1, 2, 3], [1, 2, 3, 4, 5]);
    expect(change).toEqual({ entering: [4, 5], leaving: [], moving: [] });
  });

  it("names a removed row and every survivor below it, not those above", () => {
    const change = rowChange([1, 2, 3, 4, 5], [1, 2, 4, 5]);
    expect(change).toEqual({ entering: [], leaving: [3], moving: [4, 5] });
  });

  it("starts the moving rows after the first removal when rows are removed from several places", () => {
    expect(rowChange([1, 2, 3, 4, 5, 6], [2, 4, 6])).toEqual({ entering: [], leaving: [1, 3, 5], moving: [2, 4, 6] });
  });

  it("is empty when the rows are the same (a number already in the batch)", () => {
    expect(rowChange([1, 2], [1, 2])).toEqual({ entering: [], leaving: [], moving: [] });
  });

  it("empties the batch: every row leaves and none moves", () => {
    expect(rowChange([1, 2], [])).toEqual({ entering: [], leaving: [1, 2], moving: [] });
  });

  it("pushes later survivors down when a row arrives in the middle", () => {
    expect(rowChange([1, 2, 3], [1, 9, 2, 3])).toEqual({ entering: [9], leaving: [], moving: [2, 3] });
  });
});

describe("namedRows: the rows that hold a view-transition-name", () => {
  it("keeps moving and leaving rows only where they are on screen", () => {
    const change = rowChange([1, 2, 3, 4, 5], [1, 3, 4, 5]);
    const names = namedRows(change, (id) => id !== 5);
    expect([...names].sort()).toEqual([2, 3, 4]);
  });

  it("names a small number of rows in a batch of 400 when one is removed", () => {
    const before = Array.from({ length: 400 }, (_, i) => i + 1);
    const after = before.filter((id) => id !== 10);
    const onScreen = (id: number) => id < 30;
    const names = namedRows(rowChange(before, after), onScreen);
    expect(names.size).toBeLessThanOrEqual(30);
    expect(names.has(10)).toBe(true);
  });

  it("caps the arriving rows of a long scanned run", () => {
    const after = Array.from({ length: 300 }, (_, i) => i + 1);
    expect(namedRows(rowChange([], after), () => true).size).toBe(MOST_ENTERING);
  });

  it("gives each row a name of its own, so no two rows collide", () => {
    expect(new Set([1, 2, 3].map(rowTransitionName)).size).toBe(3);
    expect(rowTransitionName(7)).toBe("row-7");
  });
});

describe("recordPath: which URLs are a record's page", () => {
  const origin = "https://beeline.example";
  it("accepts a specimen and a sample, as a path or a full address, ignoring the query", () => {
    expect(recordPath("https://beeline.example/specimens/12", origin)).toBe("/specimens/12");
    expect(recordPath("https://beeline.example/samples/7?page=2", origin)).toBe("/samples/7");
  });

  it("refuses the listings, the editing pages, other places and nothing", () => {
    expect(recordPath("https://beeline.example/specimens", origin)).toBeNull();
    expect(recordPath("https://beeline.example/samples/7/edit", origin)).toBeNull();
    expect(recordPath("https://elsewhere.example/samples/7", origin)).toBeNull();
    expect(recordPath(null, origin)).toBeNull();
    expect(recordPath("not a url at all :", "nonsense")).toBeNull();
  });
});

/**
 * Every motion rule sits inside the reduced-motion query (beeline-fkwf,
 * beeline-llz7), so a reader who has asked for less motion gets none: no
 * opt-in to the page-to-page transition, no names, no animations.
 */
describe("view transition styles", () => {
  /** The text of the `@media (prefers-reduced-motion: no-preference)` blocks, and the text outside them. */
  const split = (css: string) => {
    const inside: string[] = [];
    let outside = "";
    let at = 0;
    for (;;) {
      const start = css.indexOf("@media (prefers-reduced-motion: no-preference) {", at);
      if (start < 0) {
        outside += css.slice(at);
        break;
      }
      outside += css.slice(at, start);
      let depth = 0;
      let end = start;
      for (let i = css.indexOf("{", start); i < css.length; i++) {
        if (css[i] === "{") depth++;
        if (css[i] === "}" && --depth === 0) {
          end = i + 1;
          break;
        }
      }
      inside.push(css.slice(start, end));
      at = end;
    }
    return { inside: inside.join("\n"), outside };
  };

  // Comments are prose that names the properties, so they are taken out before looking for the rules.
  const rules = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

  for (const file of ["layout.css", "determine.css"]) {
    it(`${file}: no transition rule or name is outside the no-preference query`, async () => {
      const { outside } = split(rules(await readFile(`src/app/static/${file}`, "utf8")));
      expect(outside).not.toMatch(/view-transition/);
    });
  }

  it("layout.css opts in to transitions between pages and names the header, the listing's parts and the record's heading", async () => {
    const { inside } = split(rules(await readFile("src/app/static/layout.css", "utf8")));
    expect(inside).toContain("@view-transition { navigation: auto; }");
    for (const name of ["site-header", "listing-search", "listing-toolbar", "listing-quick-filters", "listing-pager", "record-number"]) {
      expect(inside).toContain(`view-transition-name: ${name}`);
    }
    // The header's menus must still open over the page.
    expect(inside).toMatch(/body > header \{[^}]*position: relative; z-index: var\(--layer-menu\)/);
  });

  it("determine.css keeps the bulk bar above the moving rows", async () => {
    const { inside } = split(rules(await readFile("src/app/static/determine.css", "utf8")));
    expect(inside).toContain("view-transition-name: determine-bulk");
    expect(inside).toMatch(/::view-transition-group\(determine-bulk\) \{ z-index: 1; \}/);
  });
});
