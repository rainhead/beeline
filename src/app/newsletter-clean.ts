import sanitizeHtml from "sanitize-html";
import { dropEmptyWrappers } from "./newsletter-tree.js";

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
 * `style`, `class` and `id`. A picture keeps the size its email stated, as `width` and `height` in whole
 * pixels, read from those attributes or from the `width`/`height` of its inline style. A link may go only to http, https, mailto or tel.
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
  /** The description of a picture the email gave none for. */
  imageAlt: string;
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

/** A size as the page may carry it: digits only, one to four of them. */
const PLAIN_PIXELS = /^\d{1,4}$/;

const PIXELS_PER: Record<string, number> = { px: 1, in: 96, pt: 4 / 3 };

/** The whole pixels an inline style gives for `property` (`width:0.25in` is 24), or null where it gives none in px, in or pt. A declaration that is not valid CSS for a size is ignored. */
function styleSize(style: string, property: "width" | "height"): string | null {
  let found: string | null = null;
  for (const declaration of style.split(";")) {
    const colon = declaration.indexOf(":");
    if (colon < 0 || declaration.slice(0, colon).trim().toLowerCase() !== property) continue;
    const value = declaration.slice(colon + 1).trim();
    // Email text: refuse a long value before matching, and keep the digit runs of the pattern from overlapping.
    if (value.length === 0 || value.length > 20) continue;
    const supported = /^(\d+(?:\.\d+)?|\.\d+)(px|in|pt)$/i.exec(value);
    // The last valid declaration of a property is the one a browser uses.
    if (supported !== null) found = String(Math.round(Number(supported[1]) * PIXELS_PER[supported[2]!.toLowerCase()]!));
    // Valid CSS for a size, but not one the page supports: no size from the style.
    else if (/^auto$/i.test(value) || /^(\d+(?:\.\d+)?|\.\d+)(%|em|rem|cm|mm|vw|vh)$/i.test(value)) found = null;
    // Anything else is not valid CSS here, and a browser ignores the declaration.
  }
  return found !== null && PLAIN_PIXELS.test(found) ? found : null;
}

/**
 * Sets the `width` and `height` of a picture to what the email stated: the size in its inline style where that gives
 * one (a browser lets the style win over the attribute), else the attribute, and only as whole pixels. Nothing else
 * of the style is read, and the style itself is never kept.
 */
function keepPictureSize(attribs: Record<string, string>, next: Record<string, string>): void {
  for (const property of ["width", "height"] as const) {
    const stated = attribs[property]?.trim();
    const size = (attribs.style === undefined ? null : styleSize(attribs.style, property)) ?? (stated !== undefined && PLAIN_PIXELS.test(stated) ? stated : null);
    if (size === null) delete next[property];
    else next[property] = size;
  }
}

/** The allowlist itself, which the last pass applies on its own and the first one starts from. */
const ALLOWED: sanitizeHtml.IOptions = {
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
    img: ["src", "alt", "width", "height"],
    td: ["colspan", "rowspan"],
    th: ["colspan", "rowspan"],
  },
  allowedSchemes: [...LINK_SCHEMES],
  allowedSchemesAppliedToAttributes: ["href"],
  allowProtocolRelative: false,
  // A tag's text goes with it: a message's title would otherwise be the first line of the page.
  nonTextTags: ["style", "script", "textarea", "option", "title", "head", "noscript"],
};

/**
 * Whatever was written out of the parsed tree, checked by the allowlist alone: no change of an address, a heading
 * or a picture, which the first pass has made already. Applied to cleaned text it changes nothing, so cleaning is
 * done when this has run.
 */
export const sanitizeCleaned = (html: string): string =>
  sanitizeHtml(html, {
    ...ALLOWED,
    // A picture stays only with the address of one of this site's own pictures, so this pass holds on its own.
    transformTags: {
      img: (tagName, attribs) => {
        const next: Record<string, string> = { ...attribs };
        keepPictureSize(attribs, next);
        return { tagName, attribs: next };
      },
    },
    exclusiveFilter: (frame) => frame.tag === "img" && !(frame.attribs.src ?? "").startsWith("/programs/"),
  });

export function cleanNewsletterHtml(dirty: string, { imageHref, imageAlt }: CleanOptions): { html: string; empty: boolean } {
  const first = sanitizeHtml(dirty, {
    ...ALLOWED,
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
        // No description from the email means the catalog's; one the email gave, even an empty one, is kept.
        if (attribs.alt === undefined) next.alt = imageAlt;
        keepPictureSize(attribs, next);
        return { tagName, attribs: next };
      },
    },
    exclusiveFilter: (frame) => frame.tag === "img" && frame.attribs.src === undefined,
  });
  const { html, empty } = dropEmptyWrappers(first);
  return { html: sanitizeCleaned(html), empty };
}
