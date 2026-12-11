// The share page, GET /t/<slug>: a small HTML document with the published snapshot
// embedded as JSON, the player's stylesheet and its script (both same-origin files, so
// the page needs no inline script or style at all).
//
// Only the snapshot is ever read here, never the draft. An unknown slug, a draft tour, an
// unpublished tour, a tour of a workspace with a disabled account, a tour whose viewing
// setting is not 'public' (src/access.ts) and a broken snapshot row all run the same single query and answer the same 404 page, so the answer says
// nothing about which it was. Only then is a restricted tour looked for (src/restricted.ts),
// which answers its own pages, or this same 404 page for one that cannot be served. The page is cached for a minute (PAGE_CACHE), so a page
// fetched just before its account was disabled can still be shown from a cache that long; a
// page that carries the trial stamp (src/credit.ts) is no-cache instead (STAMPED_PAGE_CACHE), so
// the stamp is gone on the very next view after its workspace subscribes.
//
// Under the tour stands the credit line, "Made with Mythicshot", unless the workspace or the site
// switched it off, and the data block asks the player for the trial stamp; the same one lookup
// reads both from the tour's own workspace (creditSql), so neither costs a call. It reads the
// workspace's brand too (brandSql, src/workspace-brand.ts): its logo in the data block for the
// header, and its one colour in the place of the tour's accent in the page's copy of the tour;
// and its own stamp (src/stamp.ts, Plan 16), in the data block for the player, never beside the
// trial stamp. A page with the own stamp is cached as any other (PAGE_CACHE).
//
// Untrusted text reaches this page in two places, and neither can become markup: the
// title is HTML-escaped into <title> and the no-script heading, and the snapshot is JSON
// with every <, >, & and U+2028/U+2029 written as a \u escape, so no stored string can
// close the data block, open a comment or end the script.
//
// The page embeds a copy of the snapshot rebuilt field by field at every depth
// (`pageTour`), not the row itself: it holds no internal identifier except step ids, an
// unknown key anywhere is dropped, and a field added to the snapshot later reaches the
// public page only when it is added here on purpose. A part of the wrong type makes the
// whole snapshot malformed, which answers the same 404 as an unknown slug.
import type { Hono } from "hono";
import { beforeAccountsToo, noDisabledAccount } from "./accounts.ts";
import { NO_CREDIT, beforeCreditLineToo, creditFor, creditOf, creditSql, type Credit } from "./credit.ts";
import { linksUpSql } from "./removal-rules.ts";
import { trialEndToo, type GrantAt } from "./billing-rules.ts";
import { brandLabel, brandLevels, brandLogoPath, brandFor, brandOf, brandSql, type Brand } from "./workspace-brand.ts";
import type { BrandLevel } from "./brand-db.ts";
import type { Autoplay, Box, Card, EndCard, Link, Note, Point, Theme, Zoom } from "./manifest.ts";
import { STAMP_MARK, pageStamp, type StampCorner } from "./stamp.ts";
import { PLAYER_CSS, PLAYER_CSS_ETAG, PLAYER_CSS_PATH, PLAYER_JS, PLAYER_JS_ETAG, PLAYER_JS_PATH } from "./player/assets.ts";
import { originOf } from "./hosts.ts";
import type { Config, Deps } from "./ports.ts";

export type PageStep = {
  id: string;
  image: string;
  width: number;
  height: number;
  click: { x: number; y: number; size: number } | null;
  caption: string | null;
  spotlight: Box | null;
  notes: Note[];
  card: Card | null;
  advance: "hotspot" | "anywhere";
  zoom: boolean | null;
};
export type PageChapter = { title: string; description: string | null; steps: PageStep[] };
export type PageCover = { title: string; body: string; button: string; logo: string | null };
/** What the player receives: the snapshot's settings and chapters, with no chapter, tour or workspace id. */
export type PageTour = {
  title: string;
  spotlight_dim: number | null;
  theme: Theme;
  zoom: Zoom;
  cover: PageCover | null;
  cta: Link | null;
  end: EndCard | null;
  autoplay: Autoplay;
  chapters: PageChapter[];
};
/**
 * The page's data block, `#tour`. `base` is the configured public image base at serve time.
 * `stamp` (only when true): the player draws the trial stamp over the picture (src/stamp.ts),
 * written by the server alone from the tour's own workspace (src/credit.ts), never by the export.
 * `brand` (only with a logo to show): the workspace's logo in the header (PageBrand).
 * `own` (only while the workspace's own stamp shows, and never beside `stamp`): the player draws
 * the own stamp over the picture (PageOwnStamp).
 */
export type PageData = { base: string; tour: PageTour; stamp?: true; brand?: PageBrand; own?: PageOwnStamp };
/**
 * The workspace's logo at the start of the tour's header (src/workspace-brand.ts), written by the
 * server alone: its address on this origin, its own size in pixels, its accessible name (the
 * link's host name, or "Logo": never the workspace's name) and, when set, the address it leads to. Absent: no logo, as before.
 */
export type PageBrand = { logo: string; width: number; height: number; label: string; link?: string };
/**
 * The workspace's own stamp (src/workspace-brand.ts, src/stamp.ts), written by the server alone:
 * the logo as PageBrand has it (a tour with a logo of its own keeps that in its header, and the
 * stamp still carries the workspace's), the corner the workspace chose and, only for a rectangle,
 * its shape (absent: a pill, the data block of before byte for byte).
 */
export type PageOwnStamp = PageBrand & { corner: StampCorner; shape?: "rectangle" };

/** A snapshot part of the wrong type. Carries no content, so it is safe to log. */
export class MalformedSnapshot extends Error {
  constructor() {
    super("malformed snapshot");
  }
}
const bad = (): never => {
  throw new MalformedSnapshot();
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const objOf = (v: unknown): Obj => (isObj(v) ? v : bad());
const own = (o: Obj, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);
const str = (v: unknown): string => (typeof v === "string" ? v : bad());
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : bad());
const flag = (v: unknown): boolean => (typeof v === "boolean" ? v : bad());
const orNull = <T>(v: unknown, f: (x: unknown) => T): T | null => (v === null ? null : f(v));
const listOf = <T>(v: unknown, f: (x: unknown) => T): T[] => (Array.isArray(v) ? v.map((x) => f(x)) : bad());
function oneOf<T extends string>(v: unknown, allowed: readonly T[]): T {
  return typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : bad();
}

const point = (v: unknown): Point => {
  const o = objOf(v);
  return { x: num(own(o, "x")), y: num(own(o, "y")) };
};
const box = (v: unknown): Box => {
  const o = objOf(v);
  return { x: num(own(o, "x")), y: num(own(o, "y")), w: num(own(o, "w")), h: num(own(o, "h")) };
};
const link = (v: unknown): Link => {
  const o = objOf(v);
  return { label: str(own(o, "label")), url: str(own(o, "url")) };
};
function note(v: unknown): Note {
  const o = objOf(v);
  const base = { x: num(own(o, "x")), y: num(own(o, "y")), text: str(own(o, "text")), size: num(own(o, "size")), color: str(own(o, "color")) };
  const kind = oneOf(own(o, "kind"), ["text", "bubble"] as const);
  if (kind === "text") return { kind, ...base };
  return { kind, x: base.x, y: base.y, w: num(own(o, "w")), h: num(own(o, "h")), tail: point(own(o, "tail")), text: base.text, size: base.size, color: base.color, fill: str(own(o, "fill")) };
}
function card(v: unknown): Card {
  const o = objOf(v);
  return {
    title: str(own(o, "title")),
    body: str(own(o, "body")),
    next_label: str(own(o, "next_label")),
    anchor: oneOf(own(o, "anchor"), ["hotspot", "point", "none"] as const),
    point: orNull(own(o, "point"), point),
    placement: oneOf(own(o, "placement"), ["auto", "top", "bottom", "left", "right"] as const),
  };
}
function step(v: unknown): PageStep {
  const o = objOf(v);
  return {
    id: str(own(o, "id")),
    image: str(own(o, "image")),
    width: num(own(o, "width")),
    height: num(own(o, "height")),
    click: orNull(own(o, "click"), (c) => {
      const p = objOf(c);
      return { x: num(own(p, "x")), y: num(own(p, "y")), size: num(own(p, "size")) };
    }),
    caption: orNull(own(o, "caption"), str),
    spotlight: orNull(own(o, "spotlight"), box),
    notes: listOf(own(o, "notes"), note),
    card: orNull(own(o, "card"), card),
    advance: oneOf(own(o, "advance"), ["hotspot", "anywhere"] as const),
    zoom: orNull(own(o, "zoom"), flag),
  };
}
function chapter(v: unknown): PageChapter {
  const o = objOf(v);
  return { title: str(own(o, "title")), description: orNull(own(o, "description"), str), steps: listOf(own(o, "steps"), step) };
}
function theme(v: unknown): Theme {
  const o = objOf(v);
  return {
    card_style: oneOf(own(o, "card_style"), ["dark", "light", "compact", "auto"] as const),
    accent: str(own(o, "accent")),
    hotspot: oneOf(own(o, "hotspot"), ["pulse", "dot", "none"] as const),
    progress_bar: flag(own(o, "progress_bar")),
    backdrop: str(own(o, "backdrop")),
    spotlight_soft: flag(own(o, "spotlight_soft")),
  };
}

/**
 * The public copy of a snapshot, rebuilt field by field with the expected types: chapters
 * in order, chapter ids left out, step ids kept for later analytics. Throws
 * MalformedSnapshot when any part is missing or of the wrong type.
 */
export function pageTour(snapshot: unknown): PageTour {
  const s = objOf(snapshot);
  const z = objOf(own(s, "zoom"));
  const a = objOf(own(s, "autoplay"));
  return {
    title: str(own(s, "title")),
    spotlight_dim: orNull(own(s, "spotlight_dim"), num),
    theme: theme(own(s, "theme")),
    zoom: { enabled: flag(own(z, "enabled")), percent: num(own(z, "percent")) },
    cover: orNull(own(s, "cover"), (c) => {
      const o = objOf(c);
      return { title: str(own(o, "title")), body: str(own(o, "body")), button: str(own(o, "button")), logo: orNull(own(o, "logo"), str) };
    }),
    cta: orNull(own(s, "cta"), link),
    end: orNull(own(s, "end"), (e) => {
      const o = objOf(e);
      return { text: str(own(o, "text")), primary: orNull(own(o, "primary"), link), secondary: orNull(own(o, "secondary"), link), replay: flag(own(o, "replay")) };
    }),
    autoplay: { enabled: flag(own(a, "enabled")), seconds: num(own(a, "seconds")) },
    chapters: listOf(own(s, "chapters"), chapter),
  };
}

/** A slug as newSlug makes it. Anything else is looked up as "" so it costs the same query and finds nothing. */
const SLUG = /^[a-z2-7]{10}$/;

/**
 * The one lookup of the page. A tour of a workspace with a disabled account is not found,
 * in this same statement, so it costs no call more and answers exactly as an unknown slug.
 */
const PAGE_FROM = "FROM snapshot s JOIN tour t ON t.id = s.tour_id WHERE t.slug = ? AND t.status = 'published'";
const PAGE_SQL_BEFORE_ACCOUNTS = `SELECT s.data ${PAGE_FROM}`;
// A tour whose setting is not 'public' (src/access.ts) is not found here either, from the
// moment its setting changes: its page is served only by the route that checks the viewer
// (src/restricted.ts), which this route asks only after this lookup found nothing. The same
// statement reads what the page shows of the credit (creditSql, src/credit.ts) from the tour's
// own workspace: no call more.
// The workspace's brand (brandSql, src/workspace-brand.ts) comes after the credit, so a database
// before 0031 names the credit's column first and is answered in two calls, as before.
// Both read at the request's clock (`at`), so a plan the admin gave (migration 0050) counts on the
// page while it lasts and stops counting the moment it ends, with no write; a database before 0050
// (withEnd not true) reads no grant column.
const pageSql = (config: Parameters<typeof creditSql>[0], at: GrantAt, column: boolean, brand: boolean | BrandLevel = column) =>
  `SELECT s.data, ${creditSql(config, "t.workspace_id", column, at)} AS credit, ${brandSql(config, "t.workspace_id", brand, at)} AS brand ${PAGE_FROM} AND t.access = 'public' AND ${noDisabledAccount("t.workspace_id")}`;

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Text for an HTML text node or a quoted attribute value. */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

/** JSON that is safe inside a <script> element: no <, >, & or line separators survive as themselves. */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

/** The image base with any trailing slash removed; the player builds `base + "/" + key`. */
export function normaliseBase(base: string): string {
  return base.replace(/\/+$/, "");
}

/**
 * The CSP source images may come from: 'self' when the app serves them on /p/<name>, the
 * origin of an https image base, and 'none' for any other value, so a mistyped setting
 * blocks images instead of opening the page to an unintended host.
 */
export function imageSource(base: string): string {
  if (base === "") return "'self'";
  try {
    const u = new URL(base);
    if (u.protocol === "https:" && u.username === "" && u.password === "" && u.origin !== "null") return u.origin;
  } catch {
    // Not a URL: fall through.
  }
  return "'none'";
}

/**
 * The page's policy. `stamp`: the page carries the trial stamp, whose wordmark is a picture of
 * this origin (src/stamp.ts); with an image base of another origin, that page's img-src takes
 * 'self' beside it, and nothing else changes. Without the stamp, or with no image base (img-src is
 * 'self' already), the policy is the one of before. An image base that cannot be used (img-src
 * 'none', see imageSource) stays 'none' with the stamp too: the page then loads no picture at
 * all, the wordmark included, and the stamp shows the mark alone (an inline SVG, not a picture).
 */
export function contentSecurityPolicy(base: string, stamp = false, ancestors: string | null = null): string {
  // `stamp` stands for any picture of this origin the page shows beside the tour's own: the
  // stamp's wordmark, and the workspace's logo (src/workspace-brand.ts).
  const source = imageSource(base);
  const img = !stamp || source === "'self'" || source === "'none'" ? source : `${source} 'self'`;
  // `ancestors` (tourFrameAncestors): who may frame the page, written last; null writes none.
  const framing = ancestors === null ? "" : `; frame-ancestors ${ancestors}`;
  return `default-src 'none'; img-src ${img}; style-src 'self'; font-src 'self'; script-src 'self'; base-uri 'none'; form-action 'none'${framing}`;
}

/**
 * Who may frame a public tour's page and its not-found page, as the frame-ancestors source, or
 * null for no frame-ancestors at all.
 *
 * With embedding on (EMBEDDING=on, src/embed.ts) null: tours are meant to be embedded, so the
 * page sends no frame-ancestors and no X-Frame-Options, as Plan 11 built it. With embedding off,
 * the default, only the site's own dashboard: the app address's origin with two addresses (the
 * Tours page frames the tours address from there, toursCsp in src/dash/tours.ts), and 'self' with
 * one, where the dashboard and the tours share the address. Every other site's frame is refused by
 * the browser before the page runs, so the page needs no script check.
 *
 * No X-Frame-Options beside it: SAMEORIGIN would refuse the dashboard's frame with two addresses
 * (the app and the tours are different origins), and a browser that knows frame-ancestors obeys
 * it over X-Frame-Options anyway.
 */
export function tourFrameAncestors(config: Pick<Config, "embedding" | "hosts">): string | null {
  if (config.embedding === true) return null;
  return config.hosts === null || config.hosts === undefined ? "'self'" : originOf(config.hosts.app);
}

/**
 * Headers both the page and the 404 carry. `ancestors` is tourFrameAncestors's answer: null (a
 * site with embedding on) allows framing on purpose, since tours are then meant to be embedded,
 * so there is no X-Frame-Options and no frame-ancestors.
 */
function baseHeaders(base: string, stamp = false, ancestors: string | null = null): Record<string, string> {
  return {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": contentSecurityPolicy(base, stamp, ancestors),
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  };
}

const HEAD = `<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="referrer" content="no-referrer">`;

/**
 * What a restricted tour's page adds to the document (src/restricted.ts): `head` after the
 * player's stylesheet, `afterMain` after the player's element, each ending in a newline.
 * Without them the page is the public page, byte for byte.
 */
export type PageExtra = { head?: string; afterMain?: string };

/** The words of the credit line under a tour (approved). The link opens the product's site in a new tab. */
export const CREDIT_LINE = { before: "Made with ", brand: "Mythicshot", site: "https://mythicshot.com/" } as const;

/** The credit line, as it stands under the tour (after the restricted page's line, when there is one). */
export const CREDIT_LINE_HTML = `<p class="dp-made">${escapeHtml(CREDIT_LINE.before)}<a href="${CREDIT_LINE.site}" target="_blank" rel="noopener noreferrer">${escapeHtml(CREDIT_LINE.brand)}</a></p>\n`;

/**
 * The tour as its page shows it with the workspace's brand (src/workspace-brand.ts): with one
 * colour, that colour in the place of the tour's own accent in the page's copy (the stored theme
 * is not changed); and the logo for the header, unless the tour has a logo of its own (its
 * cover's), which it keeps alone. Without a brand, the tour as it is and no logo.
 */
export function brandedTour(tour: PageTour, brand: Brand | null): { tour: PageTour; logo: PageBrand | null } {
  if (brand === null) return { tour, logo: null };
  const shown = brand.colour === null ? tour : { ...tour, theme: { ...tour.theme, accent: brand.colour } };
  const own = tour.cover !== null && tour.cover.logo !== null;
  if (brand.logo === null || own) return { tour: shown, logo: null };
  const logo: PageBrand = { logo: brandLogoPath(brand.logo, "tours"), width: brand.logo.width, height: brand.logo.height, label: brandLabel(brand) };
  if (brand.link !== null) logo.link = brand.link;
  return { tour: shown, logo };
}

/**
 * The own stamp a tour's page draws (src/stamp.ts, pageStamp): null where the trial stamp applies
 * (`credit.stamp`, which wins) and where the workspace has none to show (brand.stamp null), else
 * the workspace's logo, its name and link, its corner and, for a rectangle, its shape.
 */
export function pageOwnStamp(credit: Credit, brand: Brand | null): PageOwnStamp | null {
  const which = pageStamp(credit.stamp, brand?.stamp ?? null);
  if (which === null || which === "trial" || brand === null || brand.logo === null) return null;
  const own: PageOwnStamp = { logo: brandLogoPath(brand.logo, "tours"), width: brand.logo.width, height: brand.logo.height, label: brandLabel(brand), corner: which.own };
  if (brand.link !== null) own.link = brand.link;
  if (brand.shape === "rectangle") own.shape = "rectangle";
  return own;
}

/**
 * The page for a published snapshot. Byte-for-byte the same on both targets. `credit`: the
 * credit line under the tour, and the trial stamp, which only the data block asks the player
 * for; without it (NO_CREDIT) the page is the one of before, byte for byte. `brand`: the
 * workspace's brand (brandedTour); without it (null) the page is the one of before, byte for byte.
 */
export function pageHtml(tour: PageTour, base: string, extra: PageExtra = {}, credit: Credit = NO_CREDIT, brand: Brand | null = null): string {
  const title = escapeHtml(tour.title);
  const branded = brandedTour(tour, brand);
  const data: PageData = credit.stamp ? { base: normaliseBase(base), tour: branded.tour, stamp: true } : { base: normaliseBase(base), tour: branded.tour };
  if (branded.logo !== null) data.brand = branded.logo;
  const own = pageOwnStamp(credit, brand);
  if (own !== null) data.own = own;
  return `<!doctype html>
<html lang="en">
<head>
${HEAD}
<title>${title}</title>
<link rel="stylesheet" href="${PLAYER_CSS_PATH}">
${extra.head ?? ""}<script src="${PLAYER_JS_PATH}" defer></script>
</head>
<body>
<main id="player">
<div class="fallback">
<h1>${title}</h1>
<noscript><p>This tour needs JavaScript to play. Turn it on in your browser to click through it.</p></noscript>
</div>
</main>
${extra.afterMain ?? ""}${credit.line ? CREDIT_LINE_HTML : ""}<script type="application/json" id="tour">${scriptJson(data)}</script>
</body>
</html>
`;
}

/** The brand's small mark above the not-found page's sentence: shapes with presentation attributes only, hidden from screen readers. */
const GONE_MARK = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" class="gone-mark" width="28" height="28" aria-hidden="true" focusable="false">${STAMP_MARK.map((s) => `<${s.tag} ${Object.entries(s.attrs).map(([k, v]) => `${k}="${v}"`).join(" ")}/>`).join("")}</svg>`;

/**
 * One body for every slug that has no published tour. Laid out as a small neutral panel (the
 * mark above the sentence, centred) by CSS alone, so it reads well in a whole window and inside a
 * 320 x 240 frame of another site alike, and the answer never depends on a request header
 * (player.css, ".fallback.gone"; the line under the sentence is left out where room is short).
 */
export const NOT_FOUND_HTML = `<!doctype html>
<html lang="en">
<head>
${HEAD}
<title>Tour not available</title>
<link rel="stylesheet" href="${PLAYER_CSS_PATH}">
</head>
<body>
<main id="player">
<div class="fallback gone">
${GONE_MARK}
<h1>This tour is not available</h1>
<p>The link may be mistyped, or the tour may have been taken down.</p>
</div>
</main>
</body>
</html>
`;

/**
 * What a tour page's ETag hashes on a site with embedding off: the page, a NUL (which no page
 * holds), then `frame-ancestors ` and the source tourFrameAncestors gave. scripts/rehearse-compare.ts
 * (framedPageEtag) follows the same rule.
 */
export function framedEtagText(html: string, ancestors: string): string {
  return `${html}\u0000frame-ancestors ${ancestors}`;
}

async function etagOf(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  let hex = "";
  for (const b of digest.subarray(0, 16)) hex += b.toString(16).padStart(2, "0");
  return `"${hex}"`;
}

/** True when an If-None-Match header names `etag` (weak or strong) or is "*". */
export function matchesEtag(header: string | null, etag: string): boolean {
  if (header === null) return false;
  return header.split(",").some((part) => {
    const t = part.trim();
    return t === "*" || t === etag || t === "W/" + etag;
  });
}

/**
 * A minute of caching, then a cheap 304 by ETag: a re-publish shows up within a minute,
 * and publish keeps the previous snapshot's images for a grace period longer than that,
 * so a cached page never points at deleted images.
 */
export const PAGE_CACHE = "public, max-age=60";
/**
 * The page of a tour that draws the trial stamp: a cache may keep it, but must ask again
 * before every use (a cheap 304 by ETag while nothing changed). The stamp is gone on the very
 * next view after its workspace subscribes, since that view's page differs and so does its ETag.
 * Every other tour page keeps PAGE_CACHE, a trial's tour whose live pictures carry the stamp
 * already (src/stamped.ts: its page draws none) among them. A page goes from no stamp to the stamp
 * only for a workspace whose hand-set allowance an admin takes back, or with a publish that puts
 * pictures without the stamp live (a new page), and shows it within the minute either way.
 */
export const STAMPED_PAGE_CACHE = "no-cache";

/**
 * The page's response, with its ETag; a matching If-None-Match answers 304. `ancestors`:
 * tourFrameAncestors's answer for the site (null: no frame-ancestors).
 */
export async function renderPage(tour: PageTour, base: string, ifNoneMatch: string | null = null, credit: Credit = NO_CREDIT, brand: Brand | null = null, ancestors: string | null = null): Promise<Response> {
  const html = pageHtml(tour, base, {}, credit, brand);
  // With embedding on (no `ancestors`), the page's own hash as always. Off, the framing source is
  // hashed with it (framedEtagText), so the tag differs between the modes and between one address
  // and two: a cache that keeps its stored headers on a 304 never keeps another mode's policy.
  const etag = await etagOf(ancestors === null ? html : framedEtagText(html, ancestors));
  // A page with the workspace's own stamp is cached as any other: only the trial stamp must be gone at the next view.
  const self = credit.stamp || brandedTour(tour, brand).logo !== null || pageOwnStamp(credit, brand) !== null;
  const headers = { ...baseHeaders(base, self, ancestors), "cache-control": credit.stamp ? STAMPED_PAGE_CACHE : PAGE_CACHE, etag };
  if (matchesEtag(ifNoneMatch, etag)) return new Response(null, { status: 304, headers });
  return new Response(html, { status: 200, headers });
}

/** The tour's not-found page. `ancestors`: as renderPage's. */
export function notFoundPage(base: string, ancestors: string | null = null): Response {
  return new Response(NOT_FOUND_HTML, { status: 404, headers: { ...baseHeaders(base, false, ancestors), "cache-control": "no-store" } });
}

/** A hashed address names one build of the file, so it never changes. */
export const PLAYER_FILE_IMMUTABLE = "public, max-age=31536000, immutable";
/** The plain address, or another build's hash, gets the current file briefly. */
export const PLAYER_FILE_CACHE = "public, max-age=300";

/** `/player.js`, `/player.css`, or either with a 16-hex-digit hash before the extension. */
const PLAYER_FILE = /^\/player(\.[0-9a-f]{16})?\.(js|css)$/;

function playerFile(path: string, ifNoneMatch: string | undefined): Response | null {
  const m = PLAYER_FILE.exec(path);
  if (m === null) return null;
  const js = m[2] === "js";
  const [body, type, etag, current] = js
    ? [PLAYER_JS, "text/javascript; charset=utf-8", PLAYER_JS_ETAG, PLAYER_JS_PATH]
    : [PLAYER_CSS, "text/css; charset=utf-8", PLAYER_CSS_ETAG, PLAYER_CSS_PATH];
  // Only the current build's own address may be cached for good; an old page asking for
  // another build's file gets today's with the short cache, so no cache keeps a mismatch.
  const cache = path === current ? PLAYER_FILE_IMMUTABLE : PLAYER_FILE_CACHE;
  const headers = { "content-type": type, "cache-control": cache, etag, "x-content-type-options": "nosniff" };
  if (matchesEtag(ifNoneMatch ?? null, etag)) return new Response(null, { status: 304, headers });
  return new Response(body, { status: 200, headers });
}

/**
 * Whether a parsed snapshot says its pictures carry the Mythicshot stamp: its own `stamped` field,
 * exactly true (src/publish.ts writes it only so). Anything else, a snapshot from before migration
 * 0038 included, is false: the page draws the stamp as it always did. pageTour never copies it to
 * the page.
 */
export function snapshotStamped(snapshot: unknown): boolean {
  return isObj(snapshot) && own(snapshot, "stamped") === true;
}

/** The page's copy of the snapshot text, and its stamp flag (snapshotStamped), from one parse. */
export function parseTour(data: string): { tour: PageTour; stamped: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new MalformedSnapshot();
  }
  return { tour: pageTour(parsed), stamped: snapshotStamped(parsed) };
}

/**
 * What the page asks when its one public lookup finds nothing: the answer for a restricted
 * tour (src/restricted.ts, `restrictedAnswer`), or null for the not-found page.
 */
export type RestrictedAnswer = (req: Request, deps: Deps, slug: string) => Promise<Response | null>;

export function pageRoutes(app: Hono, deps: Deps, restricted?: RestrictedAnswer): void {
  // The player's script and stylesheet: generated into src/player/assets.ts, so both
  // targets serve the same bytes with the same headers and no static-file setup.
  app.get("/:file{player(?:\\.[0-9a-f]{16})?\\.(?:js|css)}", (c) => playerFile(c.req.path, c.req.header("if-none-match")) ?? c.notFound());

  app.get("/t/:slug", async (c) => {
    const base = deps.config.publicImageBase;
    // Who may frame this page and its not-found page: anyone with embedding on, else the dashboard alone.
    const ancestors = tourFrameAncestors(deps.config);
    const raw = c.req.param("slug");
    const slug = SLUG.test(raw) ? raw : "";
    type Row = { data: string; credit: unknown; brand: unknown };
    const row = await beforeAccountsToo<{ data: string; credit?: unknown; brand?: unknown } | null>(
      // With billing on, a workspace whose links are down (src/removal-rules.ts) is not found
      // either, in this same statement; without billing it reads no billing column. A database
      // the accounts migration has not reached has no credit column either: the line, no stamp.
      // A database migration 0031 has not reached: the same lookup without the switch (beforeCreditLineToo);
      // one 0032 has not reached: the same lookup without the brand; one 0033 has not reached:
      // without the own stamp (brandLevels).
      // A database migration 0044 has not reached has no trial end of its own: the same again without it (trialEndToo).
      () =>
        trialEndToo((withEnd) =>
          beforeCreditLineToo(
            () => brandLevels((level) => deps.db.first<Row>(pageSql(deps.config, { now: deps.now(), withEnd }, true, level) + linksUpSql(deps.config, "t.workspace_id", deps.now(), withEnd), [slug])),
            () => deps.db.first<Row>(pageSql(deps.config, { now: deps.now(), withEnd }, false) + linksUpSql(deps.config, "t.workspace_id", deps.now(), withEnd), [slug]),
          ),
        ),
      () => deps.db.first<{ data: string }>(PAGE_SQL_BEFORE_ACCOUNTS, [slug]),
    );
    // Not a public tour: perhaps a restricted one, which only src/restricted.ts may serve.
    if (row === null) return (restricted === undefined ? null : await restricted(c.req.raw, deps, slug)) ?? notFoundPage(base, ancestors);
    let tour: PageTour;
    let stamped: boolean;
    try {
      ({ tour, stamped } = parseTour(row.data));
    } catch (err) {
      if (!(err instanceof MalformedSnapshot)) throw err;
      // Fixed text only: neither the slug nor anything from the row.
      console.error("page: a published snapshot is malformed; answering 404");
      return notFoundPage(base, ancestors);
    }
    // A tour whose live pictures already carry the stamp (src/stamped.ts) gets no stamp drawn over them: neither the trial stamp nor its own.
    return renderPage(tour, base, c.req.header("if-none-match") ?? null, creditFor(creditOf(deps.config, row.credit), stamped), brandFor(brandOf(row.brand), stamped), ancestors);
  });
}
