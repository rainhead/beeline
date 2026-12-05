import render from "dom-serializer";
import { type AnyNode, type ChildNode, type ParentNode, isTag, isText } from "domhandler";
import { parseDocument } from "htmlparser2";

/**
 * Dropping the empty wrappers Outlook leaves in an issue, on a parsed tree (beeline-2zej.7).
 *
 * Outlook follows every paragraph with an empty one (`<p>&nbsp;</p>`, often holding an empty span or an `<o:p>`),
 * and a lone picture may sit in a span or a link. This is done on the tree the parser built from the already cleaned
 * text, never on the text with patterns, and the caller sanitizes what is serialized once more.
 *
 * A `p` or `div` goes, with everything in it, when nothing in it is text other than spaces and non-breaking spaces
 * and it holds no `img`, `hr`, table, table cell or list item (a paragraph of only line breaks goes: Outlook writes
 * spacers so). A `span` goes only when nothing in it is text, not even a space, and it holds no picture or line
 * break: a span of one space may be what joins two words, even inside another inline element. A line break, a table
 * cell and a list item are never removed themselves. The walk takes children before parents and keeps its own
 * stack, since an email may nest hundreds of levels deep, and the nodes to remove are collected and taken out of
 * each parent once, so many empty siblings cost no more than their number.
 */

interface Held {
  /** Some text that is not a space. */
  words: boolean;
  /** Some text at all, spaces included. */
  text: boolean;
  /** An element that is content in itself. */
  solid: boolean;
  /** A line break, which a paragraph may hold and still be empty, and a span may not. */
  broken: boolean;
}

const SOLID = new Set(["img", "hr", "table", "thead", "tbody", "tfoot", "tr", "td", "th", "caption", "li", "ul", "ol"]);
const NOT_SPACE = /[^\s ]/;

export function dropEmptyWrappers(html: string): { html: string; empty: boolean } {
  const doc = parseDocument(html);
  // Parents before children, on a stack of our own; the reverse is children before parents.
  const order: AnyNode[] = [];
  const stack: AnyNode[] = [doc];
  while (stack.length > 0) {
    const node = stack.pop()!;
    order.push(node);
    if ("children" in node) for (const child of node.children) stack.push(child);
  }
  const held = new Map<AnyNode, Held>();
  const gone = new Set<AnyNode>();
  for (let i = order.length - 1; i >= 0; i--) {
    const node = order[i]!;
    if (isText(node)) {
      held.set(node, { words: NOT_SPACE.test(node.data), text: node.data !== "", solid: false, broken: false });
      continue;
    }
    if (!("children" in node)) continue;
    const here: Held = { words: false, text: false, solid: isTag(node) && SOLID.has(node.name), broken: isTag(node) && node.name === "br" };
    for (const child of node.children) {
      const h = held.get(child);
      if (h === undefined || gone.has(child)) continue;
      here.words ||= h.words;
      here.text ||= h.text;
      here.solid ||= h.solid;
      here.broken ||= h.broken;
    }
    held.set(node, here);
    if (!isTag(node) || node.parent === null) continue;
    if (node.name === "span" ? !here.solid && !here.text && !here.broken : (node.name === "p" || node.name === "div") && !here.solid && !here.words) {
      gone.add(node);
    }
  }
  // Each parent that lost a child is rebuilt once: its list of children, and the links between neighbours.
  const parents = new Set<ParentNode>();
  for (const node of gone) if (node.parent !== null && !gone.has(node.parent)) parents.add(node.parent);
  for (const parent of parents) {
    const kept: ChildNode[] = parent.children.filter((child) => !gone.has(child));
    kept.forEach((child, i) => {
      child.prev = i > 0 ? kept[i - 1]! : null;
      child.next = i < kept.length - 1 ? kept[i + 1]! : null;
    });
    parent.children = kept;
  }
  // Nothing to show: no text but spaces, and no picture, rule, table or list. Told from the tree, not from the text.
  const top = held.get(doc);
  return { html: render(doc, { encodeEntities: "utf8" }), empty: top === undefined || (!top.words && !top.solid) };
}
