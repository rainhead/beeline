import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { DataTable } from "../src/app/views/components/index.js";
import { SegmentedField } from "../src/app/views/components/index.js";
import { ICON_SET } from "../src/app/views/icons.js";

const html = (node: unknown): string => String(node);

// The paths of the two arrows as the icon set draws them: up is M4.5 10.5 12 3, down is M19.5 13.5 12 21.
const UP = "M4.5 10.5 12 3m0 0 7.5 7.5M12 3v18";
const DOWN = "M19.5 13.5 12 21m0 0-7.5-7.5M12 21V3";

const twoOrders = (current: "asc" | "desc" | null) => ({
  menuLabel: "Date: sort",
  sort: { current, ascHref: "/a", descHref: "/d", ascLabel: "Oldest first", descLabel: "Newest first" },
});

/** The menu's panel and its summary, cut apart. */
function parts(out: string) {
  const summary = out.slice(out.indexOf("<summary"), out.indexOf("</summary>"));
  const panel = out.slice(out.indexOf('<div class="menu-panel">'), out.indexOf("</details>"));
  return { summary, panel };
}

describe("a column menu's order rows", () => {
  it("gives each order an arrow in a slot of its own, ascending up and descending down, and names it in words", () => {
    const { panel } = parts(html(<DataTable columns={[{ label: "Date", menu: twoOrders(null) }]}><tr /></DataTable>));
    expect(panel).toContain(`<a href="/a"><span class="row-icon">`);
    expect(panel).toContain(`<a href="/d"><span class="row-icon">`);
    const asc = panel.slice(panel.indexOf('href="/a"'), panel.indexOf('href="/d"'));
    const desc = panel.slice(panel.indexOf('href="/d"'));
    expect(asc).toContain(UP);
    expect(asc).not.toContain(DOWN);
    expect(desc).toContain(DOWN);
    expect(desc).not.toContain(UP);
    expect(asc).toContain("</span>Oldest first</a>");
    expect(desc).toContain("</span>Newest first</a>");
    // Every icon is decoration: the row's words are its accessible name.
    expect(panel.match(/<svg[^>]*aria-hidden="true"/g)).toHaveLength(2);
  });

  it("draws the same arrow in the heading as in the row of the order in force", () => {
    for (const current of ["asc", "desc"] as const) {
      const { summary, panel } = parts(html(<DataTable columns={[{ label: "Date", menu: twoOrders(current) }]}><tr /></DataTable>));
      const arrow = current === "asc" ? UP : DOWN;
      expect(summary).toContain(arrow);
      const forced = panel.slice(panel.indexOf(`<a href="/${current === "asc" ? "a" : "d"}"`));
      expect(forced.slice(0, forced.indexOf("</a>"))).toContain(arrow);
    }
  });

  it("marks only the order in force, with aria-current, and the heading arrow is absent when none is", () => {
    const none = parts(html(<DataTable columns={[{ label: "Date", menu: twoOrders(null) }]}><tr /></DataTable>));
    expect(none.panel).not.toContain("aria-current");
    expect(none.summary.match(/<svg/g)).toHaveLength(1);
    const asc = parts(html(<DataTable columns={[{ label: "Date", menu: twoOrders("asc") }]}><tr /></DataTable>));
    expect(asc.panel.match(/aria-current="true"/g)).toHaveLength(1);
    expect(asc.panel).toMatch(/<a href="\/a" aria-current="true">/);
    expect(asc.summary.match(/<svg/g)).toHaveLength(2);
  });

  it("shows one row with its arrow and its hint in the quiet style for a column with one order, never a second row", () => {
    const menu = {
      menuLabel: "Determination: sort",
      sort: {
        current: null,
        ascHref: "/a",
        descHref: "/d",
        ascLabel: "Oldest first",
        descLabel: "Recently determined",
        onlyDesc: { hint: "Puts first what experts named lately." },
      },
    } as const;
    const { panel } = parts(html(<DataTable columns={[{ label: "Determination", menu }]}><tr /></DataTable>));
    expect(panel.match(/<a href=/g)).toHaveLength(1);
    expect(panel).toContain(`<a href="/d"><span class="row-icon">`);
    expect(panel).toContain(DOWN);
    expect(panel).toContain("</span>Recently determined</a>");
    expect(panel).toContain(`<p class="quiet">Puts first what experts named lately.</p>`);
    expect(panel).not.toContain("Oldest first");
  });
});

describe("the rules that make a menu's order rows read as actions", () => {
  it("sets them in the link colour at medium weight with the icon slot, and lines a hint up with the words", async () => {
    const css = await readFile("src/app/static/components.css", "utf8");
    const row = css.match(/\.col-menu \.menu-section > a \{[^}]*\}/);
    expect(row![0]).toContain("color: var(--md-sys-color-primary)");
    expect(row![0]).toContain("font-weight: 500");
    expect(css).toMatch(/\.col-menu \.menu-section \.row-icon \{[^}]*width: 1\.25rem/);
    expect(css).toMatch(/\.col-menu \.menu-section > p\.quiet \{ padding-left: calc\(var\(--space-4\) \+ 1\.25rem \+ var\(--space-2\)\); \}/);
    // Today's marking of the order in force is kept.
    expect(css).toMatch(/\.menu-panel a\[aria-current\] \{ font-weight: 700; \}/);
  });
});

describe("the tray icons", () => {
  it("are in the icon set for the design page, as decoration", () => {
    for (const name of ["ArrowDownTrayIcon", "ArrowUpTrayIcon"]) {
      const entry = ICON_SET.find((icon) => icon.name === name);
      expect(entry, name).toBeDefined();
      expect(html(entry!.render())).toContain('aria-hidden="true"');
    }
  });
});

describe("SegmentedField", () => {
  const out = html(
    <SegmentedField
      name="labels"
      label="Labels"
      value="waiting"
      options={[
        ["any", "Any"],
        ["waiting", "Waiting"],
        ["printed", "Printed"],
      ]}
      hint="A hint"
    />,
  );

  it("is a fieldset with a legend, a radio per option with the form's value, and the current one checked", () => {
    expect(out).toContain('<fieldset class="field segmented-field"><legend>Labels</legend>');
    expect([...out.matchAll(/<input type="radio" name="labels" value="([a-z]+)"( checked="")?\/>/g)].map((m) => [m[1], m[2] !== undefined])).toEqual([
      ["any", false],
      ["waiting", true],
      ["printed", false],
    ]);
    expect(out).toContain("<span>Waiting</span>");
    expect(out).toContain('<p class="field-hint">A hint</p>');
  });

  it("checks nothing when the value is none of the options", () => {
    expect(html(<SegmentedField name="x" label="X" value="" options={[["a", "A"]]} />)).not.toContain("checked");
  });

  it("is styled like the scope toggle: hidden radio that is not display none, focus ring inside, chosen colours shared", async () => {
    const css = await readFile("src/app/static/components.css", "utf8");
    const radio = css.match(/\.segmented input\[type="radio"\] \{[^}]*\}/)![0];
    expect(radio).toContain("opacity: 0");
    expect(radio).not.toContain("display: none");
    expect(css).toContain("outline-offset: -2px");
    expect(css).toContain(".col-filter .segmented label { padding-inline: var(--space-2); }");
    const chosen = css.match(/\.segmented label:has\(input:checked\) \{[^}]*\}/)![0];
    const current = css.match(/\.segmented a\[aria-current\] \{[^}]*\}/)![0];
    for (const decl of ["background: var(--md-sys-color-secondary-container)", "color: var(--md-sys-color-on-secondary-container)"]) {
      expect(chosen).toContain(decl);
      expect(current).toContain(decl);
    }
  });
});
