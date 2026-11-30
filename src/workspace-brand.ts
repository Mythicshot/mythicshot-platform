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
import type { Hono } from "hono";
import { noDisabledAccount } from "./accounts.ts";
import { auditStatement } from "./audit.ts";
import { requireAuth } from "./auth.ts";
import { readOnlyRefusal } from "./billing.ts";
import {
  BILLING_COLUMNS_SQL,
  LAPSED_STATUSES,
  LIVE_STATUSES,
  PLANS,
  PLAN_SQL,
  WORKSPACE_IS_ADMIN_SQL,
  billingConfigured,
  standingOf,
  type BillingRow,
  type BillingSettings,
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
import { beforeBrandToo } from "./brand-db.ts";
import { USED_SQL, allowanceOfSqlFor, allowanceParams, storageFull, usageOf } from "./usage.ts";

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
export function brandAllowedSql(config: { billing?: BillingSettings | null }): string {
  if (!billingConfigured(config)) return "1";
  return (
    "(CASE" +
    // Subscribed (a live status wins over everything, as standingOf says): by the plan's line in BRAND_BY_PLAN; a plan not known is Essentials.
    ` WHEN workspace.subscription_status IN (${quoted([...LIVE_STATUSES])}) THEN CASE WHEN ${PLAN_SQL} IN (${quoted(NO_BRAND_PLANS)}) THEN 0 ELSE 1 END` +
    // Exempt: made while billing was off, or the admin's; or an allowance set by hand, never a subscription.
    ` WHEN workspace.billing_trial = 0 OR ${WORKSPACE_IS_ADMIN_SQL} THEN 1` +
    " WHEN workspace.storage_allowance_bytes IS NOT NULL AND workspace.stripe_subscription_id IS NULL THEN 1" +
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
};

/**
 * A scalar expression of the workspace `ws` (a column of the query, such as `t.workspace_id`,
 * never a value from a request) that takes no parameter: the brand as JSON text, read on the
 * workspace's own row in the same statement, or null when its plan does not allow a brand or it
 * has neither a logo nor one colour. `column` false (a database migration 0032 has not reached,
 * beforeBrandToo): NULL, so nothing is read.
 */
export function brandSql(config: { billing?: BillingSettings | null }, ws: string, column = true): string {
  if (!/^[a-z]{1,2}\.workspace_id$/.test(ws)) throw new Error("not a workspace column");
  if (!column) return "NULL";
  return (
    `(SELECT CASE WHEN ${brandAllowedSql(config)} = 1 AND (workspace.brand_logo_hash IS NOT NULL OR workspace.brand_color_mode = 'one')` +
    " THEN json_object('logo', workspace.brand_logo_hash, 'type', workspace.brand_logo_type, 'width', workspace.brand_logo_width, 'height', workspace.brand_logo_height," +
    " 'link', workspace.brand_link, 'colour', CASE WHEN workspace.brand_color_mode = 'one' THEN workspace.brand_color END)" +
    ` END FROM workspace WHERE workspace.id = ${ws})`
  );
}

export { beforeBrandToo, isBeforeBrand } from "./brand-db.ts";

const HASH = /^[0-9a-f]{32}$/;
const COLOUR = /^#[0-9a-f]{6}$/;
const isWhole = (v: unknown, lo: number, hi: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;

/**
 * brandSql's value read back field by field: null for no brand, for anything that is not the
 * JSON text brandSql writes, and for a brand with nothing to show. A logo is kept only whole
 * (its name, type and size), a link only as the server stores it, a colour only as #rrggbb.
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
  return { logo, link, colour };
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
export function brandCssPath(brand: Brand): string {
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

/** Where the Settings page reads and changes the brand, and sends, shows and removes the logo. */
export const BRAND_PATH = "/api/v1/workspace/brand";
export const BRAND_LOGO_PATH = "/api/v1/workspace/brand/logo";

/** Changes of the link and the colour, and sends and removals of the logo, counted per workspace (workspaceKey). */
export const LIMITS_BRAND = {
  change: { bucket: "brand", windowMs: 3_600_000, most: 30 },
  logo: { bucket: "brand_logo", windowMs: 3_600_000, most: 20 },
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
};
type Own = { stored: Stored; rule: BrandRule };

const STORED_SQL =
  "workspace.brand_logo_key AS key, workspace.brand_logo_type AS type, workspace.brand_logo_bytes AS bytes, workspace.brand_logo_width AS width, workspace.brand_logo_height AS height," +
  " workspace.brand_logo_hash AS hash, workspace.brand_link AS link, workspace.brand_color_mode AS mode, workspace.brand_color AS colour";

/**
 * The caller's own workspace's brand and, with billing on, its billing row: one call. "before" on
 * a database migration 0032 has not reached: there is no brand to read or keep yet.
 */
async function ownOf(deps: Deps, workspaceId: string): Promise<Own | null | "before"> {
  const billing = billingConfigured(deps.config);
  const sql = billing ? `SELECT ${STORED_SQL}, ${BILLING_COLUMNS_SQL} FROM workspace WHERE workspace.id = ?` : `SELECT ${STORED_SQL} FROM workspace WHERE workspace.id = ?`;
  const row = await beforeBrandToo<(Stored & Partial<BillingRow>) | null | "before">(() => deps.db.first<Stored & Partial<BillingRow>>(sql, [workspaceId]), async () => "before");
  if (row === "before") return "before";
  if (row === null) return null;
  return { stored: row, rule: brandRuleOf(deps.config, billing ? (row as BillingRow) : null, deps.now()) };
}

/**
 * The answer of every request: the stored brand (the logo as its type, size and a `version` the
 * page asks the logo again by, never its key), whether the workspace's plan shows it, and why
 * not (null exactly when `allowed`). All of it is the session's own workspace's.
 */
function stateOf(s: Own) {
  const st = s.stored;
  const logo = st.key !== null && st.hash !== null ? { type: st.type, width: st.width, height: st.height, bytes: st.bytes, version: st.hash } : null;
  return { logo, link: st.link, colour_mode: st.mode === "one" ? "one" : "own", colour: st.colour, allowed: s.rule.allowed, locked: s.rule.lock };
}

const noWorkspace = () => apiError(404, "not_found", "no such workspace");
/** A database migration 0032 has not reached: nothing can be stored yet. */
const notYet = () => apiError(503, "brand_unavailable", "this site's database has no room for a brand yet; its migrations must be applied first");
/** GET's answer on such a database: no brand, and not available yet. */
const NOT_YET_STATE = { logo: null, link: null, colour_mode: "own", colour: null, allowed: false, locked: "unavailable" } as const;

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
  const row = await beforeBrandToo(
    () =>
      deps.db.first<{ key: string; type: string; bytes: number }>(
    `SELECT workspace.brand_logo_key AS key, workspace.brand_logo_type AS type, workspace.brand_logo_bytes AS bytes FROM workspace
      WHERE workspace.brand_logo_hash = ? AND workspace.brand_logo_key IS NOT NULL AND ${brandAllowedSql(deps.config)} = 1 AND ${noDisabledAccount("workspace.id")}${linksUpSql(deps.config, "workspace.id", deps.now())}`,
    [asked],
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
    try {
      await deps.db.batch([
        {
          // Only while the row still names the logo read above, and only while the workspace has
          // room for this one in place of it (the same sum the usage answers).
          sql: `UPDATE workspace SET brand_logo_key = ?, brand_logo_type = ?, brand_logo_bytes = ?, brand_logo_width = ?, brand_logo_height = ?, brand_logo_hash = ?
                 WHERE id = ? AND brand_logo_key IS ?
                   AND (SELECT r.allowance IS NULL OR r.used - ? + ? <= r.allowance FROM (SELECT ${USED_SQL} AS used, ${allowanceOfSqlFor(deps)} AS allowance) r)`,
          params: [key, type, data.length, width, height, name, auth.workspaceId, old.key, oldBytes, data.length, auth.workspaceId, ...allowanceParams(deps, auth.workspaceId)],
        },
        auditStatement(deps, { event: "brand_logo_set", userId: auth.session.userId, workspaceId: auth.workspaceId }, { onlyAfterOneChange: true }),
      ]);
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
