import sanitizeHtml from "sanitize-html";

/**
 * Cleaning an emailed issue for the page (beeline-2zej.7).
 *
 * The stored HTML is the email as received, written in Outlook, with its own
 * styles and scripts-in-waiting. It is cleaned each time a page is drawn and
 * never stored cleaned, so a better rule applies to every issue at once. The
 * cleaning is an allowlist: what is not named here is dropped. The site's
 * content policy (src/app/security-headers.ts) already refuses remote images
 * and inline scripts, so this is the second lock on the same door, and the
 * first one on what the page says.
 *
 * Kept: headings, paragraphs, lists, links, emphasis, line breaks, tables and
 * images. Dropped: scripts, styles, forms, the head, and the attributes
 * `style`, `class` and `id`. A link may go only to http, https, mailto or tel.
 * An image stays only where it is one the issue carries (`cid:`), pointed at
 * the route that serves the stored file; a remote image is dropped, since it
 * would tell the sender's server who read the issue. Outlook's link scanner
 * wraps every address (`https://*.safelinks.protection.outlook.com/?url=...`),
 * so a link is unwrapped to the real address, and `utm_` parameters are
 * removed from it.
 */

export interface CleanOptions {
  /** Where the stored image for a Content-ID is served, or null where the issue carries no such image. */
  imageHref: (cid: string) => string | null;
}

const LINK_SCHEMES = ["http", "https", "mailto", "tel"] as const;
const SAFELINK_HOST = /^[a-z0-9-]+\.safelinks\.protection\.outlook\.com$/i;

/** The most wrappers peeled off one address: a link scanned twice is wrapped twice. */
const MAX_UNWRAPS = 3;

/**
 * The address a link really goes to, or null where it has none Beeline shows:
 * unwrapped from Outlook's scanner, stripped of `utm_` parameters, and limited
 * to the allowed schemes.
 */
export function cleanLink(href: string): string | null {
  let current = href.trim();
  for (let i = 0; i <= MAX_UNWRAPS; i++) {
    let url: URL;
    try {
      url = new URL(current);
    } catch {
      return null;
    }
    const scheme = url.protocol.slice(0, -1).toLowerCase();
    if (!(LINK_SCHEMES as readonly string[]).includes(scheme)) return null;
    if ((scheme === "http" || scheme === "https") && SAFELINK_HOST.test(url.hostname)) {
      const real = url.searchParams.get("url");
      if (real === null || i === MAX_UNWRAPS) return null;
      current = real.trim();
      continue;
    }
    if (scheme !== "http" && scheme !== "https") return current;
    let stripped = false;
    for (const key of [...url.searchParams.keys()]) {
      if (key.toLowerCase().startsWith("utm_")) {
        url.searchParams.delete(key);
        stripped = true;
      }
    }
    return stripped ? url.toString() : current;
  }
  return null;
}

/** The Content-ID in a `cid:` source, which a message may write percent-encoded or in angle brackets. */
function cidOf(src: string): string | null {
  const match = /^cid:(.*)$/i.exec(src.trim());
  if (match === null) return null;
  let cid = match[1]!;
  try {
    cid = decodeURIComponent(cid);
  } catch {
    // Not percent-encoded after all: use it as written.
  }
  return cid.replace(/^<|>$/g, "");
}

/**
 * Outlook follows every paragraph with an empty one (`<p>&nbsp;</p>`, often with an empty span or `<o:p>` in it).
 * A paragraph or division with only spaces in it and no picture anywhere beneath it goes, and so does a span with
 * nothing in it at all. A span holding one space stays, since it may be the space between two words
 * (`bold</b><span> </span>text`); a paragraph made of such spans is empty and goes whole. A break, a table cell and a
 * list item are never dropped.
 *
 * This works on the cleaned text, where these three tags have no attributes, and not in the sanitizer's filter, which
 * sees only the pictures that are direct children of an element and so dropped a picture wrapped in a span or a link.
 * The innermost elements are judged first and the pass is repeated until nothing changes, so a division of empty
 * paragraphs goes too.
 */
function dropEmptyWrappers(html: string): string {
  const empty = /<(p|div)>((?:(?!<\/?(?:p|div)>)[\s\S])*?)<\/\1>/g;
  for (;;) {
    const next = html.replaceAll("<span></span>", "").replace(empty, (whole: string, _tag: string, inner: string) => {
      const words = inner.replace(/<[^>]*>/g, "").replace(/[\s\u00a0]/g, "");
      return words === "" && !/<img\b/.test(inner) ? "" : whole;
    });
    if (next === html) return html;
    html = next;
  }
}

export function cleanNewsletterHtml(dirty: string, { imageHref }: CleanOptions): string {
  return dropEmptyWrappers(sanitizeHtml(dirty, {
    allowedTags: [
      "h1", "h2", "h3", "h4", "h5", "h6",
      "p", "div", "span", "blockquote", "hr", "br",
      "ul", "ol", "li",
      "a", "strong", "b", "em", "i", "u", "sup", "sub",
      "table", "thead", "tbody", "tfoot", "tr", "td", "th", "caption",
      "img",
    ],
    allowedAttributes: {
      a: ["href"],
      img: ["src", "alt"],
      td: ["colspan", "rowspan"],
      th: ["colspan", "rowspan"],
    },
    allowedSchemes: [...LINK_SCHEMES],
    allowedSchemesAppliedToAttributes: ["href"],
    allowProtocolRelative: false,
    // A tag's text goes with it: a message's title would otherwise be the first line of the page.
    nonTextTags: ["style", "script", "textarea", "option", "title", "head", "noscript"],
    transformTags: {
      // The page's own heading is the subject, so the email's headings go one level down.
      h1: "h2",
      h2: "h3",
      h3: "h4",
      h4: "h5",
      h5: "h6",
      a: (tagName, attribs) => {
        const next: Record<string, string> = { ...attribs };
        const href = attribs.href === undefined ? null : cleanLink(attribs.href);
        if (href === null) delete next.href;
        else next.href = href;
        return { tagName, attribs: next };
      },
      img: (tagName, attribs) => {
        const next: Record<string, string> = { ...attribs };
        const cid = attribs.src === undefined ? null : cidOf(attribs.src);
        const href = cid === null ? null : imageHref(cid);
        // The remote ones, and the ones the issue did not carry, lose their source and so the whole tag below.
        if (href === null) delete next.src;
        else next.src = href;
        return { tagName, attribs: next };
      },
    },
    exclusiveFilter: (frame) => frame.tag === "img" && frame.attribs.src === undefined,
  }));
}
