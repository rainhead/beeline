import { describe, expect, it } from "vitest";
import { afterReset, filterOptions, indexLoaded, keyAction, LOADED_LIMIT, matchesWords, searchLoaded, type KeyState } from "../src/app/islands/combobox-model.js";

/** The combobox's rules (beeline-wn2), apart from any DOM. */

describe("matchesWords", () => {
  it.each([
    ["bom vos", "Bombus vosnesenskii", true],
    ["b vos", "Bombus vosnesenskii", true],
    ["vos bom", "Bombus vosnesenskii", false],
    ["fin", "Finley NWR", true],
    ["nwr", "Finley NWR", true],
    ["melan", "Andrena (Melandrena)", true],
    ["inley", "Finley NWR", false],
    ["", "Finley NWR", false],
  ])("%s in %s: %s", (query, text, expected) => {
    expect(matchesWords(query, text)).toBe(expected);
  });
});

describe("filterOptions", () => {
  const options = [{ value: "Finley NWR" }, { value: "Muddy Creek CG" }, { value: "Philomath", label: "Philomath (town)" }];
  it("shows every option for an empty box, and for one holding an option exactly", () => {
    expect(filterOptions(options, "")).toHaveLength(3);
    expect(filterOptions(options, "Muddy Creek CG")).toHaveLength(3);
  });
  it("narrows to the options a query matches, by value or label", () => {
    expect(filterOptions(options, "mud").map((o) => o.value)).toEqual(["Muddy Creek CG"]);
    expect(filterOptions(options, "town").map((o) => o.value)).toEqual(["Philomath"]);
    expect(filterOptions(options, "Corvallis")).toEqual([]);
  });
});

describe("keyAction", () => {
  const closed: KeyState = { open: false, active: -1, count: 3, free: true };
  const open: KeyState = { open: true, active: 1, count: 3, free: true };

  it("opens on Down, and moves the highlight within the list", () => {
    expect(keyAction(closed, "ArrowDown")).toMatchObject({ open: true, active: 0, prevent: true });
    expect(keyAction(open, "ArrowDown")).toMatchObject({ active: 2 });
    expect(keyAction({ ...open, active: 2 }, "ArrowDown")).toMatchObject({ active: 2 });
    expect(keyAction(open, "ArrowUp")).toMatchObject({ active: 0 });
    expect(keyAction({ ...open, active: 0 }, "ArrowUp")).toMatchObject({ active: 0 });
  });

  it("takes the highlighted option on Enter, and otherwise lets free text submit", () => {
    expect(keyAction(open, "Enter")).toMatchObject({ open: false, pick: true, prevent: true });
    expect(keyAction({ ...open, active: -1 }, "Enter")).toMatchObject({ pick: false, prevent: false });
    expect(keyAction({ ...open, active: -1, free: false }, "Enter")).toMatchObject({ pick: false, prevent: true });
  });

  it("closes on the first Escape and puts the value back on the second, telling the page each time", () => {
    expect(keyAction(open, "Escape")).toMatchObject({ open: false, revert: false, cancel: true });
    expect(keyAction(closed, "Escape")).toMatchObject({ revert: true, cancel: true });
  });

  it("never picks on Tab", () => {
    expect(keyAction(open, "Tab")).toMatchObject({ open: false, pick: false, prevent: false });
  });

  it("keeps the list open when Tab moves forward into a control under it, and closes it on Shift+Tab", () => {
    const withFooter = { ...open, footer: true };
    expect(keyAction(withFooter, "Tab")).toMatchObject({ open: true, pick: false, prevent: false });
    expect(keyAction(withFooter, "Tab", false, true)).toMatchObject({ open: false, pick: false, prevent: false });
  });
});

describe("searchLoaded (a list fetched from the server)", () => {
  const find = (options: Array<{ value: string; note?: string; label?: string }>, q: string) =>
    searchLoaded(indexLoaded(options), q).map((o) => o.value);

  it("ignores commas, so a typed county and state find the county", () => {
    const options = [{ value: "Benton County, OR", note: "Oregon" }, { value: "Corvallis", note: "Benton County, OR" }];
    expect(find(options, "benton, or")).toEqual(["Benton County, OR", "Corvallis"]);
    expect(find(options, "benton,or")).toEqual(["Benton County, OR", "Corvallis"]);
    expect(find(options, ",")).toEqual([]);
  });

  it.each([
    ["oak", "Bald Hill/Oak Creek"],
    ["creek", "Bald Hill/Oak Creek"],
    ["lewis", "Lewis' mock-orange"],
    ["orange", "Lewis' mock-orange"],
    ["pyro", "Bombus (Pyrobombus)"],
    ["st", "Mary's Peak \u201cSt. Helens\u201d"],
  ])("finds %s at a word after a slash, hyphen, quote or bracket in %s", (query, value) => {
    expect(find([{ value }], query)).toEqual([value]);
  });

  it("takes words in any order, from the value and the note together", () => {
    const options = [{ value: "Benton County, OR", note: "Oregon" }, { value: "Rubus ursinus", note: "pacific blackberry" }];
    expect(find(options, "oregon benton")).toEqual(["Benton County, OR"]);
    expect(find(options, "blackberry rubus")).toEqual(["Rubus ursinus"]);
    expect(find(options, "benton washington")).toEqual([]);
  });

  it("puts values that start with the text first, then later words of the value, then the note", () => {
    const options = [
      { value: "Benton County, WA", note: "Washington" },
      { value: "Corvallis", note: "Benton County, WA" },
      { value: "WA", note: "Washington" },
      { value: "Wasco County, OR", note: "Oregon" },
      { value: "Lake Washington", note: "King, WA" },
      { value: "Wallowa County, OR", note: "Oregon" },
    ];
    expect(find(options, "wa")).toEqual(["WA", "Wasco County, OR", "Wallowa County, OR", "Benton County, WA", "Lake Washington", "Corvallis"]);
    const co = [
      { value: "Benton County, OR" },
      { value: "Lane County, OR" },
      { value: "Coos County, OR" },
      { value: "Corvallis", note: "Benton County, OR" },
    ];
    expect(find(co, "co")).toEqual(["Coos County, OR", "Corvallis", "Benton County, OR", "Lane County, OR"]);
  });

  it("shows at most the limit, and nothing for an empty query", () => {
    const many = Array.from({ length: 400 }, (_, i) => ({ value: `Locality ${i}` }));
    expect(find(many, "loc")).toHaveLength(LOADED_LIMIT);
    expect(find(many, "")).toEqual([]);
  });

  it("leaves the fixed lists' matching as it was: a hyphenated epithet is one word, and a comma still counts", () => {
    expect(matchesWords("orange", "mock-orange")).toBe(false);
    expect(matchesWords("mock-or", "mock-orange")).toBe(true);
    expect(matchesWords("pyro", "Bombus (Pyrobombus)")).toBe(true);
  });

  it("keeps names that start with the text before localities found through a county's note, though every US note says County", () => {
    const options = [
      { value: "King County, WA", note: "Washington" },
      { value: "Kingston Marsh", note: "Kitsap County, WA" },
      { value: "Lake Sammamish", note: "King County, WA" },
      { value: "Coos County, OR", note: "Oregon" },
      { value: "Corvallis", note: "Benton County, OR" },
      { value: "Cove Rd", note: "Union County, OR" },
      { value: "Bayside", note: "Cowlitz County, WA" },
    ];
    expect(find(options, "co")).toEqual(["Coos County, OR", "Corvallis", "Cove Rd", "King County, WA", "Kingston Marsh", "Lake Sammamish", "Bayside"]);
    expect(find(options, "king")).toEqual(["King County, WA", "Kingston Marsh", "Lake Sammamish"]);
  });
});

describe("afterReset (beeline-u7r7)", () => {
  it("puts back the value the server drew, with the list closed, after something was typed", () => {
    expect(afterReset("Elkton")).toEqual({ query: "Elkton", open: false, active: -1 });
  });
  it("leaves a box drawn with no value empty, as a clear-on-pick box is", () => {
    expect(afterReset("")).toEqual({ query: "", open: false, active: -1 });
  });
});
