import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { EDGE, placePanel, type PanelMeasure } from "../src/app/islands/panel-placement.js";

/**
 * Where a fixed menu panel goes (beeline-d77w). A column menu's panel is fixed,
 * so the page's scroll cannot bring a panel taller than the room beside its
 * heading into reach: it takes the room as its maximum height and scrolls
 * inside itself. The geometry is in these numbers; that a browser draws it so
 * was checked by hand, since the suite has no browser.
 */
const base: PanelMeasure = {
  anchor: { top: 100, bottom: 130, left: 400, right: 480 },
  panel: { width: 300, height: 200 },
  window: { width: 1280, height: 900 },
  margin: 4,
};

describe("placePanel", () => {
  it("leaves a panel that fits where it was: below the heading, its left edges lined up", () => {
    const p = placePanel(base);
    expect(p).toMatchObject({ side: "below", top: 130, bottom: null, left: 400 });
    expect(p.maxHeight).toBeGreaterThanOrEqual(base.panel.height);
  });

  it("caps a tall panel at the room below, so it scrolls inside itself", () => {
    const p = placePanel({ ...base, panel: { width: 300, height: 800 } });
    expect(p.side).toBe("below");
    expect(p.maxHeight).toBe(900 - 130 - 4 - EDGE);
    expect(p.maxHeight).toBeLessThan(800);
  });

  it("opens above a heading near the bottom when there is more room there", () => {
    const anchor = { top: 600, bottom: 630, left: 400, right: 480 };
    const p = placePanel({ ...base, anchor, panel: { width: 300, height: 400 } });
    expect(p).toMatchObject({ side: "above", top: null, bottom: 900 - 600 });
    expect(p.maxHeight).toBe(600 - 4 - EDGE);
  });

  it("stays below when the room below is the larger, even if the panel does not fit", () => {
    const p = placePanel({ ...base, panel: { width: 300, height: 2000 } });
    expect(p.side).toBe("below");
  });

  it("never gives a negative height, in a window shorter than the margins", () => {
    const p = placePanel({ ...base, window: { width: 844, height: 40 }, anchor: { top: 5, bottom: 35, left: 0, right: 80 }, panel: { width: 300, height: 400 } });
    expect(p.maxHeight).toBe(0);
  });

  it("lines up with the heading's right edge for a column of figures", () => {
    const p = placePanel({ ...base, align: "end", anchor: { top: 100, bottom: 130, left: 700, right: 780 } });
    expect(p.left).toBe(780 - 300);
  });

  it("switches to the other edge, then stays inside the window, where it would run off", () => {
    const right = { top: 100, bottom: 130, left: 1170, right: 1250 };
    expect(placePanel({ ...base, anchor: right }).left).toBe(1250 - 300);
    const narrow = placePanel({ ...base, window: { width: 390, height: 844 }, anchor: { top: 0, bottom: 30, left: 150, right: 250 } });
    expect(narrow.left).toBe(390 - 300 - EDGE);
    const wide = placePanel({ ...base, window: { width: 320, height: 844 }, panel: { width: 400, height: 100 } });
    expect(wide.left).toBe(EDGE);
  });
});

describe("column menu panel in the stylesheet", () => {
  it("scrolls inside itself, and the script's placing turns the anchor fallbacks and right inset off", async () => {
    const css = await readFile("src/app/static/components.css", "utf8");
    const base = css.match(/th details\.col-menu > \.menu-panel \{[^}]*\}/);
    expect(base![0]).toContain("max-height:");
    expect(base![0]).toContain("overflow-y: auto");
    expect(css).toMatch(/th\.align-number details\.col-menu > \.menu-panel\.placed \{ right: auto; position-try-fallbacks: none; \}/);
    const script = await readFile("src/app/islands/menus.ts", "utf8");
    expect(script).toContain("th details.col-menu[open]");
    expect(script).toContain('panel.classList.add("placed")');
  });
});
