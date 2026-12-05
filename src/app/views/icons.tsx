import type { Child } from "hono/jsx";

/**
 * The icon set. Two vocabularies are allowed and they never mix: Heroicons
 * outline for UI chrome (what you see here), and a bespoke set for domain
 * meaning — sample, trap, label, determination — which does not exist yet
 * (beeline-2c3.14). See /design/icons.
 *
 * Icons sit beside copy, never inside it, and never carry meaning on their
 * own: every one is aria-hidden, and its control supplies the accessible
 * name.
 */

/**
 * `small` is the size an icon takes beside a line of label text — a column
 * heading, a sort direction. Heroicons' outline set is drawn for 24px at a
 * 1.5 stroke; shrunk to 16px that stroke thins to a hairline, so the small
 * size carries a heavier one to stay legible.
 */
function Icon({ children, small = false }: { children: Child; small?: boolean }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width={small ? "2.25" : "1.5"}
      width={small ? "16" : "24"}
      height={small ? "16" : "24"}
      class={small ? "icon icon-small" : "icon"}
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

/** Heroicons' pencil-square: change a value in place. */
export function PencilIcon() {
  return (
    <Icon small>
      <path
        stroke-linecap="round"
        stroke-linejoin="round"
        d="m16.862 4.487 1.687-1.688a1.875 1.875 0 1 1 2.652 2.652L10.582 16.07a4.5 4.5 0 0 1-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 0 1 1.13-1.897l8.932-8.931Zm0 0L19.5 7.125M18 14v4.75A2.25 2.25 0 0 1 15.75 21H5.25A2.25 2.25 0 0 1 3 18.75V8.25A2.25 2.25 0 0 1 5.25 6H10"
      />
    </Icon>
  );
}

/**
 * Heroicons' exclamation-triangle: something is wrong and wants looking at.
 * Beside the words that say what, never in place of them.
 */
export function AlertIcon() {
  return (
    <Icon small>
      <path
        stroke-linecap="round"
        stroke-linejoin="round"
        d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126ZM12 15.75h.007v.008H12v-.008Z"
      />
    </Icon>
  );
}

export function MenuIcon() {
  return (
    <Icon>
      <path stroke-linecap="round" d="M3.75 6.75h16.5M3.75 12h16.5M3.75 17.25h16.5" />
    </Icon>
  );
}

export function FeedbackIcon() {
  return (
    <Icon>
      <path
        stroke-linecap="round"
        stroke-linejoin="round"
        d="M8.625 12a.375.375 0 1 1-.75 0 .375.375 0 0 1 .75 0Zm0 0H8.25m4.125 0a.375.375 0 1 1-.75 0 .375.375 0 0 1 .75 0Zm0 0H12m4.125 0a.375.375 0 1 1-.75 0 .375.375 0 0 1 .75 0Zm0 0h-.375M21 12c0 4.556-4.03 8.25-9 8.25a9.764 9.764 0 0 1-2.555-.337A5.972 5.972 0 0 1 5.41 20.97a5.969 5.969 0 0 1-.474-.065 4.48 4.48 0 0 0 .978-2.025c.09-.457-.133-.901-.467-1.226C3.93 16.178 3 14.189 3 12c0-4.556 4.03-8.25 9-8.25s9 3.694 9 8.25Z"
      />
    </Icon>
  );
}

export function PersonIcon() {
  return (
    <Icon>
      <path
        stroke-linecap="round"
        stroke-linejoin="round"
        d="M17.982 18.725A7.488 7.488 0 0 0 12 15.75a7.488 7.488 0 0 0-5.982 2.975m11.963 0a9 9 0 1 0-11.963 0m11.963 0A8.966 8.966 0 0 1 12 21a8.966 8.966 0 0 1-5.982-2.275M15 9.75a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z"
      />
    </Icon>
  );
}

export function SearchIcon() {
  return (
    <Icon>
      <path
        stroke-linecap="round"
        stroke-linejoin="round"
        d="m21 21-5.197-5.197m0 0A7.5 7.5 0 1 0 5.196 5.196a7.5 7.5 0 0 0 10.607 10.607Z"
      />
    </Icon>
  );
}

/** "There is a menu here": the one affordance every column heading's menu wears. */
export function ChevronDownIcon() {
  return (
    <Icon small>
      <path stroke-linecap="round" stroke-linejoin="round" d="m19.5 8.25-7.5 7.5-7.5-7.5" />
    </Icon>
  );
}

/**
 * An order's arrow for a direction. The arrow points to where the later or larger values are: newest first, highest
 * first and Z to A show the up arrow; oldest first, lowest first and A to Z show the down arrow (Peter, 2026-12-04).
 * That is descending and ascending, in the words of `aria-sort`, which still say so. The only place that says which
 * arrow an order gets: the column heading and the rows of its menu both draw this.
 */
export function OrderArrow({ direction }: { direction: "asc" | "desc" }) {
  return direction === "desc" ? <ArrowUpIcon /> : <ArrowDownIcon />;
}

/** Later or larger values come first: newest first, highest first, Z to A. */
export function ArrowUpIcon() {
  return (
    <Icon small>
      <path stroke-linecap="round" stroke-linejoin="round" d="M4.5 10.5 12 3m0 0 7.5 7.5M12 3v18" />
    </Icon>
  );
}

/** Earlier or smaller values come first: oldest first, lowest first, A to Z. */
export function ArrowDownIcon() {
  return (
    <Icon small>
      <path stroke-linecap="round" stroke-linejoin="round" d="M19.5 13.5 12 21m0 0-7.5-7.5M12 21V3" />
    </Icon>
  );
}

/** Heroicons' arrow-down-tray: an arrow down into a tray, for a download. */
export function ArrowDownTrayIcon() {
  return (
    <Icon small>
      <path
        stroke-linecap="round"
        stroke-linejoin="round"
        d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5M16.5 12 12 16.5m0 0L7.5 12m4.5 4.5V3"
      />
    </Icon>
  );
}

/** Heroicons' arrow-up-tray: an arrow up out of a tray, for an upload. */
export function ArrowUpTrayIcon() {
  return (
    <Icon small>
      <path
        stroke-linecap="round"
        stroke-linejoin="round"
        d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5m-13.5-9L12 3m0 0 4.5 4.5M12 3v13.5"
      />
    </Icon>
  );
}

/** Every icon in the set, for the proofing page. */
export const ICON_SET = [
  { name: "MenuIcon", use: "Opens the menu left of the brand: reference pages and staff tools, and the nav on narrow screens", render: MenuIcon },
  { name: "PersonIcon", use: "Account menu, when the volunteer has no iNaturalist avatar", render: PersonIcon },
  { name: "SearchIcon", use: "The search button on a listing", render: SearchIcon },
  { name: "ChevronDownIcon", use: "A column heading that opens a menu — the same mark on every one", render: ChevronDownIcon },
  { name: "ArrowUpIcon", use: "An order that puts the later or larger values first: newest first, highest first, Z to A", render: ArrowUpIcon },
  { name: "ArrowDownIcon", use: "An order that puts the earlier or smaller values first: oldest first, lowest first, A to Z", render: ArrowDownIcon },
  { name: "ArrowDownTrayIcon", use: "A download: an arrow down into a tray", render: ArrowDownTrayIcon },
  { name: "ArrowUpTrayIcon", use: "An upload: an arrow up out of a tray", render: ArrowUpTrayIcon },
] as const;
