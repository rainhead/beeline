/**
 * Where a fixed panel goes against the window, worked out from measurements
 * alone so a test can hold it without a browser. menus.ts takes the
 * measurements and applies the answer, to a flag chip's box and a column
 * menu's panel alike: a fixed panel cannot be scrolled to with the page, so one
 * taller than the room beside its heading must scroll inside itself.
 */

/** The gap kept between a panel and the window's edge, in pixels. */
export const EDGE = 16;

export interface PanelMeasure {
  /** The heading or chip the panel hangs from, in window coordinates. */
  anchor: { top: number; bottom: number; left: number; right: number };
  /** The panel at its natural size: no maximum height, scrolled to the top. */
  panel: { width: number; height: number };
  /** The window's size, without scroll bars. */
  window: { width: number; height: number };
  /** The panel's own margin above and below, which keeps it clear of the anchor. */
  margin: number;
  /** The edge the panel lines up with: the anchor's left (the default) or its right. */
  align?: "start" | "end";
}

export interface PanelPlacement {
  side: "below" | "above";
  /** Pixels from the window's top, when the panel opens below; null otherwise. */
  top: number | null;
  /** Pixels from the window's bottom, when the panel opens above; null otherwise. */
  bottom: number | null;
  left: number;
  /** The room on the side it opens, below zero never. */
  maxHeight: number;
}

/**
 * Below the anchor, or above it when the panel does not fit below and there is
 * more room above; never taller than the room on that side. Sideways it lines
 * up with the anchor's left edge (or right edge for `align: "end"`), switches
 * to the other edge where that would leave the window, and is then kept inside.
 */
export function placePanel(m: PanelMeasure): PanelPlacement {
  const { anchor, panel, margin } = m;
  const below = m.window.height - anchor.bottom - margin - EDGE;
  const above = anchor.top - margin - EDGE;
  const openBelow = panel.height <= below || below >= above;
  const start = anchor.left;
  const end = anchor.right - panel.width;
  const preferred = m.align === "end" ? end : start;
  const other = m.align === "end" ? start : end;
  const fits = (left: number) => left >= EDGE && left + panel.width <= m.window.width - EDGE;
  const chosen = fits(preferred) || !fits(other) ? preferred : other;
  const left = Math.max(EDGE, Math.min(chosen, m.window.width - panel.width - EDGE));
  return openBelow
    ? { side: "below", top: anchor.bottom, bottom: null, left, maxHeight: Math.max(below, 0) }
    : { side: "above", top: null, bottom: m.window.height - anchor.top, left, maxHeight: Math.max(above, 0) };
}
