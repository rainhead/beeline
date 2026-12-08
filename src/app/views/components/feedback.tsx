import type { Child } from "hono/jsx";
import { messagesFor } from "../../messages/index.js";
import type { Tone } from "./chip.js";

/**
 * Asides and absences.
 */

/**
 * A callout is an aside: why this screen behaves the way it does, when the
 * data was last refreshed, what will happen next. It is not an alert — it
 * never interrupts, and it carries no icon. A blocking or warning callout
 * begins with its level in words, visible to a screen reader only, so the
 * colour of its rule is not the one sign of it (beeline-1f6x).
 */
export function Callout({ tone = "neutral", children }: { tone?: Tone; children: Child }) {
  const level = tone === "blocking" || tone === "warning" ? messagesFor(null).calloutLevel[tone] : undefined;
  return (
    <div class={tone === "neutral" ? "callout" : `callout ${tone}`}>
      {level !== undefined && <span class="visually-hidden">{level}: </span>}
      {children}
    </div>
  );
}

/**
 * An empty state says what would be here and why it isn't — never an
 * apology, never a bare dash. "Nothing needs your attention" is a result,
 * so it gets a heading and a reason, the same as a page with content
 * (/design/voice).
 */
export function EmptyState({ heading, children }: { heading?: Child; children: Child }) {
  return (
    <div class="empty">
      {heading !== undefined && <h3>{heading}</h3>}
      <p>{children}</p>
    </div>
  );
}
