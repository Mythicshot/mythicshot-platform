// The comparisons of the upgrade rehearsal (scripts/rehearse-upgrade.ts), kept apart from
// starting servers so that test/node-rehearse.test.ts can hold them to their word: the
// allow-list below is the only thing that may differ between two answers, and nothing in
// it can hide a changed byte, a missing picture, a changed row, a missing backfill row or
// an unexpected admin.
//
// Pure: no file, no process and no network. Every problem is written as a label and a
// count, never as a value from the data, because the report is printed and the data holds
// an email address, token hashes and private pictures. (Hashing a page for its ETag is no I/O.)
import { createHash } from "node:crypto";

/** One HTTP answer as a client sees it: the status, every header (lowercased) and every byte. */
export type Answer = { status: number; headers: Record<string, string>; body: Uint8Array };

/** One recorded request: a label for the report (never holding data), its route and the answer. */
export type Recorded = { key: string; route: string; answer: Answer };

/**
 * The allow-list, all of it:
 * - the `date` header of every answer, which says when the answer was made;
 * - in the body of `GET /api/v1/me`, the value of `"version"`, which names the build.
 *   Only that one value is swapped before the bytes are compared, and `content-length`
 *   is let follow the swap; every other byte must be the same.
 * - from the old build to the new one only (never on the way back): a JSON answer whose
 *   new body is the old body plus new object keys, every old value unchanged
 *   (onlyAddedFields: byte for byte, keys in their order, and every added key shaped like
 *   a field name), with `content-length` let follow the longer body. Such answers are
 *   counted apart, with the added field paths named once per route and no value.
 * - from the old build to the new one only (never on the way back, never between two
 *   runs of the same build): in a tour page answer (route `GET /t/:slug`, HTML by its
 *   content type), the content-hashed names of the player's own two files, which change
 *   whenever the player's script or stylesheet does (playerNamesOnly). Only the name inside
 *   the page's own two tags, written exactly as src/page.ts writes them, is swapped for a
 *   fixed stand-in on both sides; the bodies must be the same length and every other byte
 *   the same, and the `etag` header (a hash of the body) is let follow only then, and
 *   only when each side's is its own page's by the server's rule (pageEtag). Such
 *   answers are counted apart, and no file name is ever printed.
 * - from the old build to the new one only (never on the way back): in an answer of a
 *   shared item's page, file, download or preview (ITEM_ROUTES: GET and HEAD, so a 304 and a
 *   206 too), the `cache-control` header,
 *   when the old value is exactly one of 0.1.46's two (ITEM_CACHE_BEFORE) and the new one is
 *   exactly `no-cache` (ITEM_CACHE_AFTER), with every other header, the status and every byte
 *   the same (itemCacheOnly). 0.1.47 stopped letting caches keep an item's answers, since an
 *   item's address stays the same when it is restricted. Such answers are counted apart.
 * - from the old build to the new one only (never on the way back): in an HTML answer (a tour
 *   page, a shared item's page, a gate or a not-found page, by its content type), the
 *   `content-security-policy` header, when the new value is exactly the old one with
 *   `font-src 'self'; ` written right after `style-src 'self'; ` and the old one has no
 *   font-src (withFontSrcOf). 0.1.54 serves the brand's fonts from the site itself, so every
 *   page's policy gained that one directive and nothing else. Only the header is swapped; the
 *   status, every other header and every byte must still be the same, or meet the other
 *   allowances as they are. Such answers are counted apart.
 * - from the old build to the new one only (never on the way back): the credit line
 *   (src/credit.ts), when the comparison allows it (withCreditLineOf). On a public tour page
 *   (GET /t/:slug, a 200 HTML answer) exactly CREDIT_LINE_HTML inserted right before the
 *   tour's data block, which the old page had once and the new one has once; on a shared
 *   item's page (GET /i/:name, GET /r/:name, a 200 HTML answer) exactly OLD_FOOT, which the old
 *   page had once, become NEW_FOOT. The swap is made on the old answer, which keeps its own
 *   ETag rule: its `etag` (when it is the old page's own, by pageEtag) becomes the new text's,
 *   and `content-length` follows the text. Every other byte and header must then be the same,
 *   or meet another allowance as it is (the player's new file names on a tour page). The HEAD
 *   and the conditional GET (304) of the same item page are let follow only that page's old
 *   ETag to its new one, recorded from the page's own GET earlier in the same comparison, and
 *   nothing else. Such answers are counted apart.
 * - from the old build to the new one only (never on the way back): the not-found page of a tour
 *   (GET /t/:slug, a 404 HTML answer), laid out since Plan 11 as a small panel that also fits a
 *   frame of another site (withGonePanelOf): exactly OLD_GONE, which the old page had once,
 *   become NEW_GONE (the class, the brand's mark and "is not" for "isn't"). The page has no ETag;
 *   `content-length` follows the text. Every other byte and header must then be the same, or meet
 *   another allowance as it is (the player's new stylesheet name). Such answers are counted apart.
 * - from the old build to the new one only (never on the way back): in a tour page answer (route
 *   `GET /t/:slug`, HTML by its content type: the page, its 304 and its not-found page), the
 *   `content-security-policy` header, when the new value is exactly the old one with
 *   `; frame-ancestors <source>` written at its end, `<source>` being 'self' or one http(s)
 *   origin, and the old one has no frame-ancestors (withFrameAncestorsOf). A site without
 *   EMBEDDING=on lets only its own dashboard frame a tour's page since the switch (src/embed.ts),
 *   and the rehearsal runs the new build without it. Its `etag` follows too: such a build hashes
 *   the source with the page (framedPageEtag), so an old `etag` that is the old page's own
 *   (pageEtag) becomes the framed hash of that same page, and every later check takes a framed
 *   page's own `etag` by that rule (ownEtag). The header and the tag are swapped before the
 *   font-src swap; the status, every other header and every byte must still be the same, or meet
 *   the other allowances as they are. Such answers are counted apart.
 * The API description's ETags would be a further entry, but the rehearsal records no
 * description answer: its text changes with every version by design.
 */
export const IGNORED_HEADERS: readonly string[] = ["date"];
export const VERSION_ROUTE = "GET /api/v1/me";
export const PAGE_ROUTE = "GET /t/:slug";
/**
 * A shared item's page, file, download and preview, as the route table names them, asked with
 * GET (whole, with the recorded ETag, or with a Range) or with HEAD, which the same routes answer.
 */
export const ITEM_ROUTES: readonly string[] = [
  "GET /i/:name",
  "GET /i/:name/download",
  "GET /i/:name/preview",
  "GET /r/:name",
  "GET /r/:name/download",
  "GET /r/:name/preview",
  "HEAD /i/:name",
  "HEAD /i/:name/download",
  "HEAD /i/:name/preview",
  "HEAD /r/:name",
  "HEAD /r/:name/download",
  "HEAD /r/:name/preview",
];
/**
 * The credit line as the new build writes it under a public tour (CREDIT_LINE_HTML in
 * src/page.ts; test/node-rehearse.test.ts holds the two equal), and the tour's data block it
 * stands before.
 */
export const CREDIT_LINE_HTML = '<p class="dp-made">Made with <a href="https://mythicshot.com/" target="_blank" rel="noopener noreferrer">Mythicshot</a></p>\n';
export const TOUR_DATA_TAG = '<script type="application/json" id="tour">';
/** A shared item's page footer before the credit line (0.1.83 and earlier) and with it (src/media-page.ts). */
export const OLD_FOOT = '<footer class="foot">Shared with <a href="https://mythicshot.com/">Mythicshot</a>, a screenshot and recording tool.</footer>';
export const NEW_FOOT = '<footer class="foot">Made with <a href="https://mythicshot.com/" target="_blank" rel="noopener noreferrer">Mythicshot</a>, a screenshot and recording tool.</footer>';
/**
 * The start of a tour's not-found page before Plan 11 (0.1.84 and earlier) and since
 * (NOT_FOUND_HTML in src/page.ts; test/node-rehearse.test.ts holds NEW_GONE to it).
 */
export const OLD_GONE = '<div class="fallback">\n<h1>This tour isn&#39;t available</h1>\n';
export const NEW_GONE = '<div class="fallback gone">\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" class="gone-mark" width="28" height="28" aria-hidden="true" focusable="false"><polygon points="53.2,19.14 53.2,8.54 87.5,28.35 87.5,67.96 78.32,62.66" fill="#6D4AE8"/><polygon points="46.8,19.14 21.68,62.66 12.5,67.96 12.5,28.35 46.8,8.54" fill="#6D4AE8"/><polygon points="24.88,68.2 75.12,68.2 84.3,73.5 50,93.3 15.7,73.5" fill="#6D4AE8"/><polygon points="50,26.4 70.44,61.8 29.56,61.8" fill="#F5B841"/><circle cx="50" cy="50.8" r="8.2" fill="#16121C"/></svg>\n<h1>This tour is not available</h1>\n';
/** The item page routes the footer swap applies to, and those that follow its ETag (HEAD, and the 304 of a conditional GET). */
const ITEM_PAGE_ROUTES: readonly string[] = ["GET /i/:name", "GET /r/:name"];
const ITEM_PAGE_FOLLOWERS: readonly string[] = ["HEAD /i/:name", "HEAD /r/:name", "GET /i/:name", "GET /r/:name"];

/** The directive a tour page's policy gains at its end on a site without EMBEDDING=on, and the source it may name: 'self', or one origin. */
export const FRAME_ANCESTORS = "; frame-ancestors ";
const FRAME_SOURCE = /^(?:'self'|https?:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?)$/;

/** The one directive 0.1.54 added to every page's policy, and where: right after this one. */
export const FONT_SRC_AFTER = "style-src 'self'; ";
export const FONT_SRC = "font-src 'self'; ";

/** What 0.1.46 and earlier sent an item's answers with (a page, then a file or preview), and what 0.1.47 sends. */
export const ITEM_CACHE_BEFORE: readonly string[] = ["public, max-age=60", "public, max-age=3600"];
export const ITEM_CACHE_AFTER = "no-cache";

/**
 * Routes a newer build may answer that an older one did not have. When the older build
 * answered such a route with its plain not-found answer, the newer answer is not compared
 * here; the rehearsal checks it another way (the usage against its own sum of the rows).
 */
export const ADDED_ROUTES: readonly string[] = ["GET /api/v1/usage"];

const NOT_FOUND_BODY = '{"error":"not_found"}';
const VERSION_FIELD = /"version":"(\d+\.\d+\.\d+)"/g;

export type AnswerComparison = {
  /** Answers byte-identical in status, headers (but the ignored ones) and body. */
  identical: number;
  /** Answers that differ only in the version value of GET /api/v1/me. */
  allowed: number;
  /** Tour pages that differ only in the player's file names (playerNamesOnly), when the comparison allows it. */
  playerNames: number;
  /** Shared item answers that differ only in their cache-control, as itemCacheOnly allows, when the comparison allows it. */
  itemCache: number;
  /**
   * HTML answers whose policy only gained font-src 'self' (withFontSrcOf), when the comparison
   * allows it: counted here whether the rest was then identical or met another allowance.
   */
  fontSrc: number;
  /**
   * Tour and item pages (and an item page's HEAD and 304) let through by the credit line's swap
   * (withCreditLineOf), when the comparison allows it: counted here whether the rest was then
   * identical or met another allowance.
   */
  creditLine: number;
  /** Tour not-found pages let through by the panel's swap (withGonePanelOf), when the comparison allows it. */
  gonePanel: number;
  /**
   * Tour page answers whose policy gained frame-ancestors at its end (withFrameAncestorsOf), when
   * the comparison allows it: counted here whether the rest was then identical or met another allowance.
   */
  frameAncestors: number;
  /**
   * Answers whose newer JSON body only adds object keys (see onlyAddedFields), when the
   * comparison allows it: the count, and per route the added field paths, each once.
   */
  addedFields: number;
  addedFieldsByRoute: Record<string, string[]>;
  /** Keys whose route the older build did not have. */
  added: string[];
  /** One line per answer that differs, naming the key and what differs, never a value. */
  problems: string[];
};

const decoder = new TextDecoder("utf-8", { fatal: false });
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

function headerProblems(before: Record<string, string>, after: Record<string, string>): string[] {
  const out: string[] = [];
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const name of [...names].sort()) {
    if (IGNORED_HEADERS.includes(name)) continue;
    if (!(name in after)) out.push(`header ${name} missing`);
    else if (!(name in before)) out.push(`header ${name} added`);
    else if (before[name] !== after[name]) out.push(`header ${name} differs`);
  }
  return out;
}

/**
 * The older answer with its version value replaced by the newer one, or null when the
 * swap does not apply: not the version route, not a 200, or not exactly one version value
 * in each body.
 */
export function withVersionOf(route: string, before: Answer, after: Answer): Answer | null {
  if (route !== VERSION_ROUTE || before.status !== 200 || after.status !== 200) return null;
  const oldText = decoder.decode(before.body);
  const newText = decoder.decode(after.body);
  const oldMatches = [...oldText.matchAll(VERSION_FIELD)];
  const newMatches = [...newText.matchAll(VERSION_FIELD)];
  if (oldMatches.length !== 1 || newMatches.length !== 1) return null;
  const swapped = oldText.replace(VERSION_FIELD, () => `"version":"${newMatches[0][1]}"`);
  const body = new TextEncoder().encode(swapped);
  // The swap must not have changed anything but that value: decoding and encoding again
  // gives back the very bytes everywhere else.
  if (!sameBytes(new TextEncoder().encode(oldText), before.body)) return null;
  const headers = { ...before.headers };
  if (headers["content-length"] === String(before.body.length)) headers["content-length"] = String(body.length);
  return { status: before.status, headers, body };
}

/** What differs between two answers, after the allow-list. Empty when they are the same. */
export function answerProblems(before: Answer, after: Answer): string[] {
  const out: string[] = [];
  if (before.status !== after.status) out.push(`status ${before.status} became ${after.status}`);
  out.push(...headerProblems(before.headers, after.headers));
  if (!sameBytes(before.body, after.body)) out.push(`body differs (${before.body.length} and ${after.body.length} bytes)`);
  return out;
}

/**
 * The page's own two tags naming the player's files, exactly as src/page.ts writes them
 * (pageHtml, and the not-found page's stylesheet tag): the name is `/player.` and 16
 * lowercase hex digits, then `.css` or `.js`. Nothing a customer writes can make such a
 * tag: the title is escaped for HTML (escapeHtml turns `<` and `"` into entities) and the
 * tour's data is JSON with `<` written as a \u escape (scriptJson), so a title or step text
 * holding `/player.0123456789abcdef.js` is never inside one of these tags and is compared
 * byte for byte like the rest of the page. Only the whole tag is matched, never the bare name.
 */
const PLAYER_CSS_TAG = /<link rel="stylesheet" href="\/player\.[0-9a-f]{16}\.css">/g;
const PLAYER_JS_TAG = /<script src="\/player\.[0-9a-f]{16}\.js" defer><\/script>/g;
/** The fixed stand-ins both sides' tags are swapped for: no hash, so neither build's name survives. */
const PLAYER_CSS_STAND_IN = '<link rel="stylesheet" href="/player.(name).css">';
const PLAYER_JS_STAND_IN = '<script src="/player.(name).js" defer></script>';
const HTML_TYPE = /^text\/html\s*(?:;|$)/i;

/** The page's text with its player tags swapped for the stand-ins, or null when it is not exact UTF-8 or names either file more than once. */
function withPlayerStandIns(body: Uint8Array): { text: string; css: number; js: number } | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    return null;
  }
  const css = text.match(PLAYER_CSS_TAG)?.length ?? 0;
  const js = text.match(PLAYER_JS_TAG)?.length ?? 0;
  if (css > 1 || js > 1) return null;
  return { text: text.replace(PLAYER_CSS_TAG, PLAYER_CSS_STAND_IN).replace(PLAYER_JS_TAG, PLAYER_JS_STAND_IN), css, js };
}

/**
 * A tour page's ETag by the server's own rule (etagOf in src/page.ts, the same in 0.1.35):
 * the first 16 bytes of the SHA-256 of the page's UTF-8 bytes, as 32 lowercase hex digits
 * in double quotes.
 */
export function pageEtag(body: Uint8Array): string {
  return `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"`;
}

/**
 * A tour page's ETag on a site with embedding off (framedEtagText in src/page.ts): the same
 * hash over the page's bytes, a NUL, then `frame-ancestors ` and the source.
 */
export function framedPageEtag(body: Uint8Array, source: string): string {
  const tail = new TextEncoder().encode(`\u0000frame-ancestors ${source}`);
  return `"${createHash("sha256").update(body).update(tail).digest("hex").slice(0, 32)}"`;
}

/** The frame-ancestors source a policy ends with, as a site with embedding off writes it, or null. */
function frameSourceOf(csp: string | undefined): string | null {
  if (csp === undefined) return null;
  const at = csp.lastIndexOf(FRAME_ANCESTORS);
  if (at < 0 || csp.indexOf(FRAME_ANCESTORS) !== at) return null;
  const source = csp.slice(at + FRAME_ANCESTORS.length);
  return FRAME_SOURCE.test(source) ? source : null;
}

/** A tour page answer's own ETag by the server's rule: framed by its policy's frame-ancestors source when it has one (framedPageEtag), else pageEtag. */
export function ownEtag(a: Answer): string {
  const source = frameSourceOf(a.headers["content-security-policy"]);
  return source === null ? pageEtag(a.body) : framedPageEtag(a.body, source);
}

/**
 * Whether two answers of a tour page differ only in the names of the player's files:
 * - the route is GET /t/:slug and both answers are HTML by their content type;
 * - the same status, and every header the same but the ignored ones and `etag`, which is
 *   present in both or in neither and, when present, on each side exactly its own page's
 *   by the server's rule (pageEtag), so a stale or fixed ETag for a changed page fails;
 * - the bodies differ, are the same length, and are each exact UTF-8 naming each player
 *   file at most once, in the same tags on both sides;
 * - with each player tag swapped for its fixed stand-in, the two texts are the same.
 * Identical bodies with a differing etag are not this case: that stays a difference.
 */
export function playerNamesOnly(route: string, before: Answer, after: Answer): boolean {
  if (route !== PAGE_ROUTE || before.status !== after.status) return false;
  if (!HTML_TYPE.test(before.headers["content-type"] ?? "") || !HTML_TYPE.test(after.headers["content-type"] ?? "")) return false;
  const strip = (h: Record<string, string>) => Object.fromEntries(Object.entries(h).filter(([k]) => k !== "etag"));
  if (headerProblems(strip(before.headers), strip(after.headers)).length > 0) return false;
  if (("etag" in before.headers) !== ("etag" in after.headers)) return false;
  if ("etag" in before.headers && (before.headers.etag !== ownEtag(before) || after.headers.etag !== ownEtag(after))) return false;
  if (before.body.length !== after.body.length || sameBytes(before.body, after.body)) return false;
  const b = withPlayerStandIns(before.body);
  const a = withPlayerStandIns(after.body);
  if (b === null || a === null || b.css !== a.css || b.js !== a.js) return false;
  return b.text === a.text;
}

const PLAYER_NAME = /^\/player\.[0-9a-f]{16}\.(js|css)$/;

/** The player files a page names in its own two tags (as playerNamesOnly reads them), stylesheet first; none when the body is not exact UTF-8. */
export function playerFilesIn(body: Uint8Array): string[] {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    return [];
  }
  const names = [...(text.match(PLAYER_CSS_TAG) ?? []), ...(text.match(PLAYER_JS_TAG) ?? [])].map((tag) => /"(\/player\.[0-9a-f]{16}\.(?:js|css))"/.exec(tag)![1]);
  return [...new Set(names)];
}

const PLAYER_TYPES = { js: { type: /^text\/javascript\s*(?:;|$)/i, what: "the script's" }, css: { type: /^text\/css\s*(?:;|$)/i, what: "the stylesheet's" } };

/** Problems with the answer for one player file: it must be 200, with the script's or the stylesheet's content type. Never names the file. */
export function playerFileProblems(name: string, a: Answer): string[] {
  const kind = PLAYER_NAME.exec(name)?.[1] === "css" ? "css" : "js";
  const out: string[] = [];
  if (a.status !== 200) out.push(`answered ${a.status}`);
  if (!PLAYER_TYPES[kind].type.test(a.headers["content-type"] ?? "")) out.push(`content type is not ${PLAYER_TYPES[kind].what}`);
  return out;
}

/**
 * Problems when two recordings of the same build must be the same to the byte but the
 * date header (the way back, two new builds against one): every difference compareAnswers
 * found, any key only one side answered (a route set aside as added), and any version
 * difference it would have allowed.
 */
export function identityProblems(c: AnswerComparison): string[] {
  const out = [...c.problems, ...c.added.map((k) => `${k}: answered by one side only`)];
  // An answer let through by the font-src swap alone is counted only in fontSrc; one that also
  // met another allowance is counted in both, and once here.
  const fontOnly = c.fontSrc - Math.min(c.fontSrc, c.playerNames + c.itemCache);
  // The same for the not-found panel's swap, which a new stylesheet name usually comes with.
  const goneOnly = c.gonePanel - Math.min(c.gonePanel, c.playerNames);
  // And for frame-ancestors, which may come with any of a tour page's other allowances.
  const frameOnly = c.frameAncestors - Math.min(c.frameAncestors, c.playerNames + c.fontSrc + c.creditLine + c.gonePanel);
  const allowed = c.allowed + c.playerNames + c.itemCache + c.addedFields + fontOnly + c.creditLine + goneOnly + frameOnly;
  if (c.allowed > 0) out.push(`${c.allowed} answer(s) differ in the version`);
  if (allowed - c.allowed > 0) out.push(`${allowed - c.allowed} answer(s) differ in a way allowed only for a new build`);
  return out;
}

/**
 * An added key counts as a field only when it is shaped like the API's own field names:
 * lowercase words joined by single underscores, at most 40 characters, no digit and no
 * capital. An item id (`med_...`), a token (`dp_...`), a slug or any other key that could
 * hold data is not one: such an added key fails the answer, and is never printed.
 */
const FIELD_NAME = /^[a-z]+(?:_[a-z]+)*$/;
const FIELD_MAX_CHARS = 40;
export const isFieldName = (key: string) => key.length <= FIELD_MAX_CHARS && FIELD_NAME.test(key);
/** The problem written for an answer that adds a key of another shape: fixed text, never the key. */
export const NOT_A_FIELD_NAME = "an added key that is not shaped like a field name";
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
/** A key as a path shows it: its name when it is shaped like a field name, else `*`, so an existing key that is data (an id used as a key) is never printed either. */
const shown = (key: string) => (isFieldName(key) ? key : "*");
const joined = (path: string, key: string) => (path === "" ? shown(key) : `${path}.${shown(key)}`);

export type AddedKeys = {
  /** `after` with every key `before` lacks taken out, every other key kept in its order. */
  stripped: unknown;
  /** The paths of the added keys shaped like field names, each once, sorted. */
  paths: string[];
  /** How many added keys are not shaped like field names. */
  notFieldNames: number;
};

/**
 * The keys `after` adds to `before`, at any depth, and `after` without them. Objects are
 * walked key by key (a key `before` has is kept and walked into; one it lacks is an added
 * key) and arrays element by element (an element past the end of `before`'s array is kept
 * as it is); anything else is kept as it is. Whether the rest is unchanged is not decided
 * here: onlyAddedFields compares `stripped`, written as JSON, with the old body's bytes.
 *
 * A path is the keys from the top joined by dots, with `[]` for "every element of an
 * array", so the same field in every element is one path: `counted.images`,
 * `largest[].kind`. It never holds a value.
 */
export function addedKeys(before: unknown, after: unknown): AddedKeys {
  const found = new Set<string>();
  let notFieldNames = 0;
  const walk = (b: unknown, a: unknown, path: string): unknown => {
    if (Array.isArray(a)) return Array.isArray(b) ? a.map((x, i) => (i < b.length ? walk(b[i], x, `${path}[]`) : x)) : a;
    if (!isObject(a) || !isObject(b)) return a;
    // No prototype, so that a key named __proto__ is kept as a key like any other.
    const out: Record<string, unknown> = Object.create(null);
    for (const k of Object.keys(a)) {
      if (Object.hasOwn(b, k)) out[k] = walk(b[k], a[k], joined(path, k));
      else if (isFieldName(k)) found.add(joined(path, k));
      else notFieldNames++;
    }
    return out;
  };
  const stripped = walk(before, after, "");
  return { stripped, paths: [...found].sort(), notFieldNames };
}

const JSON_TYPE = /^application\/(?:[a-z0-9.+-]+\+)?json\s*(?:;|$)/i;

/**
 * The body as text and its value, when the answer says it is JSON and its bytes are exactly
 * the plain JSON of that value (JSON.stringify of JSON.parse gives the same text): no byte
 * order mark, no space, no number written another way (1.0, 1e2, -0, an integer past what
 * a double holds), no duplicate key, no escape a string does not need. Null otherwise.
 */
function plainJson(a: Answer): { text: string; value: unknown } | null {
  if (!JSON_TYPE.test(a.headers["content-type"] ?? "")) return null;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(a.body);
    const value: unknown = JSON.parse(text);
    return JSON.stringify(value) === text ? { text, value } : null;
  } catch {
    return null;
  }
}

/** Whether the newer answer only adds fields (`paths`), or why not (`problem`: fixed text to report, or null for a plain difference). */
export type OnlyAdded = { ok: true; paths: string[] } | { ok: false; problem: string | null };

/**
 * Whether the newer answer is the older one plus new fields, and nothing else:
 * - the same status, and every header the same but the ignored ones and `content-length`,
 *   which may follow the longer body (present in both or in neither);
 * - both bodies JSON by their content type, each exactly the plain JSON of its value
 *   (plainJson);
 * - the newer value with its added keys taken out, keeping its key order (addedKeys),
 *   written as JSON, is the older body byte for byte: so every old key is there, in its
 *   order, with the same value, and every array has the same length;
 * - at least one key added, and every added key shaped like a field name (isFieldName).
 *   An added key of any other shape fails, with NOT_A_FIELD_NAME as the problem.
 * A non-JSON answer is never let through here.
 */
export function onlyAddedFields(before: Answer, after: Answer): OnlyAdded {
  const no: OnlyAdded = { ok: false, problem: null };
  if (before.status !== after.status) return no;
  const strip = (h: Record<string, string>) => Object.fromEntries(Object.entries(h).filter(([k]) => k !== "content-length"));
  if (headerProblems(strip(before.headers), strip(after.headers)).length > 0) return no;
  if (("content-length" in before.headers) !== ("content-length" in after.headers)) return no;
  const b = plainJson(before);
  const a = plainJson(after);
  if (b === null || a === null) return no;
  const added = addedKeys(b.value, a.value);
  if (JSON.stringify(added.stripped) !== b.text) return no;
  if (added.notFieldNames > 0) return { ok: false, problem: NOT_A_FIELD_NAME };
  return added.paths.length > 0 ? { ok: true, paths: added.paths } : no;
}

/** How many added field paths a comparison names, over all its routes (each route's list counted whole). */
export function addedFieldCount(c: AnswerComparison): number {
  return Object.values(c.addedFieldsByRoute).reduce((n, paths) => n + paths.length, 0);
}

/**
 * Whether two answers of a shared item's route differ only in `cache-control`, from exactly
 * one of ITEM_CACHE_BEFORE to exactly ITEM_CACHE_AFTER: the same status, every other header
 * the same (but the ignored ones), and every byte the same. False on any other route.
 */
export function itemCacheOnly(route: string, before: Answer, after: Answer): boolean {
  if (!ITEM_ROUTES.includes(route)) return false;
  const was = before.headers["cache-control"];
  if (was === undefined || !ITEM_CACHE_BEFORE.includes(was) || after.headers["cache-control"] !== ITEM_CACHE_AFTER) return false;
  return answerProblems({ ...before, headers: { ...before.headers, "cache-control": ITEM_CACHE_AFTER } }, after).length === 0;
}

/**
 * The older answer with its policy replaced by the newer one, or null when the swap does not
 * apply: both answers HTML by their content type, the older policy without any font-src, and
 * the newer policy exactly the older one with FONT_SRC written once, right after its one
 * FONT_SRC_AFTER. Nothing else of the answer is touched, so whatever else differs still
 * differs.
 */
export function withFontSrcOf(before: Answer, after: Answer): Answer | null {
  if (!HTML_TYPE.test(before.headers["content-type"] ?? "") || !HTML_TYPE.test(after.headers["content-type"] ?? "")) return null;
  const was = before.headers["content-security-policy"];
  const now = after.headers["content-security-policy"];
  if (was === undefined || now === undefined || /font-src/i.test(was)) return null;
  if (was.split(FONT_SRC_AFTER).length !== 2) return null;
  if (now !== was.replace(FONT_SRC_AFTER, FONT_SRC_AFTER + FONT_SRC)) return null;
  return { ...before, headers: { ...before.headers, "content-security-policy": now } };
}

/**
 * The older answer with its policy given the newer one's ending, or null when the swap does not
 * apply: a tour page answer (PAGE_ROUTE) on both sides, HTML by its content type, the older
 * policy without any frame-ancestors, and the newer policy ending in FRAME_ANCESTORS and one
 * source (FRAME_SOURCE), written once. Nothing else of the answer is touched, so whatever else
 * differs (the policy before that ending included) still differs.
 */
export function withFrameAncestorsOf(route: string, before: Answer, after: Answer): Answer | null {
  if (route !== PAGE_ROUTE) return null;
  if (!HTML_TYPE.test(before.headers["content-type"] ?? "") || !HTML_TYPE.test(after.headers["content-type"] ?? "")) return null;
  const was = before.headers["content-security-policy"];
  const now = after.headers["content-security-policy"];
  if (was === undefined || now === undefined || /frame-ancestors/i.test(was)) return null;
  const source = frameSourceOf(now);
  if (source === null) return null;
  const headers: Record<string, string> = { ...before.headers, "content-security-policy": `${was}${FRAME_ANCESTORS}${source}` };
  if ("etag" in before.headers) {
    // Only an ETag that is the old page's own may follow, to the framed hash of the same page.
    if (before.status !== 200 || before.headers.etag !== pageEtag(before.body)) return null;
    headers.etag = framedPageEtag(before.body, source);
  }
  return { ...before, headers };
}

const countOf = (text: string, part: string) => text.split(part).length - 1;

/**
 * The old answer with the credit line's change made on it (see the allow-list), or null when it
 * does not apply. `retag` holds each item page's old ETag and length and the new ones, written
 * by its own GET and read by its HEAD and its 304, which carry no body to swap.
 */
export function withCreditLineOf(route: string, before: Answer, after: Answer, retag: Map<string, { etag: string; length: string; was: string }>): Answer | null {
  if (!HTML_TYPE.test(before.headers["content-type"] ?? "") || !HTML_TYPE.test(after.headers["content-type"] ?? "")) {
    // A 304 has no content type: it may only follow an item page's ETag.
    if (!(before.status === 304 && after.status === 304 && ITEM_PAGE_FOLLOWERS.includes(route))) return null;
  }
  const followed = retag.get(before.headers.etag ?? "");
  // An item page's HEAD or 304: no body on either side, the old page's ETag (and length) to the new page's.
  if (ITEM_PAGE_FOLLOWERS.includes(route) && before.body.length === 0 && after.body.length === 0 && followed !== undefined && (before.status === 304 || route.startsWith("HEAD "))) {
    const headers: Record<string, string> = { ...before.headers, etag: followed.etag };
    if (before.status !== 304 && headers["content-length"] === followed.was) headers["content-length"] = followed.length;
    return { ...before, headers };
  }
  if (before.status !== 200 || after.status !== 200) return null;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(before.body);
  } catch {
    return null;
  }
  let next: string;
  if (route === PAGE_ROUTE) {
    if (countOf(text, TOUR_DATA_TAG) !== 1 || text.includes(CREDIT_LINE_HTML)) return null;
    next = text.replace(TOUR_DATA_TAG, () => CREDIT_LINE_HTML + TOUR_DATA_TAG);
  } else if (ITEM_PAGE_ROUTES.includes(route)) {
    if (countOf(text, OLD_FOOT) !== 1 || text.includes(NEW_FOOT)) return null;
    next = text.replace(OLD_FOOT, () => NEW_FOOT);
  } else return null;
  const body = new TextEncoder().encode(next);
  // The new text must be exactly what the new build sent, but for what another allowance swaps
  // (the player's file names, of the same length): never a longer or shorter page.
  if (body.length !== after.body.length) return null;
  const headers = { ...before.headers };
  if (headers["content-length"] === String(before.body.length)) headers["content-length"] = String(body.length);
  if ("etag" in before.headers) {
    // Only an ETag that is the old page's own may follow, to the new text's.
    if (before.headers.etag !== ownEtag(before)) return null;
    headers.etag = ownEtag({ ...before, body });
    if (ITEM_PAGE_ROUTES.includes(route)) retag.set(before.headers.etag, { etag: headers.etag, length: String(body.length), was: String(before.body.length) });
  }
  return { status: before.status, headers, body };
}

/**
 * The old answer with the not-found panel's change made on it (see the allow-list), or null when
 * it does not apply: a tour page's 404 HTML on both sides, the old text holding OLD_GONE once and
 * NEW_GONE not at all, and the swapped text as long as the new one (only the player's stylesheet
 * name, of the same length, may still differ).
 */
export function withGonePanelOf(route: string, before: Answer, after: Answer): Answer | null {
  if (route !== PAGE_ROUTE || before.status !== 404 || after.status !== 404) return null;
  if (!HTML_TYPE.test(before.headers["content-type"] ?? "") || !HTML_TYPE.test(after.headers["content-type"] ?? "")) return null;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(before.body);
  } catch {
    return null;
  }
  if (countOf(text, OLD_GONE) !== 1 || text.includes(NEW_GONE)) return null;
  const body = new TextEncoder().encode(text.replace(OLD_GONE, () => NEW_GONE));
  if (body.length !== after.body.length) return null;
  const headers = { ...before.headers };
  if (headers["content-length"] === String(before.body.length)) headers["content-length"] = String(body.length);
  return { status: before.status, headers, body };
}

/** Whether `a` is the plain not-found answer every build gives a route it does not have. */
export function isPlainNotFound(a: Answer): boolean {
  return a.status === 404 && decoder.decode(a.body) === NOT_FOUND_BODY;
}

/**
 * Compares two recordings of the same requests. Every key must be in both (a picture the
 * newer page no longer names is a missing key; one it names in addition is an unexpected
 * key), and every pair must be the same but for the allow-list.
 *
 * With `allowAddedFields` (the old build against the new one only), a JSON answer whose
 * newer body only adds object keys is let through too (onlyAddedFields), after the version
 * swap on GET /api/v1/me, and counted apart with its added paths. Without it (the way back,
 * the same build twice) such an answer is a difference like any other.
 *
 * With `allowPlayerNames` (the old build against the new one only), a tour page that
 * differs only in the player's file names is let through (playerNamesOnly) and counted
 * apart. Without it, such a page is a difference like any other.
 */
export function compareAnswers(
  before: Recorded[],
  after: Recorded[],
  opts: { allowAddedFields?: boolean; allowPlayerNames?: boolean; allowItemCache?: boolean; allowFontSrc?: boolean; allowCreditLine?: boolean; allowGonePanel?: boolean; allowFrameAncestors?: boolean } = {},
): AnswerComparison {
  const result: AnswerComparison = { identical: 0, allowed: 0, playerNames: 0, itemCache: 0, fontSrc: 0, creditLine: 0, gonePanel: 0, frameAncestors: 0, addedFields: 0, addedFieldsByRoute: {}, added: [], problems: [] };
  const retag = new Map<string, { etag: string; length: string; was: string }>();
  const later = new Map(after.map((r) => [r.key, r]));
  const earlier = new Set(before.map((r) => r.key));
  for (const b of before) {
    const a = later.get(b.key);
    if (a === undefined) {
      result.problems.push(`${b.key}: missing after`);
      continue;
    }
    if (a.route !== b.route) {
      result.problems.push(`${b.key}: a different route was recorded`);
      continue;
    }
    if (ADDED_ROUTES.includes(b.route) && isPlainNotFound(b.answer) && !isPlainNotFound(a.answer)) {
      result.added.push(b.key);
      continue;
    }
    const direct = answerProblems(b.answer, a.answer);
    if (direct.length === 0) {
      result.identical++;
      continue;
    }
    // A tour page's added frame-ancestors, when allowed, is swapped in first, then the policy's
    // added font-src; every check below then looks at the rest of the answer as it is.
    const framed = opts.allowFrameAncestors === true ? withFrameAncestorsOf(b.route, b.answer, a.answer) : null;
    const fontedOnly = opts.allowFontSrc === true ? withFontSrcOf(framed ?? b.answer, a.answer) : null;
    // What the two policy swaps left; each is counted only when it applied.
    const fonted = fontedOnly ?? framed;
    // Then the credit line's change, when allowed, on what that left.
    const credited = opts.allowCreditLine === true ? withCreditLineOf(b.route, fonted ?? b.answer, a.answer, retag) : null;
    // Then the not-found panel's change, when allowed, on what that left.
    const gone = opts.allowGonePanel === true ? withGonePanelOf(b.route, credited ?? fonted ?? b.answer, a.answer) : null;
    const base = gone ?? credited ?? fonted ?? b.answer;
    if ((fonted !== null || credited !== null || gone !== null) && answerProblems(base, a.answer).length === 0) {
      if (fontedOnly !== null) result.fontSrc++;
      if (framed !== null) result.frameAncestors++;
      if (credited !== null) result.creditLine++;
      if (gone !== null) result.gonePanel++;
      continue;
    }
    const swapped = withVersionOf(b.route, base, a.answer);
    if (swapped !== null && answerProblems(swapped, a.answer).length === 0) {
      result.allowed++;
      continue;
    }
    if (opts.allowPlayerNames === true && playerNamesOnly(b.route, base, a.answer)) {
      result.playerNames++;
      if (fontedOnly !== null) result.fontSrc++;
      if (framed !== null) result.frameAncestors++;
      if (credited !== null) result.creditLine++;
      if (gone !== null) result.gonePanel++;
      continue;
    }
    if (opts.allowItemCache === true && itemCacheOnly(b.route, base, a.answer)) {
      result.itemCache++;
      if (fontedOnly !== null) result.fontSrc++;
      if (credited !== null) result.creditLine++;
      continue;
    }
    const only = opts.allowAddedFields === true ? onlyAddedFields(swapped ?? base, a.answer) : null;
    if (only !== null && only.ok) {
      result.addedFields++;
      const seen = new Set([...(result.addedFieldsByRoute[b.route] ?? []), ...only.paths]);
      result.addedFieldsByRoute[b.route] = [...seen].sort();
      continue;
    }
    const why = only !== null && !only.ok && only.problem !== null ? [only.problem] : [];
    result.problems.push(`${b.key}: ${[...direct, ...why].join(", ")}`);
  }
  for (const a of after) if (!earlier.has(a.key)) result.problems.push(`${a.key}: unexpected after`);
  return result;
}

/** A store listing: one entry per file under drafts/ and public/, by its path in the data folder. */
export type StoreListing = Map<string, { size: number; sha256: string }>;

export type StoreComparison = { files: number; missing: number; extra: number; changed: number };

/** How two listings differ, in counts only (file names are hashes of private keys). */
export function compareStores(before: StoreListing, after: StoreListing): StoreComparison {
  let missing = 0;
  let changed = 0;
  for (const [path, f] of before) {
    const g = after.get(path);
    if (g === undefined) missing++;
    else if (g.size !== f.size || g.sha256 !== f.sha256) changed++;
  }
  let extra = 0;
  for (const path of after.keys()) if (!before.has(path)) extra++;
  return { files: before.size, missing, extra, changed };
}

export const storesSame = (c: StoreComparison) => c.missing === 0 && c.extra === 0 && c.changed === 0;

/** The values a row can hold, as read and normalised by the rehearsal. */
export type Cell = string | number | null;
/** One table: its columns in order and its rows, each a list in that order. */
export type Table = { columns: string[]; rows: Cell[][] };
/** Every table of a database but SQLite's own and the migrations record. */
export type DbSnapshot = Record<string, Table>;

export type RowComparison = { tables: number; rows: number; problems: string[] };

/**
 * Checks that every row of `before` is in `after`, unchanged in every column `before`
 * had, and that `after` holds no other row in those tables. Rows are compared as a
 * multiset, so order does not matter and a duplicated row is caught. A table or a column
 * that is gone is a problem; columns and tables `after` has in addition are not looked at
 * here.
 */
export function compareRows(before: DbSnapshot, after: DbSnapshot): RowComparison {
  const result: RowComparison = { tables: 0, rows: 0, problems: [] };
  for (const name of Object.keys(before).sort()) {
    const b = before[name];
    const a = after[name];
    result.tables++;
    result.rows += b.rows.length;
    if (a === undefined) {
      result.problems.push(`table ${name}: missing after`);
      continue;
    }
    const at = b.columns.map((c) => a.columns.indexOf(c));
    const gone = b.columns.filter((_, i) => at[i] === -1);
    if (gone.length > 0) {
      result.problems.push(`table ${name}: ${gone.length} column(s) missing after: ${gone.join(", ")}`);
      continue;
    }
    const counts = new Map<string, number>();
    for (const row of b.rows) {
      const k = JSON.stringify(row);
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    let extra = 0;
    for (const row of a.rows) {
      const k = JSON.stringify(at.map((i) => row[i]));
      const n = counts.get(k) ?? 0;
      if (n === 0) extra++;
      else counts.set(k, n - 1);
    }
    let missing = 0;
    for (const n of counts.values()) missing += n;
    if (missing > 0 || extra > 0) result.problems.push(`table ${name}: ${missing} row(s) missing or changed, ${extra} row(s) not there before`);
  }
  return result;
}

/** The tables the accounts migration (0008) adds. */
export const ACCOUNT_TABLES: readonly string[] = ["audit", "membership", "rate_counter", "session", "signin_code", "signin_method"];
/** The columns it adds to `user`. */
export const ACCOUNT_USER_COLUMNS: readonly string[] = ["username", "status", "is_admin"];

export type BackfillResult = { users: number; memberships: number; methods: number; admins: number; problems: string[] };

function rowsOf(t: Table | undefined): Record<string, Cell>[] {
  if (t === undefined) return [];
  return t.rows.map((r) => Object.fromEntries(t.columns.map((c, i) => [c, r[i]])));
}

/**
 * What the accounts migration must leave behind on an existing site: its tables and
 * columns; one `owner` membership and one `email_link` sign-in method per existing user,
 * each pointing at that user and its workspace, and no other; every user active, without
 * a username and not an admin; and nobody signed in, nothing counted and nothing recorded.
 */
export function checkAccountsBackfill(after: DbSnapshot): BackfillResult {
  const problems: string[] = [];
  for (const t of ACCOUNT_TABLES) if (after[t] === undefined) problems.push(`table ${t} is missing`);
  const userTable = after.user;
  if (userTable === undefined) problems.push("table user is missing");
  else for (const c of ACCOUNT_USER_COLUMNS) if (!userTable.columns.includes(c)) problems.push(`column user.${c} is missing`);

  const users = rowsOf(userTable);
  const memberships = rowsOf(after.membership);
  const methods = rowsOf(after.signin_method);
  const admins = users.filter((u) => u.is_admin !== 0).length;
  if (admins > 0) problems.push(`${admins} user(s) are admins; an upgrade makes nobody an admin`);
  const notActive = users.filter((u) => u.status !== "active").length;
  if (notActive > 0) problems.push(`${notActive} user(s) are not active`);
  const named = users.filter((u) => u.username !== null).length;
  if (named > 0) problems.push(`${named} user(s) have a username`);

  let unmatched = 0;
  for (const u of users) {
    const own = memberships.filter((m) => m.user_id === u.id);
    if (own.length !== 1 || own[0].workspace_id !== u.workspace_id || own[0].role !== "owner") unmatched++;
  }
  if (unmatched > 0) problems.push(`${unmatched} user(s) lack exactly one owner membership of their own workspace`);
  if (memberships.length !== users.length) problems.push(`${memberships.length} membership row(s) for ${users.length} user(s)`);

  let noMethod = 0;
  for (const u of users) if (methods.filter((m) => m.user_id === u.id && m.kind === "email_link").length !== 1) noMethod++;
  if (noMethod > 0) problems.push(`${noMethod} user(s) lack exactly one email_link sign-in method`);
  if (methods.length !== users.length) problems.push(`${methods.length} sign-in method row(s) for ${users.length} user(s)`);

  for (const t of ["session", "signin_code", "rate_counter", "audit"]) {
    const n = after[t]?.rows.length ?? 0;
    if (n > 0) problems.push(`table ${t} holds ${n} row(s); it must start empty`);
  }
  return { users: users.length, memberships: memberships.length, methods: methods.length, admins, problems };
}

/** Problems with the list of applied migrations: it must be exactly `expected`, each once. */
export function migrationProblems(applied: string[], expected: string[]): string[] {
  const out: string[] = [];
  const seen = new Map<string, number>();
  for (const n of applied) seen.set(n, (seen.get(n) ?? 0) + 1);
  for (const [n, k] of seen) if (k > 1) out.push(`${n} is recorded ${k} times`);
  for (const n of expected) if (!seen.has(n)) out.push(`${n} is not recorded`);
  for (const n of seen.keys()) if (!expected.includes(n)) out.push(`${n} is recorded but not expected`);
  return out;
}

export type UsageSum = { pictures: number; logos: number; uploads: number; media: number; used: number; tours: number };

/**
 * The storage use of one workspace, summed here from the rows themselves rather than by
 * the server's query: the bytes of every step of its tours, the recorded logo sizes of its
 * tours, the room held by its uploads that are not closing, and the bytes of its shared
 * items (closing ones too, until their rows go) and of every claim of theirs but a current part's
 * (none on a database before migration 0010). The items are in used_bytes only: the usage
 * answer names no part of its own for them yet.
 */
export function usageFromRows(db: DbSnapshot, workspaceId: string): UsageSum {
  const tours = rowsOf(db.tour).filter((t) => t.workspace_id === workspaceId);
  const ids = new Set(tours.map((t) => t.id));
  const num = (v: Cell) => (typeof v === "number" ? v : 0);
  const pictures = rowsOf(db.step).filter((s) => ids.has(s.tour_id as string)).reduce((n, s) => n + num(s.bytes), 0);
  const logos = tours.reduce((n, t) => n + num(t.logo_bytes ?? null), 0);
  const uploads = rowsOf(db.upload).filter((u) => u.workspace_id === workspaceId && u.closing_at === null).reduce((n, u) => n + num(u.reserved_bytes ?? null), 0);
  const items = rowsOf(db.media).filter((m) => m.workspace_id === workspaceId);
  const itemIds = new Set(items.map((m) => m.id));
  // Every claim but a current part's, which the item's bytes already hold.
  const previews = rowsOf(db.media_object).filter((o) => itemIds.has(o.media_id as string) && (o.current === 0 || o.n === -1));
  const media = items.reduce((n, m) => n + num(m.bytes), 0) + previews.reduce((n, o) => n + num(o.bytes), 0);
  return { pictures, logos, uploads, media, used: pictures + logos + uploads + media, tours: tours.length };
}

/** Problems with a usage answer against the sum of the rows. */
export function usageProblems(answer: Answer, sum: UsageSum): string[] {
  if (answer.status !== 200) return [`usage answered ${answer.status}`];
  let body: { used_bytes?: unknown; tours?: unknown; counted?: { pictures?: unknown; logos?: unknown; uploads_in_progress?: unknown } };
  try {
    body = JSON.parse(decoder.decode(answer.body));
  } catch {
    return ["usage is not JSON"];
  }
  const out: string[] = [];
  if (body.used_bytes !== sum.used) out.push("used_bytes differs from the sum of the rows");
  if (body.tours !== sum.tours) out.push("tours differs from the count of the rows");
  if (body.counted?.pictures !== sum.pictures) out.push("counted.pictures differs from the sum of step sizes");
  if (body.counted?.logos !== sum.logos) out.push("counted.logos differs from the sum of logo sizes");
  if (body.counted?.uploads_in_progress !== sum.uploads) out.push("counted.uploads_in_progress differs from the sum of reservations");
  return out;
}

/** A published shared item as the rehearsal asks it: the letter of its kind's addresses, its real link id and its file's one extension. */
export type SharedItem = { letter: "i" | "r"; link: string; ext: "png" | "jpg" | "gif" | "mp4" };

const ITEM_FILE: Readonly<Record<string, { letter: "i" | "r"; ext: SharedItem["ext"] }>> = {
  "image/png": { letter: "i", ext: "png" },
  "image/jpeg": { letter: "i", ext: "jpg" },
  "image/gif": { letter: "r", ext: "gif" },
  "video/mp4": { letter: "r", ext: "mp4" },
};
const LINK_ID = /^[a-z2-7]{20}$/;

/**
 * The published shared items of one workspace, read from the rows (never from a build), in
 * the order they were made: every item whose state is `online`, by its real link id, which is
 * `link_id` for a public item (and for every item before migration 0016, which has no
 * `access` column) and `private_link_id` for a restricted one. None when the database has no
 * `media` table (before 0010). The links are kept in memory and never printed.
 */
export function sharedItemsOf(db: DbSnapshot, workspaceId: string): SharedItem[] {
  return sharedItemRows(db, workspaceId).items;
}

/** sharedItemsOf, with how many online items of the workspace it left out: a content type the routes do not serve, or a link id not of the link shape. */
export function sharedItemRows(db: DbSnapshot, workspaceId: string): { items: SharedItem[]; skipped: number } {
  const num = (v: Cell) => (typeof v === "number" ? v : 0);
  const rows = rowsOf(db.media)
    .filter((m) => m.workspace_id === workspaceId && m.state === "online")
    .sort((a, b) => num(a.created_at) - num(b.created_at) || String(a.id).localeCompare(String(b.id)));
  const out: SharedItem[] = [];
  let skipped = 0;
  for (const m of rows) {
    const access = typeof m.access === "string" ? m.access : "public";
    const link = access === "public" ? m.link_id : m.private_link_id;
    const file = ITEM_FILE[String(m.content_type)];
    if (file === undefined || typeof link !== "string" || !LINK_ID.test(link)) {
      skipped++;
      continue;
    }
    out.push({ letter: file.letter, link, ext: file.ext });
  }
  return { items: out, skipped };
}

/**
 * What a tour showed of itself on its public page, for the way back with a restricted tour
 * when the old build can serve restricted tours: its title, every text of its data (the
 * cover, the call to action, the end card, each chapter's title and description, and each
 * step's id, caption, notes and card), every picture address and name, and the tour's id.
 * Kept in memory only, never printed: the report names which kind of content it found, never
 * the content. Null when the page holds no tour data.
 */
export type TourContent = { tourId: string; title: string; texts: string[]; addresses: string[]; names: string[] };

/** A text shorter than this is not looked for in the gate's fixed text: a word such as "Go" or "Next" could be in it by chance. */
export const MIN_CONTENT_CHARS = 4;

export function tourContentOf(html: string, tourId: string): TourContent | null {
  const m = /<script type="application\/json" id="tour">([\s\S]*?)<\/script>/.exec(html);
  if (m === null) return null;
  let data: any;
  try {
    data = JSON.parse(m[1]);
  } catch {
    return null;
  }
  const tour = data?.tour;
  if (tour === null || typeof tour !== "object") return null;
  const texts: string[] = [];
  const add = (...vs: unknown[]) => {
    for (const v of vs) if (typeof v === "string" && v !== "") texts.push(v);
  };
  const link = (l: any) => add(l?.label, l?.url);
  add(tour.cover?.title, tour.cover?.body, tour.cover?.button);
  link(tour.cta);
  add(tour.end?.text);
  link(tour.end?.primary);
  link(tour.end?.secondary);
  const names: string[] = [];
  for (const ch of Array.isArray(tour.chapters) ? tour.chapters : []) {
    add(ch?.title, ch?.description);
    for (const st of Array.isArray(ch?.steps) ? ch.steps : []) {
      add(st?.id, st?.caption, st?.card?.title, st?.card?.body, st?.card?.next_label);
      for (const n of Array.isArray(st?.notes) ? st.notes : []) add(n?.text);
      if (typeof st?.image === "string") names.push(st.image);
    }
  }
  if (typeof tour.cover?.logo === "string") names.push(tour.cover.logo);
  const base = typeof data?.base === "string" ? data.base : "";
  return { tourId, title: typeof tour.title === "string" ? tour.title : "", texts, addresses: names.map((n) => `${base}/${n}`), names };
}

const escapedHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
/** A name such as `<32 hex>.png` without its directory: the part a page could show on its own. */
const bareName = (n: string) => n.slice(n.lastIndexOf("/") + 1);

/**
 * What is wrong with the old build's page for a restricted tour, asked with no viewer cookie,
 * when that build can serve restricted tours (from 0.1.44): it must be the gate, which is
 * fixed text. So: status 403; `cache-control` with `no-store`, which no cache, shared or private, may keep
 * (the gate sends exactly that; `private` alone would let the browser keep it); no `etag`;
 * framing forbidden (`X-Frame-Options: DENY`, or `frame-ancestors 'none'` in its policy);
 * and nothing of the tour in its body, as written or HTML-escaped: not its title, no text of
 * at least MIN_CONTENT_CHARS characters, no picture address or name, not its id. Each problem
 * is a fixed label: it never holds the content it found.
 */
export function gateProblems(page: Answer, content: TourContent): string[] {
  const out: string[] = [];
  if (page.status !== 403) out.push(`the page answered ${page.status}, not 403`);
  const h = Object.fromEntries(Object.entries(page.headers).map(([k, v]) => [k.toLowerCase(), v]));
  const cache = (h["cache-control"] ?? "").toLowerCase().split(",").map((d) => d.trim());
  if (!cache.includes("no-store")) out.push("the page may be kept by a cache: its cache-control does not say no-store");
  if ("etag" in h) out.push("the page carries an etag");
  const xfo = (h["x-frame-options"] ?? "").trim().toUpperCase() === "DENY";
  const fa = /(?:^|;)\s*frame-ancestors\s+'none'\s*(?:;|$)/i.test(h["content-security-policy"] ?? "");
  if (!xfo && !fa) out.push("the page may be framed by another site");
  const body = new TextDecoder().decode(page.body);
  const holds = (s: string) => s.length >= MIN_CONTENT_CHARS && (body.includes(s) || body.includes(escapedHtml(s)));
  if (content.title !== "" && holds(content.title)) out.push("the page holds the tour's title");
  if (content.texts.some(holds)) out.push("the page holds a text of the tour");
  if (content.addresses.some(holds) || content.names.some((n) => holds(bareName(n)))) out.push("the page holds a picture name of the tour");
  if (holds(content.tourId)) out.push("the page holds the tour's id");
  return out;
}

const PICTURE_MAGIC: readonly number[][] = [
  [0x89, 0x50, 0x4e, 0x47],
  [0xff, 0xd8, 0xff],
  [0x47, 0x49, 0x46, 0x38],
  [0x52, 0x49, 0x46, 0x46],
];
const startsWithPicture = (b: Uint8Array) => PICTURE_MAGIC.some((m) => m.every((x, i) => b[i] === x));

/** True when a picture request answered exactly as one for a picture that does not exist (status and body), and neither is picture bytes. */
export function servesNoPicture(answer: Answer, unknown: Answer): boolean {
  if (startsWithPicture(answer.body) || startsWithPicture(unknown.body)) return false;
  return answer.status === unknown.status && answer.status >= 400 && Buffer.from(answer.body).equals(Buffer.from(unknown.body));
}
