// "Your brand on shared pages": a workspace's own logo, where the logo leads, and one colour for
// every tour if it wants it, on the pages its viewers see (Plan 15, approved by the owner on
// 2026-11-30). Stored on the workspace's own row (migration 0032); the logo's bytes are in the
// private store under a key the server chooses.
//
// Who gets it, as the owner decided it:
//
// | Workspace                                                          | Brand shown |
// | Mythicshot Essentials subscriber (monthly or yearly)               | yes         |
// | exempt (made while billing was off, the admin's, an allowance set  | yes         |
// |   by hand, every workspace of a site without billing)              |             |
// | on a trial (running or past its days), Mythicshot Personal, a      | no: the brand is kept, |
// |   lapsed subscription                                              | and simply not shown |
//
// The plans that carry a brand are one table, BRAND_BY_PLAN: a later plan is one line there,
// and both the SQL and the TypeScript rule read it. brandAllowedSql is the rule as SQL over the
// workspace's row, for the pages and the logo's own route; brandRuleOf is the same rule over a
// billing row, for the dashboard; test/workspace-brand.test.ts holds the two together.
//
// The pages learn the brand in the lookups they already make, never with a call more: brandSql
// is one scalar of the item's own workspace (a column of the query, never a value from a
// request), folded beside creditSql into PAGE_SQL (src/page.ts), the restricted tour's servedSql
// (src/access.ts) and onlineItemFiles (src/media.ts). It is the brand as JSON text, or null when
// the workspace has none to show. brandOf reads it back field by field, so nothing else of the
// row can reach a page. On a database migration 0032 has not reached, beforeBrandToo makes the
// same lookup without it: the page as before, with no brand.
//
// The logo is served to viewers by the app alone, with a check on every request
// (GET /brand/logo/<name> on the tours address, GET /s/logo/<name> on the media address): the
// name must be the one the workspace's row holds now, the workspace's plan must allow a brand,
// and no account of it may be disabled (nor its links be down). The name is new at every upload,
// so a replaced or removed logo's address finds nothing at the very next request; the answer is
// no-cache with an ETag, so no cache shows it again without asking. Its headers are the app's own
// (the type read from its bytes at upload, nosniff, a picture's policy), never any stored with
// the file. The Settings page shows the workspace's own logo through a session request of its
// own (GET /api/v1/workspace/brand/logo), whatever the plan.
//
// The dashboard's requests (the Settings page, src/dash/settings.ts) read and change the caller's
// own workspace only: the workspace is the session's, no body or address names one.
//
// "Your own stamp" (Plan 16, migration 0033): the workspace's logo on the trial stamp's dark chip,
// in a corner of the picture of its tours, images and clips, drawn by the page and never written
// into any file (src/stamp.ts). Its rule is ownStampOf: the brand is allowed (brandAllowedSql),
// a logo is set and the stored choice is on. brandSql carries the corner in the same JSON text, so
// the pages learn it in the lookup they already make. The trial stamp (src/credit.ts) is shown
// only on a trial, for which the brand is never allowed: the two never both show, and the pages
// hold that once more (pageStamp, src/stamp.ts).
//
// The own stamp's shape (migration 0035): "Pill" (the default) or "Rectangle", set on the same
// card and saved by the same request. brandSql carries it beside the corner only for a rectangle
// that shows, so a pill's pages are the pages of before, byte for byte; the pages draw it as a
// class on the chip, never a style (src/stamp.ts). The trial stamp takes no shape.
import type { Hono } from "hono";
import { noDisabledAccount } from "./accounts.ts";
import { auditStatement } from "./audit.ts";
import { requireAuth } from "./auth.ts";
import { readOnlyRefusal } from "./billing.ts";
import {
  billingColumnsSql,
  trialEndToo,
  LAPSED_STATUSES,
  LIVE_STATUSES,
  PLANS,
  PLAN_SQL,
  WORKSPACE_IS_ADMIN_SQL,
  billingConfigured,
  GRANT_AS_PLAN,
  GRANTED_PLANS,
  NO_SUBSCRIPTION_SQL,
  grantClause,
  grantSql,
  grantTime,
  standingOf,
  type BillingRow,
  type BillingSettings,
  type GrantAt,
  type WithEnd,
  type Plan,
} from "./billing-rules.ts";
import { apiError, json, readCapped } from "./http.ts";
import { matchesEtag } from "./page.ts";
import { isNotNullViolation, type Deps } from "./ports.ts";
import { hitLimit, workspaceKey, type Limit } from "./rate.ts";
import { linksUpSql } from "./removal-rules.ts";
import { ownJsonBody } from "./signin.ts";
import { checkImage, type ImageType } from "./sniff.ts";
import { COLOR_TOKENS } from "./brand-tokens.ts";
import { beforeBrandToo, beforeShapeToo, beforeStampToo, type BrandLevel } from "./brand-db.ts";
import { STAMP_CORNERS, STAMP_SHAPES, type StampCorner, type StampShape } from "./stamp.ts";
import { USED_SQL, allowanceOfSqlFor, allowanceParams, storageFull, usageOf, withoutPendingToo } from "./usage.ts";
import { beforeDirectToo, withoutDirectBytes } from "./direct-record.ts";

// ---- The rule ----

/** Which plans carry a brand. A plan added later is one line here; the SQL and the TypeScript rule both read it. */
export const BRAND_BY_PLAN: Readonly<Record<Plan, boolean>> = { monthly: true, yearly: true, personal: false };

/** The plans without a brand, from BRAND_BY_PLAN. */
const NO_BRAND_PLANS: readonly Plan[] = PLANS.filter((p) => !BRAND_BY_PLAN[p]);

/** Why a workspace's brand is not shown: on its trial (running or past its days), a plan without a brand, or a lapsed subscription. Each needs billing. */
export type BrandLock = "trial" | "personal" | "lapsed";

/** Where a workspace stands for its brand: shown or not, and if not, why. */
export type BrandRule = { allowed: boolean; lock: BrandLock | null };

const quoted = (list: readonly string[]) => list.map((s) => `'${s}'`).join(", ");

/**
 * The rule as a SQL expression over the row of `workspace` in scope: 1 when its brand may show,
 * else 0; never null. No parameter. Without billing it is 1 and reads no billing column.
 */
export function brandAllowedSql(config: { billing?: BillingSettings | null }, at: GrantAt | null): string {
  if (!billingConfigured(config)) return "1";
  const now = grantTime(at);
  // A plan the admin gave (migration 0050), while it lasts: by its plan's line in BRAND_BY_PLAN, as a subscriber of it.
  const g = now === null ? null : grantSql("workspace", now);
  const granted = g === null ? "" : grantClause(` WHEN ${g.trialEnd} IS NOT NULL AND ${g.active} THEN CASE WHEN workspace.granted_plan IN (${quoted(GRANTED_PLANS.filter((p) => !BRAND_BY_PLAN[GRANT_AS_PLAN[p]]))}) THEN 0 ELSE 1 END`);
  return (
    "(CASE" +
    // Subscribed (a live status wins over everything, as standingOf says): by the plan's line in BRAND_BY_PLAN; a plan not known is Essentials.
    ` WHEN workspace.subscription_status IN (${quoted([...LIVE_STATUSES])}) THEN CASE WHEN ${PLAN_SQL} IN (${quoted(NO_BRAND_PLANS)}) THEN 0 ELSE 1 END` +
    // Exempt: made while billing was off, or the admin's; or an allowance set by hand, never a subscription. It wins over a grant.
    ` WHEN workspace.billing_trial = 0 OR ${WORKSPACE_IS_ADMIN_SQL} THEN 1` +
    ` WHEN workspace.storage_allowance_bytes IS NOT NULL AND ${NO_SUBSCRIPTION_SQL("workspace")} THEN 1` +
    granted +
    // A lapsed subscription, and the trial (also past its end): kept, not shown.
    " ELSE 0 END)"
  );
}

/** brandAllowedSql over a billing row (BILLING_COLUMNS_SQL); every workspace of a site without billing may show its brand. */
export function brandRuleOf(config: { billing?: BillingSettings | null }, row: BillingRow | null, now: number): BrandRule {
  if (!billingConfigured(config)) return { allowed: true, lock: null };
  if (row === null) return { allowed: false, lock: "lapsed" };
  const s = standingOf(row, now);
  if (s.kind === "subscribed") {
    const plan = (PLANS as readonly string[]).includes(row.plan ?? "") ? (row.plan as Plan) : null;
    return plan !== null && !BRAND_BY_PLAN[plan] ? { allowed: false, lock: "personal" } : { allowed: true, lock: null };
  }
  if (s.kind === "granted") return BRAND_BY_PLAN[GRANT_AS_PLAN[s.plan]] ? { allowed: true, lock: null } : { allowed: false, lock: "personal" };
  if (s.kind === "exempt") return { allowed: true, lock: null };
  if (s.kind === "ended") return { allowed: false, lock: "lapsed" };
  return { allowed: false, lock: "trial" };
}

// ---- What the pages read ----

/** The logo's rule: a PNG or a JPG of at most 200,000 bytes, at most 2048 pixels wide and 1024 high. */
export const BRAND_LOGO_RULE = { maxBytes: 200_000, maxWidth: 2048, maxHeight: 1024 } as const;
/** The longest link, in characters, as given and as stored. */
export const BRAND_LINK_MAX = 2000;

/**
 * The workspace's brand as a page shows it: the logo, the link, the colour. Nothing names the
 * workspace: the logo's accessible name is brandLabel's (the link's host name, or "Logo"), never
 * the workspace's name, which for an invited account is its username.
 */
export type Brand = {
  logo: { name: string; type: ImageType; width: number; height: number } | null;
  link: string | null;
  colour: string | null;
  /** The own stamp's corner while it shows (ownStampOf), else null. Never without a logo. */
  stamp: StampCorner | null;
  /** The own stamp's shape: "rectangle" only while the stamp shows as one; absent, a pill. */
  shape?: StampShape;
};

/**
 * The own stamp's rule over the stored values: its corner when the brand is allowed, a logo is
 * set and the choice is on (brand_stamp 1), else null. brandSql writes the same rule in SQL;
 * test/own-stamp.test.ts holds the two together.
 */
export function ownStampOf(rule: Pick<BrandRule, "allowed">, stored: { hash: string | null; stamp: number | null; corner: string | null }): StampCorner | null {
  if (!rule.allowed || stored.hash === null || stored.stamp !== 1) return null;
  return cornerOf(stored.corner);
}

/** A stored shape as a page uses it: 'rectangle', and a pill for 'pill' (the migration's default), null (a database without it) or anything else. */
export function shapeOf(stored: unknown): StampShape {
  return stored === "rectangle" ? "rectangle" : "pill";
}

/** A stored corner as a page uses it: 'tl', 'tr' or 'bl', and the bottom right one for null (the migration's default) or anything else. */
export function cornerOf(stored: unknown): StampCorner {
  return stored === "tl" || stored === "tr" || stored === "bl" ? stored : "br";
}

/**
 * A scalar expression of the workspace `ws` (a column of the query, such as `t.workspace_id`,
 * never a value from a request) that takes no parameter: the brand as JSON text, read on the
 * workspace's own row in the same statement, or null when its plan does not allow a brand or it
 * has neither a logo nor one colour. At level "stamp" (or true) it carries the own stamp's
 * corner too, ownStampOf's rule: inside the allowed brand, with a logo and the choice on, else
 * null; the stamp's columns stand last, so on a database without 0032 a brand column is the one
 * named missing. At level "shape" (or true) it carries the stamp's shape after it too: 'rectangle'
 * while the stamp shows as one, else null (a pill), the shape's column standing last, so a database
 * without 0033 names a stamp column first. "stamp" (a database migration 0035 has not reached,
 * brandLevels): the stamp without its shape, a pill. "brand" (one 0033 has not reached): the brand
 * without the stamp. False or "none" (one 0032 has not reached): NULL, so nothing is read.
 */
export function brandSql(config: { billing?: BillingSettings | null }, ws: string, column: boolean | BrandLevel, at: GrantAt | null): string {
  if (!/^[a-z]{1,2}\.workspace_id$/.test(ws)) throw new Error("not a workspace column");
  const level: BrandLevel = column === true ? "shape" : column === false ? "none" : column;
  if (level === "none") return "NULL";
  const shows = "workspace.brand_stamp = 1 AND workspace.brand_logo_hash IS NOT NULL";
  const shape = level === "shape" ? `, 'shape', CASE WHEN ${shows} AND workspace.brand_stamp_shape = 'rectangle' THEN 'rectangle' END` : "";
  const stamp = level === "stamp" || level === "shape" ? `, 'stamp', CASE WHEN ${shows} THEN coalesce(workspace.brand_stamp_corner, 'br') END${shape}` : "";
  // The grant (migration 0050) only at the full level: a database without a brand column is before it too.
  const when = level === "shape" ? at : null;
  return (
    `(SELECT CASE WHEN ${brandAllowedSql(config, when)} = 1 AND (workspace.brand_logo_hash IS NOT NULL OR workspace.brand_color_mode = 'one')` +
    " THEN json_object('logo', workspace.brand_logo_hash, 'type', workspace.brand_logo_type, 'width', workspace.brand_logo_width, 'height', workspace.brand_logo_height," +
    ` 'link', workspace.brand_link, 'colour', CASE WHEN workspace.brand_color_mode = 'one' THEN workspace.brand_color END${stamp})` +
    ` END FROM workspace WHERE workspace.id = ${ws})`
  );
}

export { beforeBrandToo, beforeShapeToo, beforeStampToo, brandLevels, isBeforeBrand, isBeforeShape, isBeforeStamp } from "./brand-db.ts";

const HASH = /^[0-9a-f]{32}$/;
const COLOUR = /^#[0-9a-f]{6}$/;
const isWhole = (v: unknown, lo: number, hi: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;

/**
 * The brand a page shows over an item whose file already carries the Mythicshot stamp (`stamped`,
 * migration 0038, src/stamped.ts): the same brand without its own stamp, since the picture has a
 * stamp drawn into it already, and one more on top would double up (as after the workspace leaves
 * its trial for a plan with an own stamp). Its logo, link and colour stay. Without the flag, or
 * without an own stamp to take away, the brand itself, so the page is the one of before, byte for
 * byte. Paired with creditFor (src/credit.ts), which takes the trial stamp away: such an item gets
 * no stamp drawn at all.
 */
export function brandFor(brand: Brand | null, stamped: boolean): Brand | null {
  if (!stamped || brand === null || brand.stamp === null) return brand;
  const { shape: _shape, ...rest } = brand;
  return { ...rest, stamp: null };
}

/**
 * brandSql's value read back field by field: null for no brand, for anything that is not the
 * JSON text brandSql writes, and for a brand with nothing to show. A logo is kept only whole
 * (its name, type and size), a link only as the server stores it, a colour only as #rrggbb, and
 * the own stamp's corner only as one of the four and only with a logo, and its shape only as
 * "rectangle" and only with a corner (a pill is no shape at all, as before).
 */
export function brandOf(value: unknown): Brand | null {
  if (typeof value !== "string") return null;
  let o: unknown;
  try {
    o = JSON.parse(value);
  } catch {
    return null;
  }
  if (o === null || typeof o !== "object" || Array.isArray(o)) return null;
  const b = o as Record<string, unknown>;
  const logo =
    typeof b.logo === "string" && HASH.test(b.logo) && (b.type === "png" || b.type === "jpg") && isWhole(b.width, 1, BRAND_LOGO_RULE.maxWidth) && isWhole(b.height, 1, BRAND_LOGO_RULE.maxHeight)
      ? { name: b.logo, type: b.type as ImageType, width: b.width, height: b.height }
      : null;
  const link = typeof b.link === "string" && normaliseLink(b.link) === b.link ? b.link : null;
  const colour = typeof b.colour === "string" && COLOUR.test(b.colour) ? b.colour : null;
  if (logo === null && colour === null) return null;
  const stamp = logo !== null && typeof b.stamp === "string" && (STAMP_CORNERS as readonly string[]).includes(b.stamp) ? (b.stamp as StampCorner) : null;
  return stamp !== null && b.shape === "rectangle" ? { logo, link, colour, stamp, shape: "rectangle" } : { logo, link, colour, stamp };
}

/** The longest accessible name a logo is given, in characters. */
export const BRAND_LABEL_MAX = 120;
/** The logo's accessible name without a link. */
export const BRAND_LABEL_DEFAULT = "Logo";

/**
 * The logo's accessible name on a page: the host name of the brand's link (such as
 * `cowfee.com`), at most BRAND_LABEL_MAX characters, or "Logo" without a link. Never the
 * workspace's name.
 */
export function brandLabel(brand: Pick<Brand, "link">): string {
  if (brand.link === null) return BRAND_LABEL_DEFAULT;
  try {
    const host = new URL(brand.link).hostname;
    return host === "" ? BRAND_LABEL_DEFAULT : host.slice(0, BRAND_LABEL_MAX);
  } catch {
    return BRAND_LABEL_DEFAULT;
  }
}

/** The logo's address on the tours address (tour pages) and on the media address (image and clip pages). */
export const BRAND_LOGO_TOURS_ROUTE = "/brand/logo/:file";
export const BRAND_LOGO_MEDIA_ROUTE = "/s/logo/:file";
export const brandLogoPath = (logo: NonNullable<Brand["logo"]>, on: "tours" | "media") => `${on === "tours" ? "/brand/logo/" : "/s/logo/"}${logo.name}.${logo.type}`;

/**
 * The logo's size on a page: its own ratio at `height` pixels high, made narrower (and so lower)
 * when that would be wider than `maxWidth`. Whole pixels, at least 1.
 */
export function shownSize(logo: { width: number; height: number }, height: number, maxWidth: number): { width: number; height: number } {
  let h = height;
  let w = Math.round((logo.width * h) / logo.height);
  if (w > maxWidth) {
    w = maxWidth;
    h = Math.max(1, Math.round((logo.height * w) / logo.width));
  }
  return { width: Math.max(1, w), height: h };
}

/**
 * The stylesheet an image or clip page with a brand links: `logo.css` (the logo's rules alone),
 * `<rrggbb>.css` (the links' colour alone, for a brand with one colour and no logo, so the
 * product's name keeps its own look) or `logo-<rrggbb>.css` (both).
 */
export const BRAND_CSS_ROUTE = "/s/brand/:file{(?:logo|logo-[0-9a-f]{6}|[0-9a-f]{6})\\.css}";
export function brandCssPath(brand: Pick<Brand, "logo" | "link" | "colour">): string {
  const parts = [...(brand.logo === null ? [] : ["logo"]), ...(brand.colour === null ? [] : [brand.colour.slice(1)])];
  return `/s/brand/${parts.join("-")}.css`;
}

/** The logo's rules on an image or clip page: a box that may shrink in a narrow header, and a picture never wider than it. */
export const BRAND_LOGO_CSS = ".top .brand { display: inline-flex; align-items: center; min-width: 0; }\n.top .brand img { display: block; max-width: 100%; height: auto; }\n";

/** The share pages' link colour must reach this contrast against the page's ground and surface, per scheme. */
export const LINK_CONTRAST_MIN = 4.5;

const relLuminance = (hex: string) => {
  const c = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
/** The contrast ratio of two #rrggbb colours. */
export function contrastOf(a: string, b: string): number {
  const [x, y] = [relLuminance(a), relLuminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const tokenOf = (name: string) => {
  const t = COLOR_TOKENS.find((c) => c.name === name);
  if (t === undefined) throw new Error(`no token ${name}`);
  return t;
};
/**
 * The schemes a link colour may be used in: each where it reaches LINK_CONTRAST_MIN against both
 * the page's ground (the body, where its links stand) and its surface, with the tokens' own values.
 */
export function linkSchemes(colour: string): { light: boolean; dark: boolean } {
  const ok = (scheme: "light" | "dark") => ["ground", "surface"].every((n) => contrastOf(colour, tokenOf(n)[scheme]) >= LINK_CONTRAST_MIN);
  return { light: ok("light"), dark: ok("dark") };
}

/**
 * The rules of that stylesheet, written from its address alone: the logo's rules with a logo, and
 * with a colour the links' colour, only inside each colour scheme where it is readable on the
 * page's ground and surface (linkSchemes); a scheme where it is not keeps the default link colour.
 */
export function brandCss(file: string): string | null {
  const m = /^(?:(logo)|logo-([0-9a-f]{6})|([0-9a-f]{6}))\.css$/.exec(file);
  if (m === null) return null;
  const hex = m[2] ?? m[3];
  let css = m[1] !== undefined || m[2] !== undefined ? BRAND_LOGO_CSS : "";
  if (hex !== undefined) {
    const colour = `#${hex}`;
    const at = linkSchemes(colour);
    if (at.light) css += `@media not all and (prefers-color-scheme: dark) { :root { --accent-text: ${colour}; } }\n`;
    if (at.dark) css += `@media (prefers-color-scheme: dark) { :root { --accent-text: ${colour}; } }\n`;
  }
  return css;
}

// ---- The link ----

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Where the logo leads, as stored: an https address with a real host name (two labels or more of
 * letters, digits and inner hyphens, the last with a letter, so no IP address and no bare name),
 * no user name or password, no port, at most BRAND_LINK_MAX characters as given and once
 * normalised (the host lowercased, as the address parser writes it). Null for anything else.
 */
export function normaliseLink(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  if (t.length === 0 || t.length > BRAND_LINK_MAX || !/^[\x21-\x7e]+$/.test(t)) return null;
  if (t.slice(0, 8).toLowerCase() !== "https://") return null;
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username !== "" || u.password !== "" || u.port !== "") return null;
  const labels = u.hostname.split(".");
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l)) || !/[a-z]/.test(labels[labels.length - 1])) return null;
  // The address as given must not have carried an `@` before its host (credentials the parser dropped).
  const authority = t.slice(8).split(/[/?#]/)[0];
  if (authority.includes("@") || authority.includes(":")) return null;
  const out = u.href;
  return out.length <= BRAND_LINK_MAX ? out : null;
}

// ---- The dashboard's requests ----

/** Where the Settings page reads and changes the brand, sends, shows and removes the logo, and sets the own stamp. */
export const BRAND_PATH = "/api/v1/workspace/brand";
export const BRAND_LOGO_PATH = "/api/v1/workspace/brand/logo";
export const BRAND_STAMP_PATH = "/api/v1/workspace/brand/stamp";

/** Changes of the link and the colour, and sends and removals of the logo, counted per workspace (workspaceKey). */
export const LIMITS_BRAND = {
  change: { bucket: "brand", windowMs: 3_600_000, most: 30 },
  logo: { bucket: "brand_logo", windowMs: 3_600_000, most: 20 },
  // The own stamp's card saves at every change of its two choices, so it counts in a bucket of its own.
  stamp: { bucket: "brand_stamp", windowMs: 3_600_000, most: 60 },
} as const satisfies Record<string, Limit>;

/** The longest body PUT /api/v1/workspace/brand reads, in bytes. */
export const BRAND_BODY_MAX = 4096;
const NEEDS_BODY = 'the body must be a JSON object with exactly the fields "link" (an https address, or null), "colour_mode" ("own" or "one") and "colour" (#rrggbb, or null)';

type Stored = {
  key: string | null;
  type: string | null;
  bytes: number | null;
  width: number | null;
  height: number | null;
  hash: string | null;
  link: string | null;
  mode: string | null;
  colour: string | null;
  /** The own stamp's choice and corner (migration 0033); both null on a database without it. */
  stamp: number | null;
  corner: string | null;
  /** The own stamp's shape (migration 0035), 'pill' or 'rectangle'; null on a database without it. */
  shape: string | null;
};
/**
 * `stampReady` false: a database migration 0033 has not reached, which cannot store the own stamp
 * yet. `shapeReady` false: one 0035 has not reached, which stores no shape (every stamp a pill).
 */
type Own = { stored: Stored; rule: BrandRule; stampReady: boolean; shapeReady: boolean };

const STORED_SQL =
  "workspace.brand_logo_key AS key, workspace.brand_logo_type AS type, workspace.brand_logo_bytes AS bytes, workspace.brand_logo_width AS width, workspace.brand_logo_height AS height," +
  " workspace.brand_logo_hash AS hash, workspace.brand_link AS link, workspace.brand_color_mode AS mode, workspace.brand_color AS colour";
const STAMP_STORED_SQL = "workspace.brand_stamp AS stamp, workspace.brand_stamp_corner AS corner";
const SHAPE_STORED_SQL = "workspace.brand_stamp_shape AS shape";

/**
 * The caller's own workspace's brand and, with billing on, its billing row: one call. "before" on
 * a database migration 0032 has not reached: there is no brand to read or keep yet. On one 0033
 * has not reached, the same call again without the own stamp's columns: the brand, and no stamp
 * that can be stored yet (`stampReady` false). On one 0035 has not reached, the same call without
 * the shape: the stamp, always a pill (`shapeReady` false).
 */
async function ownOf(deps: Deps, workspaceId: string): Promise<Own | null | "before"> {
  const billing = billingConfigured(deps.config);
  // With billing, the workspace's own trial end too (migration 0044), and on a database before it the text of before (trialEndToo, below).
  let withEnd: WithEnd = true;
  const sqlOf = (columns: string) => (billing ? `SELECT ${columns}, ${billingColumnsSql(deps.config, withEnd)} FROM workspace WHERE workspace.id = ?` : `SELECT ${columns} FROM workspace WHERE workspace.id = ?`);
  type Row = Stored & Partial<BillingRow>;
  type Found = { row: Row | null; stampReady: boolean; shapeReady: boolean };
  const found = await trialEndToo<Found | "before">((w) => {
    withEnd = w;
    return beforeBrandToo<Found | "before">(
    () =>
      beforeStampToo<Found>(
        () =>
          beforeShapeToo<Found>(
            async () => ({ row: await deps.db.first<Row>(sqlOf(`${STORED_SQL}, ${STAMP_STORED_SQL}, ${SHAPE_STORED_SQL}`), [workspaceId]), stampReady: true, shapeReady: true }),
            async () => {
              const r = await deps.db.first<Row>(sqlOf(`${STORED_SQL}, ${STAMP_STORED_SQL}`), [workspaceId]);
              return { row: r === null ? null : { ...r, shape: null }, stampReady: true, shapeReady: false };
            },
          ),
        async () => {
          const r = await deps.db.first<Row>(sqlOf(STORED_SQL), [workspaceId]);
          return { row: r === null ? null : { ...r, stamp: null, corner: null, shape: null }, stampReady: false, shapeReady: false };
        },
      ),
    async () => "before",
    );
  });
  if (found === "before") return "before";
  if (found.row === null) return null;
  return { stored: found.row, rule: brandRuleOf(deps.config, billing ? (found.row as BillingRow) : null, deps.now()), stampReady: found.stampReady, shapeReady: found.shapeReady };
}

/**
 * The answer of every request: the stored brand (the logo as its type, size and a `version` the
 * page asks the logo again by, never its key), whether the workspace's plan shows it, and why
 * not (null exactly when `allowed`); and the own stamp: the stored choice (`stamp`), its corner,
 * its shape ("pill" or "rectangle"), and whether the pages show it now (`stamp_shown`, ownStampOf: the plan, a logo and the
 * choice). All of it is the session's own workspace's.
 */
function stateOf(s: Pick<Own, "stored" | "rule">) {
  const st = s.stored;
  const logo = st.key !== null && st.hash !== null ? { type: st.type, width: st.width, height: st.height, bytes: st.bytes, version: st.hash } : null;
  return {
    logo,
    link: st.link,
    colour_mode: st.mode === "one" ? "one" : "own",
    colour: st.colour,
    allowed: s.rule.allowed,
    locked: s.rule.lock,
    stamp: st.stamp === 1,
    corner: cornerOf(st.corner),
    shape: shapeOf(st.shape),
    stamp_shown: ownStampOf(s.rule, { hash: st.hash, stamp: st.stamp, corner: st.corner }) !== null,
  };
}

const noWorkspace = () => apiError(404, "not_found", "no such workspace");
/** A database migration 0032 has not reached: nothing can be stored yet. */
const notYet = () => apiError(503, "brand_unavailable", "this site's database has no room for a brand yet; its migrations must be applied first");
/** GET's answer on such a database: no brand, and not available yet. */
const NOT_YET_STATE = { logo: null, link: null, colour_mode: "own", colour: null, allowed: false, locked: "unavailable", stamp: false, corner: "br", shape: "pill", stamp_shown: false } as const;
/** A database migration 0033 has not reached: the own stamp cannot be stored yet. */
const stampNotYet = () => apiError(503, "stamp_unavailable", "this site's database has no room for an own stamp yet; its migrations must be applied first");
const NEEDS_STAMP_BODY = 'the body must be a JSON object with the fields "stamp" (true or false) and "corner" ("tl", "tr", "bl" or "br"), the field "shape" ("pill" or "rectangle") if it changes the shape, and no other';
const noLogoYet = () => apiError(409, "brand_no_logo", "this workspace has no logo yet; add one before it can be the stamp");

/** Deletes a logo's file the row no longer names; a failure leaves an uncounted orphan, logged with the workspace's id alone. */
async function dropFile(deps: Deps, key: string, workspaceId: string): Promise<void> {
  try {
    await deps.drafts.delete([key]);
  } catch {
    console.error(`brand: a logo's file of workspace ${workspaceId} could not be deleted; it is left as an orphan`);
  }
}
const notInPlan = () => apiError(409, "brand_not_in_plan", "this workspace's plan does not show a brand; Mythicshot Essentials does");
const tooOften = (retryAfter: number) => {
  const res = apiError(429, "rate_limited", "this workspace changed its brand too often in the last hour; try again later");
  res.headers.set("retry-after", String(retryAfter));
  return res;
};

/** The MIME type of a stored logo type. */
const MIME: Record<ImageType, string> = { png: "image/png", jpg: "image/jpeg" };

/** Opened on its own, a picture runs nothing: the policy of every picture the app serves itself (src/brand-routes.ts). */
const PICTURE_POLICY = "default-src 'none'; sandbox";

/** 32 hex characters of SHA-256 over the logo's bytes and 16 random bytes: new at every upload. */
async function logoName(data: Uint8Array): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const all = new Uint8Array(data.length + salt.length);
  all.set(data, 0);
  all.set(salt, data.length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", all));
  let hex = "";
  for (const b of digest.subarray(0, 16)) hex += b.toString(16).padStart(2, "0");
  return hex;
}

/** The store key of a logo: under the workspace's own id, named by its address's name. */
export const brandLogoKey = (workspaceId: string, name: string, type: ImageType) => `brand/${workspaceId.toLowerCase()}/${name}.${type}`;

/** The statement that clears the logo's six columns while they still name `key`. */
const clearLogo = (workspaceId: string, key: string) => ({
  sql: "UPDATE workspace SET brand_logo_key = NULL, brand_logo_type = NULL, brand_logo_bytes = NULL, brand_logo_width = NULL, brand_logo_height = NULL, brand_logo_hash = NULL WHERE id = ? AND brand_logo_key = ?",
  params: [workspaceId, key],
});

/** The answer to a viewer's request that finds no logo: the same for every name, with nothing in it. */
const noLogo = () => new Response(null, { status: 404, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } });

/** The headers of a logo answer, from the app alone: its type as read at upload, nosniff, a picture's policy. */
function logoHeaders(type: ImageType, extra: Record<string, string>): Record<string, string> {
  return {
    "content-type": MIME[type],
    "x-content-type-options": "nosniff",
    "content-security-policy": PICTURE_POLICY,
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
    "content-disposition": `inline; filename="logo.${type}"`,
    ...extra,
  };
}

/**
 * A viewer's request for a logo: GET /brand/logo/<name>.<png|jpg> (tour pages) or
 * GET /s/logo/<name>.<png|jpg> (image and clip pages). One database call for every name (a
 * malformed one is looked up as "", which finds nothing), then one store read for a logo found.
 */
async function serveLogo(deps: Deps, file: string, ifNoneMatch: string | null): Promise<Response> {
  const m = /^([0-9a-f]{32})\.(png|jpg)$/.exec(file);
  const asked = m === null ? "" : m[1];
  // On a database migration 0032 has not reached there is no logo: the same 404, with no second call.
  // A database migration 0044 has not reached has no trial end of its own: the same again without it (trialEndToo).
  const row = await beforeBrandToo(
    () =>
      trialEndToo((withEnd) =>
        deps.db.first<{ key: string; type: string; bytes: number }>(
          `SELECT workspace.brand_logo_key AS key, workspace.brand_logo_type AS type, workspace.brand_logo_bytes AS bytes FROM workspace
      WHERE workspace.brand_logo_hash = ? AND workspace.brand_logo_key IS NOT NULL AND ${brandAllowedSql(deps.config, { now: deps.now(), withEnd })} = 1 AND ${noDisabledAccount("workspace.id")}${linksUpSql(deps.config, "workspace.id", deps.now(), withEnd)}`,
          [asked],
        ),
      ),
    async () => null,
  );
  if (m === null || row === null || row.type !== m[2]) return noLogo();
  const type = row.type as ImageType;
  const etag = `"${asked}"`;
  const headers = logoHeaders(type, { "cache-control": "no-cache", etag });
  // The file is looked for before any 304: a row that still names a file that is gone (a delete
  // whose file went and whose row did not, which the removal's order never leaves) is the 404.
  const stored = await deps.drafts.get(row.key);
  if (stored === null || stored.size !== row.bytes) {
    await stored?.body.cancel().catch(() => {});
    return noLogo();
  }
  if (matchesEtag(ifNoneMatch, etag)) {
    await stored.body.cancel().catch(() => {});
    return new Response(null, { status: 304, headers });
  }
  return new Response(stored.body, { status: 200, headers: { ...headers, "content-length": String(stored.size) } });
}

export function workspaceBrandRoutes(app: Hono, deps: Deps): void {
  /** GET /api/v1/workspace/brand: the brand of the session's own workspace. A session alone. */
  app.get(BRAND_PATH, async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    const s = await ownOf(deps, auth.workspaceId);
    if (s === null) return noWorkspace();
    if (s === "before") return json(200, NOT_YET_STATE);
    return json(200, stateOf(s));
  });

  /**
   * PUT /api/v1/workspace/brand {"link", "colour_mode", "colour"}: where the logo leads and the
   * colour choice of the session's own workspace. A session alone, from the site's own page,
   * counted per workspace. Refused for a workspace whose plan does not show a brand. One audit
   * row, ids only, when a stored value changed. The refusals that change nothing come first.
   */
  app.put(BRAND_PATH, async (c) => {
    const req = c.req.raw;
    const auth = await requireAuth(req, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    if (auth.session === undefined) return json(401, { error: "unauthorized" });
    // A link may be 2,000 printable ASCII characters long, and each takes at most two as JSON (a backslash or a quote): room for that and the other two fields.
    const body = await ownJsonBody(req, deps, NEEDS_BODY, undefined, BRAND_BODY_MAX);
    if (body instanceof Response) return body;
    const keys = Object.keys(body).sort();
    if (keys.join(",") !== "colour,colour_mode,link") return apiError(400, "bad_request", NEEDS_BODY);
    let link: string | null = null;
    if (body.link !== null && body.link !== "") {
      if (typeof body.link !== "string") return apiError(400, "bad_link", "link must be an https address of at most 2000 characters with a real host name and no sign-in details, or null");
      link = normaliseLink(body.link);
      if (link === null) return apiError(400, "bad_link", "link must be an https address of at most 2000 characters with a real host name and no sign-in details, or null");
    }
    if (body.colour_mode !== "own" && body.colour_mode !== "one") return apiError(400, "bad_request", NEEDS_BODY);
    const mode = body.colour_mode;
    let colour: string | null = null;
    if (body.colour !== null) {
      if (typeof body.colour !== "string" || !/^#[0-9a-fA-F]{6}$/.test(body.colour)) return apiError(400, "bad_colour", "colour must be #rrggbb, or null");
      colour = body.colour.toLowerCase();
    }
    if (mode === "one" && colour === null) return apiError(400, "bad_colour", 'colour_mode "one" needs a colour, #rrggbb');
    const s = await ownOf(deps, auth.workspaceId);
    if (s === null) return noWorkspace();
    if (s === "before") return notYet();
    if (!s.rule.allowed) return notInPlan();
    const limit = await hitLimit(deps, LIMITS_BRAND.change, await workspaceKey(auth.workspaceId));
    if (limit.over) return tooOften(limit.retryAfterSeconds);
    const st = s.stored;
    if (st.link !== link || (st.mode ?? "own") !== mode || st.colour !== colour) {
      try {
        await deps.db.batch([
          {
            sql: "UPDATE workspace SET brand_link = ?, brand_color_mode = ?, brand_color = ? WHERE id = ? AND (brand_link IS NOT ? OR coalesce(brand_color_mode, 'own') IS NOT ? OR brand_color IS NOT ?)",
            params: [link, mode, colour, auth.workspaceId, link, mode, colour],
          },
          auditStatement(deps, { event: "brand_changed", userId: auth.session.userId, workspaceId: auth.workspaceId }, { onlyAfterOneChange: true }),
        ]);
      } catch (err) {
        // Another request set the same values meanwhile: nothing changed here, and no row is written.
        if (!isNotNullViolation(err)) throw err;
      }
    }
    return json(200, stateOf({ stored: { ...st, link, mode, colour }, rule: s.rule }));
  });

  /**
   * PUT /api/v1/workspace/brand/stamp {"stamp": true|false, "corner": "tl"|"tr"|"bl"|"br",
   * "shape": "pill"|"rectangle"}: the own stamp's choice, corner and shape of the session's own
   * workspace; without "shape" (a page of before) the stored shape is kept. On a database migration
   * 0035 has not reached, "rectangle" is refused (503 stamp_unavailable) and "pill", the only shape
   * there, is taken. A session alone, from the
   * site's own page (origin and anti-forgery header), counted per workspace. Turning it on
   * ("stamp": true) is refused for a plan that does not show a brand (409 brand_not_in_plan) and
   * for a workspace without a logo (409 brand_no_logo); "stamp": false is never refused, for the
   * plan or the logo, as removing the logo never is. One audit row, ids only, when a stored value
   * changed. The refusals that change nothing come before the count.
   */
  app.put(BRAND_STAMP_PATH, async (c) => {
    const req = c.req.raw;
    const auth = await requireAuth(req, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    if (auth.session === undefined) return json(401, { error: "unauthorized" });
    const body = await ownJsonBody(req, deps, NEEDS_STAMP_BODY);
    if (body instanceof Response) return body;
    const keys = Object.keys(body).sort().join(",");
    if (
      (keys !== "corner,stamp" && keys !== "corner,shape,stamp") ||
      typeof body.stamp !== "boolean" ||
      typeof body.corner !== "string" ||
      !(STAMP_CORNERS as readonly string[]).includes(body.corner) ||
      ("shape" in body && (typeof body.shape !== "string" || !(STAMP_SHAPES as readonly string[]).includes(body.shape)))
    ) {
      return apiError(400, "bad_request", NEEDS_STAMP_BODY);
    }
    const on = body.stamp;
    // Stored as the migrations have it: 1 or null, the bottom right corner as null, the shape by its name.
    const stampValue = on ? 1 : null;
    const cornerValue = body.corner === "br" ? null : body.corner;
    const askedShape = "shape" in body ? (body.shape as StampShape) : null;
    const s = await ownOf(deps, auth.workspaceId);
    if (s === null) return noWorkspace();
    if (s === "before") return notYet();
    if (!s.stampReady) return stampNotYet();
    if (!s.shapeReady && askedShape === "rectangle") return stampNotYet();
    if (on && !s.rule.allowed) return notInPlan();
    if (on && s.stored.hash === null) return noLogoYet();
    const limit = await hitLimit(deps, LIMITS_BRAND.stamp, await workspaceKey(auth.workspaceId));
    if (limit.over) return tooOften(limit.retryAfterSeconds);
    const st = s.stored;
    // The shape is written only when asked for. Without one (a page of before) the statement neither
    // sets nor compares it, so a shape another request stores meanwhile is never written over; the
    // answer names the shape as read. On a database without 0035 none is stored.
    const writesShape = s.shapeReady && askedShape !== null;
    const shapeValue = writesShape ? askedShape : s.shapeReady ? st.shape : null;
    if (st.stamp !== stampValue || st.corner !== cornerValue || (writesShape && st.shape !== shapeValue)) {
      // Turned on only while a logo is still set: a removal meanwhile leaves the row as it was.
      const change = writesShape
        ? {
            sql: "UPDATE workspace SET brand_stamp = ?, brand_stamp_corner = ?, brand_stamp_shape = ? WHERE id = ? AND (brand_stamp IS NOT ? OR brand_stamp_corner IS NOT ? OR brand_stamp_shape IS NOT ?) AND (? IS NULL OR brand_logo_hash IS NOT NULL)",
            params: [stampValue, cornerValue, shapeValue, auth.workspaceId, stampValue, cornerValue, shapeValue, stampValue],
          }
        : {
            sql: "UPDATE workspace SET brand_stamp = ?, brand_stamp_corner = ? WHERE id = ? AND (brand_stamp IS NOT ? OR brand_stamp_corner IS NOT ?) AND (? IS NULL OR brand_logo_hash IS NOT NULL)",
            params: [stampValue, cornerValue, auth.workspaceId, stampValue, cornerValue, stampValue],
          };
      try {
        await deps.db.batch([
          change,
          auditStatement(deps, { event: "brand_stamp_changed", userId: auth.session.userId, workspaceId: auth.workspaceId }, { onlyAfterOneChange: true }),
        ]);
      } catch (err) {
        if (!isNotNullViolation(err)) throw err;
        // Nothing changed here: another request set the same values, or removed the logo, meanwhile.
        const again = await ownOf(deps, auth.workspaceId);
        if (again === null) return noWorkspace();
        if (again === "before") return notYet();
        if (on && !again.rule.allowed) return notInPlan();
        if (on && again.stored.hash === null) return noLogoYet();
        return json(200, stateOf(again));
      }
    }
    return json(200, stateOf({ stored: { ...st, stamp: stampValue, corner: cornerValue, shape: shapeValue }, rule: s.rule }));
  });

  /** GET /api/v1/workspace/brand/logo: the session's own workspace's logo, for the Settings page, whatever its plan. Never kept by a cache. */
  app.get(BRAND_LOGO_PATH, async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    const s = await ownOf(deps, auth.workspaceId);
    if (s === null) return noWorkspace();
    if (s === "before") return apiError(404, "not_found", "this workspace has no logo");
    const st = s.stored;
    if (st.key === null || (st.type !== "png" && st.type !== "jpg")) return apiError(404, "not_found", "this workspace has no logo");
    const stored = await deps.drafts.get(st.key);
    if (stored === null || stored.size !== st.bytes) {
      await stored?.body.cancel().catch(() => {});
      return apiError(404, "not_found", "this workspace has no logo");
    }
    return new Response(stored.body, { status: 200, headers: logoHeaders(st.type, { "cache-control": "private, no-store", "content-length": String(stored.size) }) });
  });

  /**
   * PUT /api/v1/workspace/brand/logo, the picture's bytes as the body: the session's own
   * workspace's logo, sent or replaced. A session alone, from the site's own page. Refused for a
   * plan without a brand, a read-only workspace, a body over 200,000 bytes, anything that is not a
   * PNG or JPG by its bytes or is over the pixel limits, and a logo that would take the workspace
   * over its storage allowance (the one it replaces is not counted twice). Stored in the private
   * store under a key the server chooses, then named on the row in one guarded statement with its
   * audit row; the logo it replaces is deleted after.
   */
  app.put(BRAND_LOGO_PATH, async (c) => {
    const req = c.req.raw;
    const auth = await requireAuth(req, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    if (auth.session === undefined) return json(401, { error: "unauthorized" });
    const s = await ownOf(deps, auth.workspaceId);
    if (s === null) {
      await req.body?.cancel().catch(() => {});
      return noWorkspace();
    }
    if (s === "before") {
      await req.body?.cancel().catch(() => {});
      return notYet();
    }
    if (!s.rule.allowed) {
      await req.body?.cancel().catch(() => {});
      return notInPlan();
    }
    const ended = await readOnlyRefusal(deps, auth.workspaceId);
    if (ended !== null) {
      await req.body?.cancel().catch(() => {});
      return ended;
    }
    const data = await readCapped(req, BRAND_LOGO_RULE.maxBytes);
    if (data === "too_large") return apiError(413, "too_large", `the picture is over ${BRAND_LOGO_RULE.maxBytes} bytes`);
    const checked = checkImage(data, { maxBytes: BRAND_LOGO_RULE.maxBytes, maxSide: BRAND_LOGO_RULE.maxWidth });
    if (!checked.ok) return apiError(400, "bad_image", `logo: ${checked.error}`);
    if (checked.info.height > BRAND_LOGO_RULE.maxHeight) return apiError(400, "bad_image", `logo: image is over ${BRAND_LOGO_RULE.maxHeight} pixels high`);
    const old = s.stored;
    const oldBytes = old.key === null ? 0 : (old.bytes ?? 0);
    const usage = await usageOf(deps, auth.workspaceId);
    if (usage.allowance !== null && usage.used - oldBytes + data.length > usage.allowance) return storageFull(usage, data.length, "logo");
    const limit = await hitLimit(deps, LIMITS_BRAND.logo, await workspaceKey(auth.workspaceId));
    if (limit.over) return tooOften(limit.retryAfterSeconds);

    const { type, width, height } = checked.info;
    const name = await logoName(data);
    const key = brandLogoKey(auth.workspaceId, name, type);
    await deps.drafts.put(key, data, { contentType: MIME[type], cacheControl: "no-store" });
    // Only while the row still names the logo read above, and only while the workspace has
    // room for this one in place of it (the same sum the usage answers).
    const setSql = `UPDATE workspace SET brand_logo_key = ?, brand_logo_type = ?, brand_logo_bytes = ?, brand_logo_width = ?, brand_logo_height = ?, brand_logo_hash = ?
                 WHERE id = ? AND brand_logo_key IS ?
                   AND (SELECT r.allowance IS NULL OR r.used - ? + ? <= r.allowance FROM (SELECT ${USED_SQL} AS used, ${allowanceOfSqlFor(deps)} AS allowance) r)`;
    const userId = auth.session.userId;
    const setBatch = (sql: string) =>
      deps.db.batch([
        { sql, params: [key, type, data.length, width, height, name, auth.workspaceId, old.key, oldBytes, data.length, auth.workspaceId, ...allowanceParams(deps, auth.workspaceId)] },
        auditStatement(deps, { event: "brand_logo_set", userId, workspaceId: auth.workspaceId }, { onlyAfterOneChange: true }),
      ]);
    try {
      // On a database migration 0034 has not reached, the same batch without the upload addresses in the sum (src/direct-record.ts).
      // And on one migration 0043 has not reached, without the pictures the web editor is storing (src/usage.ts).
      await withoutPendingToo(setSql, (sql) =>
        beforeDirectToo(
          () => setBatch(sql),
          () => setBatch(withoutDirectBytes(sql)),
        ),
      );
    } catch (err) {
      if (!isNotNullViolation(err)) {
        await deps.drafts.delete([key]).catch(() => {});
        throw err;
      }
      // Nothing was named: the new file goes, and the answer says why.
      await deps.drafts.delete([key]);
      const now = await usageOf(deps, auth.workspaceId);
      if (now.allowance !== null && now.used - oldBytes + data.length > now.allowance) return storageFull(now, data.length, "logo");
      return apiError(409, "brand_changed", "the logo was changed by another request meanwhile; ask again");
    }
    // The row names the new logo now: the old file is no address any more, and a failed delete leaves it
    // as an uncounted orphan, never an error for this answer.
    if (old.key !== null) await dropFile(deps, old.key, auth.workspaceId);
    return json(200, stateOf({ stored: { ...old, key, type, bytes: data.length, width, height, hash: name }, rule: s.rule }));
  });

  /**
   * DELETE /api/v1/workspace/brand/logo: removes the session's own workspace's logo, whatever its
   * plan (a removal is never refused for the plan, and it frees the room the logo held). The file
   * is deleted first, then the row stops naming it, with its audit row; from the file's deletion on,
   * its address finds nothing. Counted with the sends.
   */
  app.delete(BRAND_LOGO_PATH, async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    if (auth.session === undefined) return json(401, { error: "unauthorized" });
    const s = await ownOf(deps, auth.workspaceId);
    if (s === null) return noWorkspace();
    if (s === "before") return notYet();
    const old = s.stored;
    if (old.key === null) return json(200, stateOf(s));
    const limit = await hitLimit(deps, LIMITS_BRAND.logo, await workspaceKey(auth.workspaceId));
    if (limit.over) return tooOften(limit.retryAfterSeconds);
    // The row first, with its audit row: from then on the logo's address finds nothing. Then the
    // file, whose failed delete leaves an uncounted orphan, never a live address or an error.
    try {
      await deps.db.batch([clearLogo(auth.workspaceId, old.key), auditStatement(deps, { event: "brand_logo_removed", userId: auth.session.userId, workspaceId: auth.workspaceId }, { onlyAfterOneChange: true })]);
    } catch (err) {
      // Another request replaced or removed it meanwhile: the row names something else now, and
      // that request deletes the file it replaced.
      if (!isNotNullViolation(err)) throw err;
      const again = await ownOf(deps, auth.workspaceId);
      return again === null ? noWorkspace() : again === "before" ? notYet() : json(200, stateOf(again));
    }
    await dropFile(deps, old.key, auth.workspaceId);
    return json(200, stateOf({ stored: { ...old, key: null, type: null, bytes: null, width: null, height: null, hash: null }, rule: s.rule }));
  });

  // The logo for viewers, checked on every request (see the top of this file).
  app.get(BRAND_LOGO_TOURS_ROUTE, (c) => serveLogo(deps, c.req.param("file"), c.req.header("if-none-match") ?? null));
  app.get(BRAND_LOGO_MEDIA_ROUTE, (c) => serveLogo(deps, c.req.param("file"), c.req.header("if-none-match") ?? null));

  // An image or clip page's brand stylesheet: written from its address alone, no call.
  app.get(BRAND_CSS_ROUTE, (c) => {
    const css = brandCss(c.req.param("file"));
    if (css === null) return noLogo();
    return new Response(css, { status: 200, headers: { "content-type": "text/css; charset=utf-8", "cache-control": "public, max-age=86400", "x-content-type-options": "nosniff" } });
  });
}

/**
 * The statement and the store key an account's delete needs (src/account-removal.ts): the key of
 * the workspace's logo, read in the delete's own read of its last batch.
 */
export const BRAND_LOGO_KEY_SQL = "(SELECT workspace.brand_logo_key FROM workspace WHERE workspace.id = ?)";
