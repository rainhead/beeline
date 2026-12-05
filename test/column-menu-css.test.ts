import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

/**
 * A column menu's panel is `position: fixed`, which gives it no place of its
 * own: it opened at its heading's left edge and ran off the right of the window
 * for the last columns (beeline-re6e). It is tied to its heading with CSS anchor
 * positioning. A browser test would cover the geometry; this holds the pieces
 * that make it work from being edited away.
 */
describe("column menu panel", () => {
  it("is anchored to its own heading, with fallbacks that keep it in the window", async () => {
    const css = await readFile("src/app/static/components.css", "utf8");
    // Each menu names its own anchor, so a panel never anchors to another column's heading.
    expect(css).toMatch(/th details\.col-menu \{ anchor-scope: --col-menu; \}/);
    expect(css).toMatch(/th details\.col-menu > summary \{ anchor-name: --col-menu; \}/);
    const panel = css.match(/@supports \(anchor-name: --col-menu\) and \(anchor-scope: --col-menu\) \{[\s\S]*?position-anchor: --col-menu;[\s\S]*?\n  \}/);
    expect(panel, "the anchored panel rule").not.toBeNull();
    expect(panel![0]).toContain("top: anchor(bottom)");
    expect(panel![0]).toContain("left: anchor(left)");
    expect(panel![0]).toContain("position-try-fallbacks: --col-menu-right");
    // The panel stays fixed so the table wrapper's sideways scroll cannot clip it.
    expect(css).toMatch(/th details\.col-menu > \.menu-panel \{\s*position: fixed;/);
  });
});

/**
 * A flag chip's box is fixed in the same way and ran off the bottom of the
 * window for a chip near it, where scrolling could not reach it (beeline-zlqm).
 * It is tied to its chip, with a fallback above it, and capped to the window;
 * islands/menus.ts places it by hand where anchors are missing.
 */
describe("flag chip panel", () => {
  it("is anchored to its own chip, can open above it, and is never taller than the window", async () => {
    const css = await readFile("src/app/static/components.css", "utf8");
    expect(css).toMatch(/details\.flag-menu \{ anchor-scope: --flag-chip; \}/);
    expect(css).toMatch(/details\.flag-menu > summary \{ anchor-name: --flag-chip; \}/);
    const panel = css.match(/@supports \(anchor-name: --flag-chip\) and \(anchor-scope: --flag-chip\) \{[\s\S]*?position-anchor: --flag-chip;[\s\S]*?\n  \}/);
    expect(panel, "the anchored panel rule").not.toBeNull();
    expect(panel![0]).toContain("top: anchor(bottom)");
    expect(panel![0]).toContain("--flag-chip-above");
    const base = css.match(/details\.flag-menu > \.flag-panel \{[^}]*\}/);
    expect(base![0]).toContain("position: fixed");
    expect(base![0]).toContain("max-height:");
    expect(base![0]).toContain("overflow-y: auto");
    // The script places the box in every browser, and its insets would be overridden by the fallbacks.
    expect(css).toMatch(/details\.flag-menu > \.flag-panel\.placed \{ position-try-fallbacks: none; \}/);
    const script = await readFile("src/app/islands/menus.ts", "utf8");
    expect(script).toContain('panel.classList.add("placed")');
  });
});

/**
 * Three layout faults that a browser showed and this suite cannot: the page
 * scrolling sideways on a phone (beeline-u5tj), a column menu's border painted
 * over by the heading to its right (beeline-0w61), and a checkbox stretched
 * across a menu's panel. Each rule is a one-line fix, and this holds it from
 * being edited away; the geometry was measured in a browser.
 */
describe("listing layout rules", () => {
  it("makes the scroll wrapper the containing block of the text positioned inside it", async () => {
    const css = await readFile("src/app/static/components.css", "utf8");
    expect(css).toMatch(/\.table-scroll \{ position: relative; \}/);
    // contain: paint would make the wrapper the containing block of the fixed menu panels and clip them.
    expect(css).not.toMatch(/\.table-scroll[^{]*\{[^}]*contain:/);
  });

  it("raises the heading cell whose menu is open above the cells beside it, where headings are sticky", async () => {
    const css = await readFile("src/app/static/components.css", "utf8");
    const wide = css.match(/@media \(min-width: 64rem\) \{[\s\S]*?\n\}/);
    expect(wide, "the wide-screen block that makes the heading row sticky").not.toBeNull();
    expect(wide![0]).toContain("position: sticky");
    expect(wide![0]).toMatch(/main > \.table-scroll thead th:has\(details\[open\]\) \{ z-index: var\(--layer-menu\); \}/);
  });

  it("leaves a checkbox or radio button in a column menu its own width", async () => {
    const css = await readFile("src/app/static/components.css", "utf8");
    const rule = css.match(/\.col-filter input:not\(([^)]*)\)[^{]*\{([^}]*)\}/);
    expect(rule, "the rule that widens a menu's inputs").not.toBeNull();
    expect(rule![1]).toContain('type="checkbox"');
    expect(rule![1]).toContain('type="radio"');
    expect(rule![2]).toContain("width: 100%");
    // No second rule may widen every input again.
    expect(css).not.toMatch(/\.col-filter input\s*[,{]/);
  });
});

/**
 * Where the heading row is sticky (64rem and wider) a column menu's panel stays under the stuck heading, so a panel
 * taller than the window less the heading could not be seen whole and its Apply button was out of reach (beeline-d77w).
 * It is held to the window less the heading and scrolls inside itself, only in that block. The geometry was measured in
 * a browser.
 */
describe("column menu panel under a sticky heading", () => {
  it("is capped and scrolls inside itself, in the wide-window block only", async () => {
    const css = await readFile("src/app/static/components.css", "utf8");
    const block = css.match(/@media \(min-width: 64rem\) \{[\s\S]*?\n\}\n/);
    expect(block, "the sticky-heading block").not.toBeNull();
    expect(block![0]).toContain("position: sticky");
    expect(block![0]).toMatch(/th details\.col-menu > \.menu-panel \{ max-height: calc\(100vh - 3rem\); overflow-y: auto; \}/);
    // Nothing for a narrower window, where the panel goes with the page.
    expect(css.replace(block![0], "")).not.toMatch(/col-menu > \.menu-panel \{[^}]*max-height/);
  });
});

/**
 * Below 64rem the table scrolls sideways in its frame, so a heading can sit anywhere in the window and a panel hung from
 * it ran off the window's side on a phone (beeline-d77w, beeline-0xgh). The panel takes its sides from the window there,
 * and the anchored left and right rules and fallbacks must not put it back. The geometry was measured in browsers.
 */
describe("column menu panel on a narrow window", () => {
  it("takes its sides from the window and keeps only the vertical fallback", async () => {
    const css = await readFile("src/app/static/components.css", "utf8");
    const block = css.match(/@media \(max-width: 63\.99rem\) \{[\s\S]*?\n\}\n/);
    expect(block, "the narrow-window block").not.toBeNull();
    const rule = block![0].match(/th details\.col-menu > \.menu-panel,\s*th\.align-number details\.col-menu > \.menu-panel \{[^}]*\}/);
    expect(rule, "the rule for both kinds of column").not.toBeNull();
    expect(rule![0]).toContain("left: var(--space-4)");
    expect(rule![0]).toContain("right: var(--space-4)");
    expect(rule![0]).toContain("width: auto");
    // The fallbacks that change left or right would override it, so only the one that moves it above its heading stays.
    expect(block![0]).toMatch(/position-try-fallbacks: --col-menu-above; \}/);
    expect(block![0]).not.toMatch(/--col-menu-(left|right|above-right)/);
    // It comes after the anchored rules it overrides.
    expect(css.indexOf("@media (max-width: 63.99rem)")).toBeGreaterThan(css.indexOf("@position-try --col-menu-above-right"));
  });
});

