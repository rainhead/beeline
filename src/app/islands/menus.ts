/**
 * Dismissal for the header's <details class="menu"> dropdowns. The menus are
 * fully functional without this (native <details> toggling); scripting adds
 * only the conventions a dropdown is expected to honor: clicking elsewhere or
 * pressing Escape closes it, and opening one closes the others.
 */

import { EDGE, placePanel } from "./panel-placement.js";

const openMenus = () => document.querySelectorAll<HTMLDetailsElement>("details.menu[open]");

document.addEventListener("click", (e) => {
  for (const menu of openMenus()) {
    if (!(e.target instanceof Node) || !menu.contains(e.target)) menu.open = false;
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  for (const menu of openMenus()) menu.open = false;
});

// toggle doesn't bubble, so listen in the capture phase.
document.addEventListener(
  "toggle",
  (e) => {
    const opened = e.target;
    if (!(opened instanceof HTMLDetailsElement) || !opened.classList.contains("menu") || !opened.open) return;
    for (const menu of openMenus()) {
      if (menu !== opened) menu.open = false;
    }
  },
  true,
);

// A link marked data-close-details closes the <details> it is in without
// following the link, which is its fallback without scripting: the Place
// cell's Cancel goes back to the listing, which draws the cell closed. The
// form inside is put back as it was drawn.
document.addEventListener("click", (e) => {
  const link = (e.target as Element | null)?.closest?.("[data-close-details]");
  if (!link) return;
  const details = link.closest("details");
  if (details === null) return;
  e.preventDefault();
  details.querySelector("form")?.reset();
  details.open = false;
});

// A flag chip's box and a column menu's panel are fixed, so they do not scroll
// with the page (components.css, beeline-zlqm, beeline-d77w). Left in its own
// place a fixed box would open where its anchor would be if the page were not
// scrolled, often below the window; the stylesheet's anchor positioning only
// moves it, so a tall box that fits on neither side of its anchor still ran
// off, with its buttons out of reach. Here it is placed by hand in every
// browser: under the chip or heading, or above it when it does not fit below
// and there is more room above, never taller than the room on the side it
// opens (so it scrolls inside itself), and kept inside the window sideways
// (panel-placement.ts does the arithmetic). The `placed` class turns the
// stylesheet's own fallbacks off, since they would override these insets. It
// is placed again on scroll and resize while open.
const PLACED = "details.flag-menu[open], th details.col-menu[open]";
const PANEL = ":scope > .flag-panel, :scope > .menu-panel";

function placePanelOf(menu: HTMLDetailsElement): void {
  const summary = menu.querySelector<HTMLElement>(":scope > summary");
  const panel = menu.querySelector<HTMLElement>(PANEL);
  if (summary === null || panel === null) return;
  panel.classList.add("placed");
  const style = panel.style;
  // Measured at its natural height and as wide as it can be, from the window's
  // left edge: the scroll offset inside it would be lost here, which is why
  // scrolling inside the box does not place it again.
  style.top = style.bottom = style.maxHeight = "";
  style.left = `${EDGE}px`;
  const box = panel.getBoundingClientRect();
  const { clientWidth: width, clientHeight: height } = document.documentElement;
  const anchor = summary.getBoundingClientRect();
  const placement = placePanel({
    anchor,
    panel: { width: box.width, height: box.height },
    window: { width, height },
    margin: parseFloat(getComputedStyle(panel).marginTop) || 0,
    align: menu.closest("th.align-number") !== null ? "end" : "start",
  });
  style.top = placement.top === null ? "auto" : `${placement.top}px`;
  style.bottom = placement.bottom === null ? "auto" : `${placement.bottom}px`;
  style.left = `${placement.left}px`;
  style.maxHeight = `${placement.maxHeight}px`;
}

const placeOpen = () => {
  for (const menu of document.querySelectorAll<HTMLDetailsElement>(PLACED)) placePanelOf(menu);
};
document.addEventListener(
  "toggle",
  (e) => {
    const menu = e.target;
    if (menu instanceof HTMLDetailsElement && menu.open && menu.matches("details.flag-menu, th details.col-menu")) {
      placePanelOf(menu);
    }
  },
  true,
);
// Capture, so a scroll inside the table's sideways-scrolling wrapper counts
// too; but not a scroll inside the box itself, which does not move its anchor.
document.addEventListener(
  "scroll",
  (e) => {
    if (e.target instanceof Element && e.target.closest(".flag-panel, .col-menu > .menu-panel") !== null) return;
    placeOpen();
  },
  { capture: true, passive: true },
);
window.addEventListener("resize", placeOpen);
