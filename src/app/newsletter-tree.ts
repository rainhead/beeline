import render from "dom-serializer";
import { type AnyNode, type ChildNode, type Element, isTag, isText } from "domhandler";
import { removeElement } from "domutils";
import { parseDocument } from "htmlparser2";

/**
 * Dropping the empty wrappers Outlook leaves in an issue, on a parsed tree (beeline-2zej.7).
 *
 * Outlook follows every paragraph with an empty one (`<p>&nbsp;</p>`, often holding an empty span or an `<o:p>`),
 * and a lone picture may sit in a span or a link. This is done on the tree the parser built from the already cleaned
 * text, never on the text with patterns, and the caller sanitizes what is serialized once more.
 *
 * A `p` or `div` goes when nothing in it is text other than spaces and non-breaking spaces and it holds no `img`,
 * `hr`, table, table cell or list item (a paragraph of only line breaks goes: Outlook writes spacers so). A span goes
 * when it holds nothing at all, or only spaces and has no neighbour with content (a span of one space between two
 * words stays). A line break, a table cell and a list item are never removed themselves. The walk takes children
 * before parents and keeps its own stack, since an email may nest hundreds of levels deep.
 */

interface Held {
  /** Some text that is not a space. */
  words: boolean;
  /** Some text at all, spaces included. */
  text: boolean;
  /** An element that is content in itself. */
  solid: boolean;
}

const SOLID = new Set(["img", "hr", "table", "thead", "tbody", "tfoot", "tr", "td", "th", "caption", "li", "ul", "ol"]);
const WRAPPERS = new Set(["p", "div", "span"]);
const NOT_SPACE = /[^\s ]/;

export function dropEmptyWrappers(html: string): string {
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
  const hasContent = (node: ChildNode | null): boolean => {
    if (node === null) return false;
    if (isText(node)) return node.data !== "";
    const h = held.get(node);
    return isTag(node) && (h === undefined ? true : h.text || h.solid || SOLID.has(node.name) || node.name === "br");
  };
  for (let i = order.length - 1; i >= 0; i--) {
    const node = order[i]!;
    if (isText(node)) {
      held.set(node, { words: NOT_SPACE.test(node.data), text: node.data !== "", solid: false });
      continue;
    }
    if (!("children" in node)) continue;
    const here: Held = { words: false, text: false, solid: isTag(node) && SOLID.has(node.name) };
    for (const child of node.children) {
      const h = held.get(child);
      if (h === undefined) continue;
      here.words ||= h.words;
      here.text ||= h.text;
      here.solid ||= h.solid;
    }
    held.set(node, here);
    if (!isTag(node) || !WRAPPERS.has(node.name) || node.parent === null) continue;
    const gone =
      node.name === "span"
        ? !here.solid && (!here.text || (!here.words && !hasContent(node.prev) && !hasContent(node.next)))
        : !here.solid && !here.words;
    if (gone) {
      removeElement(node as Element);
      held.delete(node);
    }
  }
  return render(doc, { encodeEntities: "utf8" });
}
