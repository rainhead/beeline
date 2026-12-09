/**
 * A listing row's number moves into its record's heading, and back (beeline-agg3).
 *
 * The browser draws the change between two pages as a view transition when
 * the stylesheet asks for one (layout.css). The record page names its heading
 * `record-number` in CSS. A listing may name only one element, the row that
 * was opened or left: two elements with one name, and the browser skips the
 * whole transition. So the listing does it from the two page events, and only
 * for that row: `pageswap` on the page being left (the row clicked, found by
 * where the navigation goes) and `pagereveal` on the page arriving (the row
 * the reader came from, by where they were).
 *
 * Both events are new, so each is only listened for where it exists; a browser
 * without them loads the page as it always did.
 */

/** What the two events carry that this reads. */
interface Activation {
  entry?: { url?: string | null };
  from?: { url?: string | null } | null;
}
interface TransitionEvent extends Event {
  viewTransition?: { finished: Promise<unknown> } | null;
  activation?: Activation | null;
}

const NAME = "record-number";

/** The record a URL is the page of, as the listings link to it (`/specimens/12`, `/samples/7`), or null for any other page. */
export function recordPath(url: string | null | undefined, origin: string): string | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url, origin);
  } catch {
    return null;
  }
  if (parsed.origin !== origin) return null;
  return /^\/(specimens|samples)\/\d+$/.test(parsed.pathname) ? parsed.pathname : null;
}

/** The element on this page that shows a record's number (`data-record-number` holds the record's path), if the page lists it. */
function numberOf(path: string): HTMLElement | null {
  for (const el of document.querySelectorAll<HTMLElement>("[data-record-number]")) {
    if (el.dataset.recordNumber === path) return el;
  }
  return null;
}

function clearNames() {
  for (const el of document.querySelectorAll<HTMLElement>("[data-record-number]")) el.style.removeProperty("view-transition-name");
}

/** Name the number of a record, and take the name off when the transition is over. */
function nameFor(event: TransitionEvent, path: string | null) {
  // A page restored from the back/forward cache still has the name from when it was left.
  clearNames();
  const transition = event.viewTransition;
  if (!transition || path === null) return;
  const el = numberOf(path);
  if (!el) return;
  el.style.setProperty("view-transition-name", NAME);
  const clear = () => el.style.removeProperty("view-transition-name");
  transition.finished.then(clear, clear);
}

export function installRecordTransition() {
  if (typeof window === "undefined" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  // Leaving: the number in the row the reader opened.
  window.addEventListener("pageswap", (e) => {
    const event = e as TransitionEvent;
    nameFor(event, recordPath(event.activation?.entry?.url, location.origin));
  });
  // Arriving: the number in the row of the record they came back from.
  window.addEventListener("pagereveal", (e) => {
    // The arriving page's activation is on `navigation`, not on the event.
    const activation = (window as unknown as { navigation?: { activation?: Activation | null } }).navigation?.activation;
    nameFor(e as TransitionEvent, recordPath(activation?.from?.url, location.origin));
  });
}
