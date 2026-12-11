// "Your brand on shared pages" (src/workspace-brand.ts, Plan 15), on both targets: who shows a
// brand (the rule in SQL and in TypeScript, held together over every billing row); the Settings
// page's requests (session only, own workspace only, every refusal, one audit row per change,
// ids only, rate limits); the logo (PNG or JPG by its bytes, 200,000 bytes, the pixel limits, the
// storage allowance, the private store under a key the server chooses, removed and replaced at
// once); the logo for viewers (a check on every request, headers the app sets, unreachable at once
// after a removal, a replacement, a disabled account or a plan that does not show it); the pages
// (a tour's page and its data block, a tour with a logo of its own, one colour, an image page's
// header and stylesheet, the restricted pages, no call more, and the pages without a brand byte
// for byte as before); and a database migration 0032 has not reached. The migration itself is in
// test/node-migration-0032.test.ts; the Settings page in test/dash-settings.test.ts and
// test/node-dash-settings.test.ts.
import { describe, expect, it } from "vitest";
import { makeDeps, makeDepsBefore, seedAccount } from "#harness";
import { tourForServing } from "../src/access.ts";
import { newId, newLinkId } from "../src/auth.ts";
import { BILLING_COLUMNS_SQL, DAY, TRIAL_MS, type BillingRow } from "../src/billing-rules.ts";
import { isBeforeBrand } from "../src/brand-db.ts";
import { COLOR_TOKENS } from "../src/brand-tokens.ts";
import { SHARE_LOOKUP_CALLS, SHARE_PAGE_CSP, sharePageHtml, type ShareItem } from "../src/media-page.ts";
import { onlineItemFiles } from "../src/media.ts";
import { NOT_FOUND_HTML, contentSecurityPolicy, pageHtml, pageTour, type PageData } from "../src/page.ts";
import type { Config, Deps } from "../src/ports.ts";
import { restrictedPageHtml } from "../src/restricted.ts";
import { usageOf } from "../src/usage.ts";
import {
  BRAND_BY_PLAN,
  BRAND_LOGO_PATH,
  BRAND_LOGO_RULE,
  BRAND_PATH,
  LIMITS_BRAND,
  brandAllowedSql,
  BRAND_LABEL_MAX,
  BRAND_LOGO_CSS,
  brandCss,
  brandCssPath,
  brandLabel,
  brandOf,
  contrastOf,
  linkSchemes,
  brandRuleOf,
  brandSql,
  normaliseLink,
  shownSize,
  type Brand,
} from "../src/workspace-brand.ts";
import { fixtures, gif, jpeg, png, send, uploadTour, type Call, type Json } from "./bundle.ts";
import { BILLING_ALL, sessionOf, withBilling } from "./fake-stripe.ts";
import { AFTER_0043 } from "./migration-names.ts";

const SLOW = { timeout: 600_000 };
const T0 = Date.UTC(2026, 10, 30, 12);
const IMAGE_BASE = "https://images.example.net";
const DATA_BLOCK = /<script type="application\/json" id="tour">([\s\S]*?)<\/script>/;
const LINK = "https://www.example.com/start";
const PICTURE_POLICY = "default-src 'none'; sandbox";

type Account = { workspaceId: string; userId: string; token: string };
type Session = { headers: Record<string, string> };

async function site(opts: { billing?: boolean; config?: Partial<Config> } = {}) {
  const { deps } = await makeDeps(opts.config);
  deps.now = () => T0;
  if (opts.billing === true) withBilling(deps, BILLING_ALL);
  await seedAccount(deps, { admin: true });
  const a = await seedAccount(deps);
  const b = await seedAccount(deps);
  await deps.db.run("UPDATE workspace SET name = 'Cowfee' WHERE id = ?", [a.workspaceId]);
  await deps.db.run("UPDATE workspace SET name = 'Other <b>Co</b>' WHERE id = ?", [b.workspaceId]);
  return { deps, a, b, sa: await sessionOf(deps, a.userId), sb: await sessionOf(deps, b.userId) };
}

async function tourOf(deps: Deps, a: Account, manifest: Json = fixtures.v2 as Json): Promise<string> {
  const t = await uploadTour(deps, a.token, manifest);
  const r = await send(deps, "POST", `/api/v1/tours/${t.tour_id}/publish`, { token: a.token });
  if (r.status !== 200) throw new Error(`publish: ${r.status} ${r.text}`);
  return r.json.slug as string;
}

async function imageOf(deps: Deps, workspaceId: string): Promise<{ link: string; id: string }> {
  const id = newId("med");
  const link = newLinkId();
  const file = png(40, 30, 3000, 7);
  const claim = newId("med").slice(4);
  await deps.db.run(
    "INSERT INTO media (id, workspace_id, link_id, kind, content_type, bytes, parts, width, height, duration_ms, title, state, created_at, online_at) VALUES (?, ?, ?, 'image', 'image/png', ?, 1, 40, 30, NULL, 'Brand', 'online', ?, ?)",
    [id, workspaceId, link, file.length, T0 - 2, T0 - 1],
  );
  await deps.db.run("INSERT INTO media_object (media_id, claim, n, ext, bytes, claimed_at, stored_at, current) VALUES (?, ?, 0, NULL, ?, ?, ?, 1)", [id, claim, file.length, T0 - 2, T0 - 2]);
  await deps.drafts.put(`m/${id}/part-000.${claim}`, file, { contentType: "image/png", cacheControl: "no-store" });
  return { link, id };
}

const getBrand = (deps: Deps, s: Session) => send(deps, "GET", BRAND_PATH, { headers: s.headers });
const putBrand = (deps: Deps, s: Session, body: unknown, headers: Record<string, string> = {}) =>
  send(deps, "PUT", BRAND_PATH, { headers: { ...s.headers, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const putLogo = (deps: Deps, s: Session, bytes: Uint8Array, headers: Record<string, string> = {}) => send(deps, "PUT", BRAND_LOGO_PATH, { headers: { ...s.headers, "content-type": "application/octet-stream", ...headers }, body: bytes });
const deleteLogo = (deps: Deps, s: Session) => send(deps, "DELETE", BRAND_LOGO_PATH, { headers: s.headers });
const pageOf = (deps: Deps, slug: string, headers: Record<string, string> = {}) => send(deps, "GET", `/t/${slug}`, { headers });
const imagePage = (deps: Deps, link: string) => send(deps, "GET", `/i/${link}`);

function dataOf(r: Call): PageData {
  const m = DATA_BLOCK.exec(r.text);
  if (m === null) throw new Error("no data block");
  return JSON.parse(m[1]);
}

const rowOf = async (deps: Deps, ws: string) => (await deps.db.first<Record<string, unknown>>("SELECT brand_logo_key AS key, brand_logo_hash AS hash, brand_logo_bytes AS bytes, brand_link AS link, brand_color_mode AS mode, brand_color AS colour FROM workspace WHERE id = ?", [ws]))!;
const auditsOf = (deps: Deps) => deps.db.all<Json>("SELECT event, user_id, workspace_id, subject, detail FROM audit WHERE event LIKE 'brand%' ORDER BY at, id");

/** The workspace's standing, written as billing stores it (as test/credit.test.ts writes it). */
const STANDINGS: Record<string, { sql: string; params?: (string | number)[] }> = {
  trial: { sql: "UPDATE workspace SET billing_trial = 1 WHERE id = ?" },
  personal: { sql: "UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'active', subscription_period_end = ?, subscription_plan = NULL, subscription_plan_personal = 1 WHERE id = ?", params: [T0 + 30 * DAY] },
  monthly: { sql: "UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'active', subscription_period_end = ?, subscription_plan = 'monthly', subscription_plan_personal = NULL WHERE id = ?", params: [T0 + 30 * DAY] },
  yearly: { sql: "UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'active', subscription_period_end = ?, subscription_plan = 'yearly', subscription_plan_personal = NULL WHERE id = ?", params: [T0 + 300 * DAY] },
  trialing: { sql: "UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'trialing', subscription_period_end = ?, subscription_plan = 'monthly' WHERE id = ?", params: [T0 + 7 * DAY] },
  exempt: { sql: "UPDATE workspace SET billing_trial = 0 WHERE id = ?" },
  allowance: { sql: "UPDATE workspace SET billing_trial = 1, storage_allowance_bytes = 1000000000 WHERE id = ?" },
  lapsed: { sql: "UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'canceled', subscription_period_end = ?, subscription_ended_at = ?, subscription_plan = 'monthly' WHERE id = ?", params: [T0 - DAY, T0 - DAY] },
};

async function stand(deps: Deps, a: Account, standing: string): Promise<void> {
  await deps.db.run(
    "UPDATE workspace SET billing_trial = 1, storage_allowance_bytes = NULL, stripe_customer_id = NULL, stripe_subscription_id = NULL, subscription_status = NULL, subscription_period_end = NULL, subscription_ended_at = NULL, subscription_plan = NULL, subscription_plan_personal = NULL WHERE id = ?",
    [a.workspaceId],
  );
  await deps.db.run("UPDATE user SET is_admin = 0 WHERE id = ?", [a.userId]);
  if (standing === "admin") {
    await deps.db.run("UPDATE user SET is_admin = 1 WHERE id = ?", [a.userId]);
    return;
  }
  const s = STANDINGS[standing];
  await deps.db.run(s.sql, [...(s.params ?? []), a.workspaceId]);
}

/** The owner's table (Plan 15): whether each standing shows the brand, and why not. */
const TABLE: { standing: string; allowed: boolean; locked: "trial" | "personal" | "lapsed" | null }[] = [
  { standing: "trial", allowed: false, locked: "trial" },
  { standing: "personal", allowed: false, locked: "personal" },
  { standing: "monthly", allowed: true, locked: null },
  { standing: "yearly", allowed: true, locked: null },
  { standing: "trialing", allowed: true, locked: null },
  { standing: "exempt", allowed: true, locked: null },
  { standing: "admin", allowed: true, locked: null },
  { standing: "allowance", allowed: true, locked: null },
  { standing: "lapsed", allowed: false, locked: "lapsed" },
];

const STATE = (over: Partial<Json> = {}) => ({ logo: null, link: null, colour_mode: "own", colour: null, allowed: true, locked: null, stamp: false, corner: "br", shape: "pill", stamp_shown: false, ...over });

describe("the rule", () => {
  it("the plans that carry a brand are one table, Essentials and not Personal", () => {
    expect(BRAND_BY_PLAN).toEqual({ monthly: true, yearly: true, personal: false });
    expect(brandAllowedSql({}, null)).toBe("1");
    expect(brandAllowedSql({ billing: BILLING_ALL }, null)).toContain("IN ('personal')");
    for (const bad of ["?", "t.id", "'ws_x'", "t.workspace_id; DROP TABLE tour"]) expect(() => brandSql({}, bad, true, null), bad).toThrow();
    expect(brandSql({}, "t.workspace_id", false, null)).toBe("NULL");
    expect(brandSql({}, "t.workspace_id", true, null)).not.toMatch(/billing|subscription|stripe/);
  });

  it("the SQL the pages fold in and the rule the dashboard reads agree on every billing row", SLOW, async () => {
    const { deps } = await makeDeps();
    withBilling(deps, BILLING_ALL);
    const ids: string[] = [];
    const stmts: { sql: string; params: (string | number | null)[] }[] = [];
    let n = 0;
    for (const status of [null, "active", "trialing", "past_due", "canceled", "unpaid", "incomplete", "incomplete_expired"])
      for (const plan of [null, "monthly", "yearly", "personal"])
        for (const trial of [0, 1])
          for (const isAdmin of [false, true])
            for (const allowance of [null, 5000])
              for (const sub of [null, "sub_X"])
                for (const created of [T0, T0 - TRIAL_MS - DAY]) {
                  const id = "ws_" + (++n).toString(16).padStart(24, "0");
                  ids.push(id);
                  stmts.push({
                    sql: "INSERT INTO workspace (id, name, created_at, billing_trial, storage_allowance_bytes, stripe_subscription_id, subscription_status, subscription_period_end, subscription_ended_at, subscription_plan, subscription_plan_personal, brand_color_mode, brand_color) VALUES (?, 'W', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'one', '#0f766e')",
                    params: [id, created, trial, allowance, sub === null ? null : `${sub}_${n}`, status, T0 + DAY, status === "canceled" || status === "unpaid" ? T0 - DAY : null, plan === "personal" ? null : plan, plan === "personal" ? 1 : null],
                  });
                  if (isAdmin) {
                    const user = "usr_" + n.toString(16).padStart(24, "0");
                    stmts.push({ sql: "INSERT INTO user (id, workspace_id, email, created_at, is_admin) VALUES (?, ?, ?, 1, 1)", params: [user, id, `admin-${n}@example.com`] });
                    stmts.push({ sql: "INSERT INTO membership (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', 1)", params: [id, user] });
                  }
                }
    for (let i = 0; i < stmts.length; i += 100) await deps.db.batch(stmts.slice(i, i + 100));
    const sql = brandSql(deps.config, "m.workspace_id", true, null);
    const locks = new Map<string, number>();
    for (let i = 0; i < ids.length; i += 50) {
      const some = ids.slice(i, i + 50);
      const marks = some.map(() => "?").join(", ");
      const rows = await deps.db.all<BillingRow>(`SELECT ${BILLING_COLUMNS_SQL} FROM workspace WHERE workspace.id IN (${marks})`, some);
      const shown = new Map((await deps.db.all<{ id: string; brand: unknown }>(`SELECT m.workspace_id AS id, ${sql} AS brand FROM (SELECT id AS workspace_id FROM workspace WHERE id IN (${marks})) m`, some)).map((r) => [r.id, r.brand]));
      expect(rows.length).toBe(some.length);
      for (const row of rows) {
        const rule = brandRuleOf(deps.config, row, T0);
        expect(brandOf(shown.get(row.id)) !== null, JSON.stringify(row)).toBe(rule.allowed);
        expect(rule.allowed, JSON.stringify(row)).toBe(rule.lock === null);
        locks.set(String(rule.lock), (locks.get(String(rule.lock)) ?? 0) + 1);
      }
    }
    expect([...locks.keys()].sort()).toEqual(["lapsed", "null", "personal", "trial"]);
    for (const c of locks.values()) expect(c).toBeGreaterThan(0);
  });

  it("without billing every workspace shows its brand; with billing and no row, none", () => {
    expect(brandRuleOf({}, null, T0)).toEqual({ allowed: true, lock: null });
    expect(brandRuleOf({ billing: BILLING_ALL }, null, T0)).toEqual({ allowed: false, lock: "lapsed" });
  });
});

describe("the pieces", () => {
  it("the link: https with a real host name, no sign-in details, no port, at most 2,000 characters, normalised", () => {
    expect(normaliseLink(" https://WWW.Example.COM ")).toBe("https://www.example.com/");
    expect(normaliseLink("https://example.com/a?b=c#d")).toBe("https://example.com/a?b=c#d");
    expect(normaliseLink("HTTPS://example.co.uk/x")).toBe("https://example.co.uk/x");
    expect(normaliseLink("https://xn--bcher-kva.example/")).toBe("https://xn--bcher-kva.example/");
    expect(normaliseLink("https://a.example/" + "x".repeat(1982))).toHaveLength(2000);
    for (const bad of [
      "",
      "http://example.com/",
      "ftp://example.com/",
      "javascript:alert(1)",
      "//example.com/",
      "example.com",
      "https://localhost/",
      "https://192.168.1.10/",
      "https://10.0.0.1/",
      "https://[::1]/",
      "https://user:pass@example.com/",
      "https://user@example.com/",
      "https://example.com:8443/",
      "https://exa mple.com/",
      "https://example.com/é",
      "https://ex_ample.com/",
      "https://-example.com/",
      "https://example.123/",
      "https://a.example/" + "x".repeat(1983),
    ]) expect(normaliseLink(bad), bad).toBeNull();
  });

  it("brandOf takes only what brandSql writes: a whole logo, a stored link, a colour as #rrggbb", () => {
    const logo = { name: "a".repeat(32), type: "png", width: 300, height: 60 };
    const json = (o: unknown) => JSON.stringify(o);
    expect(brandOf(json({ logo: logo.name, type: "png", width: 300, height: 60, link: "https://www.example.com/", colour: "#0f766e" }))).toEqual({ logo, link: "https://www.example.com/", colour: "#0f766e", stamp: null });
    // A name in the value is never taken: nothing of a page names the workspace.
    expect(brandOf(json({ name: "Co", logo: logo.name, type: "png", width: 300, height: 60, link: null, colour: null }))).toEqual({ logo, link: null, colour: null, stamp: null });
    expect(brandSql({}, "t.workspace_id", true, null)).not.toMatch(/\bname\b/);
    expect(brandSql({ billing: BILLING_ALL }, "t.workspace_id", true, null)).not.toContain("workspace.name");
    // The logo's accessible name: the link's host name, at most 120 characters, else "Logo".
    expect(brandLabel({ link: "https://cowfee.com/about" })).toBe("cowfee.com");
    expect(brandLabel({ link: "https://WWW.Cowfee.com/" })).toBe("www.cowfee.com");
    expect(brandLabel({ link: null })).toBe("Logo");
    expect(brandLabel({ link: `https://${"a".repeat(60)}.${"b".repeat(60)}.example/` })).toHaveLength(BRAND_LABEL_MAX);
    expect(brandOf(json({ logo: logo.name, type: "gif", width: 300, height: 60, link: null, colour: null }))).toBeNull();
    expect(brandOf(json({ logo: logo.name, type: "png", width: 300, height: 60, link: "http://x.example/", colour: "red" }))).toEqual({ logo, link: null, colour: null, stamp: null });
    expect(brandOf(json({ logo: null, colour: "#0F766E" }))).toBeNull();
    for (const v of [null, undefined, 1, "", "not json", "[]", "{}"]) expect(brandOf(v), String(v)).toBeNull();
    expect(shownSize({ width: 300, height: 60 }, 24, 200)).toEqual({ width: 120, height: 24 });
    expect(shownSize({ width: 2000, height: 100 }, 24, 200)).toEqual({ width: 200, height: 10 });
    expect(shownSize({ width: 2048, height: 1 }, 24, 200)).toEqual({ width: 200, height: 1 });
  });

  it("an image page's stylesheet is written from its address alone: the logo's box with a logo, and the links' colour only in the schemes where it is readable", async () => {
    const LIGHT = (c: string) => `@media not all and (prefers-color-scheme: dark) { :root { --accent-text: ${c}; } }\n`;
    const DARK = (c: string) => `@media (prefers-color-scheme: dark) { :root { --accent-text: ${c}; } }\n`;
    expect(BRAND_LOGO_CSS).toBe(".top .brand { display: inline-flex; align-items: center; min-width: 0; }\n.top .brand img { display: block; max-width: 100%; height: auto; }\n");
    expect(brandCss("logo.css")).toBe(BRAND_LOGO_CSS);
    // The page's own tokens, as both schemes have them.
    const token = (n: string) => COLOR_TOKENS.find((t) => t.name === n)!;
    const passes = (c: string, scheme: "light" | "dark") => ["ground", "surface"].every((n) => contrastOf(c, token(n)[scheme]) >= 4.5);
    // Near-white: dark only. Near-black: light only. A mid teal: light only (3.3:1 on the dark ground). The brand's own purple: light only.
    const cases: [string, boolean, boolean][] = [["#fafafa", false, true], ["#050505", true, false], ["#0f766e", true, false], ["#6d4ae8", true, false], ["#f5b841", false, true]];
    for (const [c, light, dark] of cases) {
      expect([passes(c, "light"), passes(c, "dark")], c).toEqual([light, dark]);
      expect(linkSchemes(c), c).toEqual({ light, dark });
      const rules = (light ? LIGHT(c) : "") + (dark ? DARK(c) : "");
      expect(brandCss(`${c.slice(1)}.css`), c).toBe(rules);
      expect(brandCss(`logo-${c.slice(1)}.css`), c).toBe(BRAND_LOGO_CSS + rules);
    }
    // A colour readable in neither keeps the default link colour in both.
    expect(linkSchemes("#808080")).toEqual({ light: false, dark: false });
    expect(brandCss("808080.css")).toBe("");
    expect(contrastOf("#000000", "#ffffff")).toBeCloseTo(21, 5);
    // A brand with no logo never gets the logo's rule (the product's name keeps its look).
    expect(brandCssPath({ logo: null, link: null, colour: "#0f766e" })).toBe("/s/brand/0f766e.css");
    expect(brandCssPath({ logo: { name: "a".repeat(32), type: "png", width: 1, height: 1 }, link: null, colour: null })).toBe("/s/brand/logo.css");
    expect(brandCssPath({ logo: { name: "a".repeat(32), type: "png", width: 1, height: 1 }, link: null, colour: "#0f766e" })).toBe("/s/brand/logo-0f766e.css");
    for (const bad of ["0F766E.css", "0f766.css", "x.css", "0f766e.css;", "logo.js", "plain.css", "0f766e-logo.css", "logo-.css"]) expect(brandCss(bad), bad).toBeNull();
    const { deps } = await makeDeps();
    for (const [path, status] of [["/s/brand/logo.css", 200], ["/s/brand/0f766e.css", 200], ["/s/brand/logo-0f766e.css", 200], ["/s/brand/plain.css", 404], ["/s/brand/0F766E.css", 404], ["/s/brand/red.css", 404]] as const) {
      const r = await send(deps, "GET", path);
      expect([r.status, r.calls], path).toEqual([status, 0]);
      if (status === 200) expect(Object.fromEntries(r.headers.entries()), path).toMatchObject({ "content-type": "text/css; charset=utf-8", "x-content-type-options": "nosniff" });
    }
  });

  it("the fallback's own check takes the brand's columns by name on both runtimes, and nothing else", () => {
    for (const m of ["no such column: workspace.brand_logo_hash", "D1_ERROR: no such column: workspace.brand_color at offset 120: SQLITE_ERROR", "no such column: bw.brand_logo_bytes", "no such column: brand_link"]) {
      expect(isBeforeBrand(new Error(m)), m).toBe(true);
      expect(isBeforeBrand(new Error("D1_ERROR", { cause: new Error(m) })), m).toBe(true);
    }
    for (const m of ["no such column: workspace.brand_logo_hashx", "no such column: workspace.brand", "no such column: workspace.credit_line_off", "no such table: workspace"]) expect(isBeforeBrand(new Error(m)), m).toBe(false);
  });
});

describe("the Settings page's requests", () => {
  it("read and change the session's own workspace only, with one audit row of ids per change; refuse without a session, with a token, a wrong origin or anti-forgery value, and every body but the three fields", SLOW, async () => {
    const { deps, a, b, sa, sb } = await site();
    expect(await getBrand(deps, sa)).toMatchObject({ status: 200, json: STATE() });
    const good = { link: LINK, colour_mode: "one", colour: "#0F766E" };
    const refusals: [string, Call, number, string][] = [
      ["no session", await send(deps, "PUT", BRAND_PATH, { headers: { "content-type": "application/json", origin: sa.headers.origin }, body: JSON.stringify(good) }), 401, "unauthorized"],
      ["a token", await send(deps, "PUT", BRAND_PATH, { token: a.token, headers: { "content-type": "application/json" }, body: JSON.stringify(good) }), 401, "unauthorized"],
      ["no anti-forgery value", await putBrand(deps, sa, good, { "x-csrf-token": "" }), 403, "bad_csrf"],
      ["another session's anti-forgery value", await putBrand(deps, sa, good, { "x-csrf-token": sb.headers["x-csrf-token"] }), 403, "bad_csrf"],
      ["another origin", await putBrand(deps, sa, good, { origin: "https://elsewhere.example.org", "sec-fetch-site": "cross-site" }), 403, "bad_origin"],
      ["the other workspace named", await putBrand(deps, sa, { ...good, workspace_id: b.workspaceId }), 400, "bad_request"],
      ["a field missing", await putBrand(deps, sa, { link: LINK, colour_mode: "own" }), 400, "bad_request"],
      ["not an object", await putBrand(deps, sa, [good]), 400, "bad_request"],
      ["a link over http", await putBrand(deps, sa, { ...good, link: "http://www.example.com/" }), 400, "bad_link"],
      ["a link with credentials", await putBrand(deps, sa, { ...good, link: "https://me:pw@www.example.com/" }), 400, "bad_link"],
      ["a link to an address", await putBrand(deps, sa, { ...good, link: "https://127.0.0.1/" }), 400, "bad_link"],
      ["a link too long", await putBrand(deps, sa, { ...good, link: "https://a.example/" + "x".repeat(1983) }), 400, "bad_link"],
      ["a body over 4,096 bytes", await putBrand(deps, sa, { ...good, link: "https://a.example/" + "x".repeat(4100) }), 400, "bad_request"],
      ["a link not text", await putBrand(deps, sa, { ...good, link: 5 }), 400, "bad_link"],
      ["a colour mode unknown", await putBrand(deps, sa, { ...good, colour_mode: "all" }), 400, "bad_request"],
      ["a colour by name", await putBrand(deps, sa, { ...good, colour: "teal" }), 400, "bad_colour"],
      ["a colour of three digits", await putBrand(deps, sa, { ...good, colour: "#0f7" }), 400, "bad_colour"],
      ["one colour without a colour", await putBrand(deps, sa, { ...good, colour: null }), 400, "bad_colour"],
    ];
    for (const [what, r, status, error] of refusals) expect([r.status, r.json?.error], what).toEqual([status, error]);
    expect(await getBrand(deps, { headers: {} })).toMatchObject({ status: 401 });
    expect([await rowOf(deps, a.workspaceId), await rowOf(deps, b.workspaceId)].map((r) => [r.link, r.mode, r.colour])).toEqual([[null, null, null], [null, null, null]]);
    expect(await auditsOf(deps)).toEqual([]);

    const set = await putBrand(deps, sa, good);
    expect([set.status, set.json]).toEqual([200, STATE({ link: LINK, colour_mode: "one", colour: "#0f766e" })]);
    expect((await rowOf(deps, a.workspaceId)).colour).toBe("#0f766e");
    // B's is as it was, and B reads only its own.
    expect((await getBrand(deps, sb)).json).toEqual(STATE());
    // The same again writes no second row; a change does.
    expect((await putBrand(deps, sa, good)).status).toBe(200);
    expect(await auditsOf(deps)).toEqual([{ event: "brand_changed", user_id: a.userId, workspace_id: a.workspaceId, subject: null, detail: null }]);
    expect((await putBrand(deps, sa, { link: null, colour_mode: "own", colour: "#0f766e" })).json).toEqual(STATE({ colour: "#0f766e" }));
    expect((await auditsOf(deps)).length).toBe(2);
    // An empty link is no link.
    expect((await putBrand(deps, sa, { link: "", colour_mode: "own", colour: null })).json).toEqual(STATE());
  });

  it("are refused for a plan that does not show a brand, which keeps the brand it had; the read says why", SLOW, async () => {
    const { deps, a, sa } = await site({ billing: true });
    await stand(deps, a, "monthly");
    expect((await putBrand(deps, sa, { link: LINK, colour_mode: "one", colour: "#123456" })).status).toBe(200);
    for (const row of TABLE) {
      await stand(deps, a, row.standing);
      const state = await getBrand(deps, sa);
      expect(state.json, row.standing).toMatchObject({ link: LINK, colour_mode: "one", colour: "#123456", allowed: row.allowed, locked: row.locked });
      const r = await putBrand(deps, sa, { link: LINK, colour_mode: "one", colour: "#123456" });
      expect(r.status, row.standing).toBe(row.allowed ? 200 : 409);
      if (!row.allowed) expect(r.json.error).toBe("brand_not_in_plan");
      const l = await putLogo(deps, sa, png(300, 60, 2000));
      expect(l.status, row.standing).toBe(row.allowed ? 200 : 409);
    }
    expect((await rowOf(deps, a.workspaceId)).link).toBe(LINK);
  });

  it("count the changes per workspace and refuse past the hour's limit; a refusal that changes nothing counts nothing", SLOW, async () => {
    const { deps, a, b, sa, sb } = await site({ billing: true });
    const counted = async () => (await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM rate_counter WHERE bucket = ?", [LIMITS_BRAND.change.bucket]))!.n;
    await stand(deps, a, "trial");
    for (let i = 0; i < 3; i++) expect((await putBrand(deps, sa, { link: null, colour_mode: "own", colour: null })).json.error).toBe("brand_not_in_plan");
    expect(await counted()).toBe(0);
    await stand(deps, a, "exempt");
    for (let i = 0; i < LIMITS_BRAND.change.most; i++) {
      const r = await putBrand(deps, sa, { link: null, colour_mode: i % 2 === 0 ? "one" : "own", colour: "#000000" });
      expect(r.status, `${i} ${r.text}`).toBe(200);
    }
    const over = await putBrand(deps, sa, { link: null, colour_mode: "own", colour: null });
    expect([over.status, over.json.error]).toEqual([429, "rate_limited"]);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    // Another workspace's count is its own.
    await stand(deps, b, "exempt");
    expect((await putBrand(deps, sb, { link: null, colour_mode: "one", colour: "#000000" })).status).toBe(200);
  });
});

describe("the logo", () => {
  it("is a PNG or a JPG by its bytes, at most 200,000 bytes and the pixel limits, stored in the private store under a key the server chooses and counted toward the allowance", SLOW, async () => {
    const { deps, a, b, sa } = await site();
    const before = (await usageOf(deps, a.workspaceId)).used;
    const refused: [string, Uint8Array, number, string][] = [
      ["a GIF", gif(300, 60, 2000), 400, "bad_image"],
      ["text", new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'><script>1</script></svg>"), 400, "bad_image"],
      ["nothing", new Uint8Array(0), 400, "bad_image"],
      ["over 200,000 bytes", png(300, 60, BRAND_LOGO_RULE.maxBytes + 1), 413, "too_large"],
      ["over 2048 pixels wide", png(2049, 60, 2000), 400, "bad_image"],
      ["over 1024 pixels high", png(300, 1025, 2000), 400, "bad_image"],
    ];
    for (const [what, bytes, status, error] of refused) expect([(await putLogo(deps, sa, bytes)).status, (await putLogo(deps, sa, bytes)).json?.error], what).toEqual([status, error]);
    expect(await rowOf(deps, a.workspaceId)).toMatchObject({ key: null, hash: null });
    // Without a session, or with a token: refused, nothing stored.
    expect((await send(deps, "PUT", BRAND_LOGO_PATH, { token: a.token, body: png(300, 60, 2000) })).status).toBe(401);

    const ok = await putLogo(deps, sa, png(2048, 1024, BRAND_LOGO_RULE.maxBytes));
    expect(ok.status, ok.text).toBe(200);
    const row = await rowOf(deps, a.workspaceId);
    expect(row.key).toBe(`brand/${a.workspaceId}/${row.hash}.png`);
    expect(row.hash).toMatch(/^[0-9a-f]{32}$/);
    expect(ok.json).toEqual(STATE({ logo: { type: "png", width: 2048, height: 1024, bytes: BRAND_LOGO_RULE.maxBytes, version: row.hash } }));
    expect((await deps.drafts.get(row.key as string))?.size).toBe(BRAND_LOGO_RULE.maxBytes);
    expect(await deps.pub.get(row.key as string)).toBeNull();
    expect((await usageOf(deps, a.workspaceId)).used).toBe(before + BRAND_LOGO_RULE.maxBytes);
    expect((await usageOf(deps, a.workspaceId)).logos).toBe(BRAND_LOGO_RULE.maxBytes);
    expect((await usageOf(deps, b.workspaceId)).used).toBe(0);
    // The Settings page's own look at it, for the session alone.
    const own = await send(deps, "GET", BRAND_LOGO_PATH, { headers: sa.headers });
    expect([own.status, own.bytes.length, own.headers.get("content-type"), own.headers.get("cache-control"), own.headers.get("content-security-policy"), own.headers.get("x-content-type-options")]).toEqual([200, BRAND_LOGO_RULE.maxBytes, "image/png", "private, no-store", PICTURE_POLICY, "nosniff"]);
    expect((await send(deps, "GET", BRAND_LOGO_PATH, { headers: (await sessionOf(deps, b.userId)).headers })).status).toBe(404);
    expect((await send(deps, "GET", BRAND_LOGO_PATH, { token: a.token })).status).toBe(401);

    // Replaced by a JPG: a new name, the old file gone, counted once.
    const jpg = await putLogo(deps, sa, jpeg(400, 100, 5000));
    expect(jpg.status, jpg.text).toBe(200);
    const after = await rowOf(deps, a.workspaceId);
    expect(after.hash).not.toBe(row.hash);
    expect(after.key).toBe(`brand/${a.workspaceId}/${after.hash}.jpg`);
    expect(await deps.drafts.get(row.key as string)).toBeNull();
    expect((await usageOf(deps, a.workspaceId)).used).toBe(before + 5000);
    expect((await auditsOf(deps)).map((r) => [r.event, r.workspace_id, r.detail])).toEqual([["brand_logo_set", a.workspaceId, null], ["brand_logo_set", a.workspaceId, null]]);

    // Removed: the file goes first, then the row; the room is free again.
    const gone = await deleteLogo(deps, sa);
    expect([gone.status, gone.json]).toEqual([200, STATE()]);
    expect(await deps.drafts.get(after.key as string)).toBeNull();
    expect((await usageOf(deps, a.workspaceId)).used).toBe(before);
    // Written in the same millisecond here, so in no fixed order.
    expect((await auditsOf(deps)).map((r) => r.event).sort()).toEqual(["brand_logo_removed", "brand_logo_set", "brand_logo_set"]);
    // Removing nothing changes nothing.
    expect((await deleteLogo(deps, sa)).status).toBe(200);
    expect((await auditsOf(deps)).length).toBe(3);
  });

  it("is refused when it would take the workspace over its allowance, the logo it replaces counted once", SLOW, async () => {
    const { deps, a, sa } = await site();
    await deps.db.run("UPDATE workspace SET storage_allowance_bytes = 10000 WHERE id = ?", [a.workspaceId]);
    const full = await putLogo(deps, sa, png(300, 60, 10_001));
    expect([full.status, full.json.error, full.json.needed_bytes]).toEqual([413, "storage_full", 10_001]);
    expect(full.json.detail).toContain("this logo needs");
    expect((await putLogo(deps, sa, png(300, 60, 8000))).status).toBe(200);
    // 8,000 in place of 8,000 fits; 10,001 in place of it does not.
    expect((await putLogo(deps, sa, png(300, 60, 9000))).status).toBe(200);
    expect((await putLogo(deps, sa, png(300, 60, 10_001))).json.error).toBe("storage_full");
    expect((await rowOf(deps, a.workspaceId)).bytes).toBe(9000);
    // A refused logo leaves no file behind.
    const keys = await deps.db.first<{ key: string }>("SELECT brand_logo_key AS key FROM workspace WHERE id = ?", [a.workspaceId]);
    expect((await deps.drafts.get(keys!.key))?.size).toBe(9000);
  });

  it("counts sends and removals per workspace and refuses past the hour's limit", SLOW, async () => {
    const { deps, sa, sb } = await site();
    for (let i = 0; i < LIMITS_BRAND.logo.most; i++) expect((await putLogo(deps, sa, png(30, 6, 500 + i))).status, String(i)).toBe(200);
    expect((await putLogo(deps, sa, png(30, 6, 500))).json.error).toBe("rate_limited");
    expect((await deleteLogo(deps, sa)).json.error).toBe("rate_limited");
    expect((await putLogo(deps, sb, png(30, 6, 500))).status).toBe(200);
  });
});

describe("the logo for viewers", () => {
  it("answers only the name the workspace holds now, with the app's own headers, a check on every request and no-cache with an ETag; a removed or replaced logo is gone at once", SLOW, async () => {
    const { deps, a, b, sa } = await site();
    await putLogo(deps, sa, png(300, 60, 3000, 9));
    const { hash } = await rowOf(deps, a.workspaceId);
    for (const prefix of ["/brand/logo/", "/s/logo/"]) {
      const r = await send(deps, "GET", `${prefix}${hash}.png`);
      expect([r.status, r.bytes, r.calls], prefix).toEqual([200, png(300, 60, 3000, 9), 2]);
      expect(Object.fromEntries(r.headers.entries()), prefix).toEqual({
        "content-type": "image/png",
        "content-length": "3000",
        "x-content-type-options": "nosniff",
        "content-security-policy": PICTURE_POLICY,
        "referrer-policy": "no-referrer",
        "cross-origin-resource-policy": "same-origin",
        "content-disposition": 'inline; filename="logo.png"',
        "cache-control": "no-cache",
        etag: `"${hash}"`,
      });
      // The 304, after the check of the row and of the file, never before them.
      const again = await send(deps, "GET", `${prefix}${hash}.png`, { headers: { "if-none-match": `"${hash}"` } });
      expect([again.status, again.bytes.length, again.calls], prefix).toEqual([304, 0, 2]);
      // Every other name answers the same 404, for one call: a wrong extension, a malformed name, a made-up one.
      for (const name of [`${hash}.jpg`, `${hash}`, `${String(hash).toUpperCase()}.png`, `${"0".repeat(32)}.png`, "..%2F..%2Fsecret", "x"]) {
        const n = await send(deps, "GET", `${prefix}${name}`);
        expect([n.status, n.bytes.length, n.headers.get("cache-control"), n.calls], `${prefix}${name}`).toEqual([404, 0, "no-store", 1]);
      }
    }
    // Replaced: the old name finds nothing at the very next request, its validator included.
    await putLogo(deps, sa, png(300, 60, 3001, 1));
    const next = (await rowOf(deps, a.workspaceId)).hash;
    expect((await send(deps, "GET", `/brand/logo/${hash}.png`, { headers: { "if-none-match": `"${hash}"` } })).status).toBe(404);
    expect((await send(deps, "GET", `/brand/logo/${next}.png`)).status).toBe(200);
    // An account of the workspace disabled: gone at once; enabled again: back.
    await deps.db.run("UPDATE user SET status = 'disabled' WHERE id = ?", [a.userId]);
    expect((await send(deps, "GET", `/brand/logo/${next}.png`)).status).toBe(404);
    await deps.db.run("UPDATE user SET status = 'active' WHERE id = ?", [a.userId]);
    expect((await send(deps, "GET", `/brand/logo/${next}.png`)).status).toBe(200);
    // Another workspace's disabled account changes nothing here.
    await deps.db.run("UPDATE user SET status = 'disabled' WHERE id = ?", [b.userId]);
    expect((await send(deps, "GET", `/brand/logo/${next}.png`)).status).toBe(200);
    // Removed: gone at once.
    await deleteLogo(deps, sa);
    expect((await send(deps, "GET", `/brand/logo/${next}.png`)).status).toBe(404);
    expect((await send(deps, "GET", `/s/logo/${next}.png`)).status).toBe(404);
  });

  it("is not shown for a plan that does not show a brand, and is again when the plan does", SLOW, async () => {
    const { deps, a, sa } = await site({ billing: true });
    await stand(deps, a, "yearly");
    await putLogo(deps, sa, png(300, 60, 3000));
    const { hash } = await rowOf(deps, a.workspaceId);
    for (const row of TABLE) {
      await stand(deps, a, row.standing);
      expect((await send(deps, "GET", `/brand/logo/${hash}.png`)).status, row.standing).toBe(row.allowed ? 200 : 404);
    }
  });

  it("a stored logo whose file is missing answers the 404, never a broken image", SLOW, async () => {
    const { deps, a, sa } = await site();
    await putLogo(deps, sa, png(300, 60, 3000));
    const { hash, key } = await rowOf(deps, a.workspaceId);
    await deps.drafts.delete([key as string]);
    expect((await send(deps, "GET", `/brand/logo/${hash}.png`)).status).toBe(404);
    // Its own validator gets the 404 too, not a 304: the file is looked for before any 304.
    expect((await send(deps, "GET", `/brand/logo/${hash}.png`, { headers: { "if-none-match": `"${hash}"` } })).status).toBe(404);
  });
});

/** The keys put into and deleted from the private store, from now on; `hold` makes every put wait until `release`. */
function watchStore(deps: Deps) {
  const real = deps.drafts;
  const puts: string[] = [];
  const deleted: string[] = [];
  let gate: Promise<void> | null = null;
  let open = () => {};
  let failDeletes = false;
  deps.drafts = {
    put: async (k, b, m) => {
      puts.push(k);
      if (gate !== null) await gate;
      return real.put(k, b, m);
    },
    get: (k) => real.get(k),
    delete: async (k) => {
      if (failDeletes) throw new Error("store down");
      deleted.push(...k);
      return real.delete(k);
    },
  };
  return {
    puts,
    deleted,
    hold: () => (gate = new Promise((r) => (open = r))),
    release: () => {
      gate = null;
      open();
    },
    failDeletes: (on: boolean) => (failDeletes = on),
  };
}

describe("the logo's order and its races", () => {
  it("a removal clears the row first, then deletes the file; a failed delete is an uncounted orphan, never a live address or an error", SLOW, async () => {
    const { deps, a, sa } = await site();
    await putLogo(deps, sa, png(300, 60, 3000));
    const first = await rowOf(deps, a.workspaceId);
    const store = watchStore(deps);
    const log = console.error;
    const logged: string[] = [];
    console.error = (m: string) => logged.push(m);
    try {
      store.failDeletes(true);
      const gone = await deleteLogo(deps, sa);
      expect([gone.status, gone.json]).toEqual([200, STATE()]);
      // A replacement whose old file cannot be deleted is answered the same.
      store.failDeletes(false);
      await putLogo(deps, sa, png(300, 60, 3001));
      const second = await rowOf(deps, a.workspaceId);
      store.failDeletes(true);
      const replaced = await putLogo(deps, sa, png(300, 60, 3002));
      expect(replaced.status).toBe(200);
      store.failDeletes(false);
      // Both files are still stored, named by no row and counted by nothing; neither address answers.
      expect((await deps.drafts.get(first.key as string))?.size).toBe(3000);
      expect((await deps.drafts.get(second.key as string))?.size).toBe(3001);
      for (const h of [first.hash, second.hash]) expect((await send(deps, "GET", `/brand/logo/${h}.png`)).status).toBe(404);
      expect((await usageOf(deps, a.workspaceId)).logos).toBe(3002);
      expect((await auditsOf(deps)).map((x) => x.event).sort()).toEqual(["brand_logo_removed", "brand_logo_set", "brand_logo_set", "brand_logo_set"]);
    } finally {
      console.error = log;
    }
    // Logged with the workspace's id alone.
    expect(logged).toEqual([0, 1].map(() => `brand: a logo's file of workspace ${a.workspaceId} could not be deleted; it is left as an orphan`));
  });

  it("two sends at once: one is named, the other's new file is deleted, nothing is left unnamed", SLOW, async () => {
    const { deps, a, sa } = await site();
    const store = watchStore(deps);
    store.hold();
    const both = Promise.all([putLogo(deps, sa, png(300, 60, 4000)), putLogo(deps, sa, png(300, 60, 4001))]);
    for (let i = 0; i < 100 && store.puts.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    expect(store.puts).toHaveLength(2);
    store.release();
    const answers = await both;
    expect(answers.map((x) => x.status).sort()).toEqual([200, 409]);
    expect(answers.find((x) => x.status === 409)!.json.error).toBe("brand_changed");
    const row = await rowOf(deps, a.workspaceId);
    const lost = store.puts.find((k) => k !== row.key)!;
    expect(store.deleted).toEqual([lost]);
    expect(await deps.drafts.get(lost)).toBeNull();
    expect(await deps.drafts.get(row.key as string)).not.toBeNull();
    expect((await auditsOf(deps)).map((x) => x.event)).toEqual(["brand_logo_set"]);
  });

  it("a removal racing a send: whichever lands first, the row names a stored file or nothing, and no file it names is gone", SLOW, async () => {
    for (const order of ["delete first", "send first"] as const) {
      const { deps, a, sa } = await site();
      await putLogo(deps, sa, png(300, 60, 3000));
      const old = await rowOf(deps, a.workspaceId);
      const store = watchStore(deps);
      store.hold();
      const send1 = putLogo(deps, sa, png(300, 60, 5000));
      for (let i = 0; i < 100 && store.puts.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
      let del: Call;
      if (order === "delete first") {
        del = await deleteLogo(deps, sa);
        store.release();
      } else {
        store.release();
        await send1;
        del = await deleteLogo(deps, sa);
      }
      const put = await send1;
      const row = await rowOf(deps, a.workspaceId);
      if (order === "delete first") {
        // The removal cleared the row; the send then found it changed, and took its own file back.
        expect([del.status, put.status, put.json.error], order).toEqual([200, 409, "brand_changed"]);
        expect(row.key, order).toBeNull();
        expect(await deps.drafts.get(store.puts[0]), order).toBeNull();
      } else {
        // The send replaced the logo, the removal then removed the new one.
        expect([put.status, del.status, row.key], order).toEqual([200, 200, null]);
      }
      expect(await deps.drafts.get(old.key as string), order).toBeNull();
      expect((await usageOf(deps, a.workspaceId)).logos, order).toBe(0);
    }
  });

  it("a read-only workspace whose plan shows a brand may not send a logo, and may still remove one", SLOW, async () => {
    const { deps, a, sa } = await site({ billing: true });
    await stand(deps, a, "monthly");
    expect((await putLogo(deps, sa, png(300, 60, 3000))).status).toBe(200);
    // A live subscription not confirmed for too long is read-only (src/billing-rules.ts, isReadOnly).
    await deps.db.run("UPDATE workspace SET subscription_period_end = ? WHERE id = ?", [T0 - 10 * DAY, a.workspaceId]);
    const r = await putLogo(deps, sa, png(300, 60, 3001));
    expect([r.status, r.json.error]).toEqual([402, "subscription_ended"]);
    expect((await rowOf(deps, a.workspaceId)).bytes).toBe(3000);
    expect((await deleteLogo(deps, sa)).status).toBe(200);
  });
});

describe("the Settings page's requests on a database migration 0032 has not reached", () => {
  it("read as no brand, not available yet; every change is a plain 503 with the dashboard's error shape, never a missing column's 500", SLOW, async () => {
    const before = await makeDepsBefore((n) => n < "0032");
    const { deps } = before;
    deps.now = () => T0;
    await seedAccount(deps, { admin: true });
    const a = await seedAccount(deps);
    const sa = await sessionOf(deps, a.userId);
    expect(await getBrand(deps, sa)).toMatchObject({ status: 200, json: { logo: null, link: null, colour_mode: "own", colour: null, allowed: false, locked: "unavailable" } });
    for (const r of [await putBrand(deps, sa, { link: null, colour_mode: "own", colour: null }), await putLogo(deps, sa, png(300, 60, 3000)), await deleteLogo(deps, sa)]) {
      expect([r.status, r.json?.error, typeof r.json?.detail]).toEqual([503, "brand_unavailable", "string"]);
    }
    expect((await send(deps, "GET", BRAND_LOGO_PATH, { headers: sa.headers })).status).toBe(404);
    expect(await before.migrate()).toEqual(["0032_brand.sql", "0033_brand_stamp.sql", "0034_direct_put.sql", "0035_stamp_shape.sql", "0036_direct_checking.sql", "0037_jobs.sql", "0038_stamped.sql", "0039_recorded_click.sql", "0040_publish_reuse.sql", "0041_media_replace.sql", "0042_kept_version.sql", "0043_hidden_pictures.sql", ...AFTER_0043]);
    expect((await getBrand(deps, sa)).json.locked).toBe(null);
  });
});

describe("the pages", () => {
  it("a tour's page: the logo before the title in the data block, the link and the name; the colour in place of the tour's accent; one call, as before", SLOW, async () => {
    // With EMBEDDING=on, the policy of before the switch (test/embedding.test.ts has it off).
    const { deps, a, sa } = await site({ config: { embedding: true } });
    const slug = await tourOf(deps, a);
    const plain = await pageOf(deps, slug);
    expect(dataOf(plain).brand).toBeUndefined();
    const accent = dataOf(plain).tour.theme.accent;
    await putLogo(deps, sa, png(300, 60, 3000));
    const { hash } = await rowOf(deps, a.workspaceId);
    const logo = await pageOf(deps, slug);
    expect([logo.status, logo.calls]).toEqual([200, 1]);
    expect(dataOf(logo).brand).toEqual({ logo: `/brand/logo/${hash}.png`, width: 300, height: 60, label: "Logo" });
    expect(dataOf(logo).tour.theme.accent).toBe(accent);
    await putBrand(deps, sa, { link: LINK, colour_mode: "one", colour: "#0f766e" });
    const both = await pageOf(deps, slug);
    expect(dataOf(both).brand).toEqual({ logo: `/brand/logo/${hash}.png`, width: 300, height: 60, label: "www.example.com", link: LINK });
    expect(dataOf(both).tour.theme.accent).toBe("#0f766e");
    // The tour's stored theme is not changed.
    const stored = await deps.db.first<{ data: string }>("SELECT s.data FROM snapshot s JOIN tour t ON t.id = s.tour_id WHERE t.slug = ?", [slug]);
    expect(JSON.parse(stored!.data).theme.accent).toBe(accent);
    // No inline style or script: the page's markup is the page of before with its data block.
    expect(both.text.replace(DATA_BLOCK, "")).toBe(plain.text.replace(DATA_BLOCK, ""));
    expect(both.headers.get("content-security-policy")).toBe(contentSecurityPolicy(""));
    // The workspace's name (for an invited account, its username) reaches no public page.
    await deps.db.run("UPDATE workspace SET name = ? WHERE id = ?", ["zq-private-workspace-name", a.workspaceId]);
    const named = await pageOf(deps, slug);
    expect(named.text).not.toContain("zq-private-workspace-name");
    expect(JSON.stringify(dataOf(named))).not.toContain("zq-private-workspace-name");
    // Colour only: no logo in the header, the colour still.
    await deleteLogo(deps, sa);
    const colourOnly = await pageOf(deps, slug);
    expect(dataOf(colourOnly).brand).toBeUndefined();
    expect(dataOf(colourOnly).tour.theme.accent).toBe("#0f766e");
    // Nothing left: the page of before, byte for byte.
    await putBrand(deps, sa, { link: LINK, colour_mode: "own", colour: "#0f766e" });
    await deps.db.run("UPDATE workspace SET name = 'Cowfee' WHERE id = ?", [a.workspaceId]);
    const back = await pageOf(deps, slug);
    expect([back.text, back.headers.get("etag")]).toEqual([plain.text, plain.headers.get("etag")]);
  });

  it("a tour with a logo of its own keeps it alone; the colour still applies", SLOW, async () => {
    const { deps, a, sa } = await site();
    const slug = await tourOf(deps, a, fixtures.v3 as Json);
    await putLogo(deps, sa, png(300, 60, 3000));
    await putBrand(deps, sa, { link: LINK, colour_mode: "one", colour: "#abcdef" });
    const r = await pageOf(deps, slug);
    expect(dataOf(r).tour.cover?.logo).toMatch(/^p\/[0-9a-f]{32}\.png$/);
    expect(dataOf(r).brand).toBeUndefined();
    expect(dataOf(r).tour.theme.accent).toBe("#abcdef");
  });

  it("with an image base of another origin, a page with the logo takes 'self' for it, and only then", SLOW, async () => {
    // With EMBEDDING=on, as above.
    const { deps, a, sa } = await site({ config: { publicImageBase: IMAGE_BASE, embedding: true } });
    const slug = await tourOf(deps, a);
    expect((await pageOf(deps, slug)).headers.get("content-security-policy")).toBe(contentSecurityPolicy(IMAGE_BASE));
    await putLogo(deps, sa, png(300, 60, 3000));
    expect((await pageOf(deps, slug)).headers.get("content-security-policy")).toBe(contentSecurityPolicy(IMAGE_BASE, true));
  });

  it("a plan that does not show a brand: every page as without one, the brand kept", SLOW, async () => {
    const { deps, a, sa } = await site({ billing: true });
    await stand(deps, a, "monthly");
    const slug = await tourOf(deps, a);
    const { link } = await imageOf(deps, a.workspaceId);
    await putLogo(deps, sa, png(300, 60, 3000));
    await putBrand(deps, sa, { link: LINK, colour_mode: "one", colour: "#0f766e" });
    for (const row of TABLE) {
      await stand(deps, a, row.standing);
      const t = await pageOf(deps, slug);
      expect([dataOf(t).brand !== undefined, dataOf(t).tour.theme.accent === "#0f766e"], row.standing).toEqual([row.allowed, row.allowed]);
      expect(t.calls, row.standing).toBe(1);
      const i = await imagePage(deps, link);
      expect(i.text.includes("/s/logo/"), row.standing).toBe(row.allowed);
      expect(i.calls, row.standing).toBe(SHARE_LOOKUP_CALLS);
    }
  });

  it("an image page: the logo in the place of the product's name, the link, the stylesheet with the colour; the not-found page and link previews unchanged; no call more", SLOW, async () => {
    const { deps, a, sa } = await site({ config: { siteHost: "tours.example.com" } });
    const { link } = await imageOf(deps, a.workspaceId);
    const before = await imagePage(deps, link);
    expect(before.text).toContain('<header class="top"><span class="brand">Mythicshot</span>');
    await putLogo(deps, sa, png(300, 60, 3000));
    const { hash } = await rowOf(deps, a.workspaceId);
    const alone = await imagePage(deps, link);
    expect(alone.calls).toBe(SHARE_LOOKUP_CALLS);
    expect(alone.text).toContain(`<header class="top"><span class="brand"><img src="/s/logo/${hash}.png" alt="Logo" width="120" height="24"></span><span class="who">`);
    expect(alone.text).toContain('<link rel="stylesheet" href="/s/share.css">\n<link rel="stylesheet" href="/s/brand/logo.css">\n');
    await putBrand(deps, sa, { link: LINK, colour_mode: "one", colour: "#0f766e" });
    const linked = await imagePage(deps, link);
    expect(linked.text).toContain(`<header class="top"><a class="brand" href="${LINK}" target="_blank" rel="noopener noreferrer nofollow"><img src="/s/logo/${hash}.png" alt="www.example.com" width="120" height="24"></a><span class="who">`);
    expect(linked.text).toContain('<link rel="stylesheet" href="/s/brand/logo-0f766e.css">');
    expect(linked.headers.get("content-security-policy")).toBe(SHARE_PAGE_CSP);
    expect(linked.text).not.toMatch(/\sstyle\s*=|\son[a-z]+\s*=|<script(?! src="\/s\/share\.js")/i);
    // The link preview still names the item's own picture.
    const og = (t: string) => [...t.matchAll(/<meta property="og:image" content="([^"]*)">/g)].map((m) => m[1]);
    expect(og(linked.text)).toEqual(og(before.text));
    // Every other line of the page is as before.
    const strip = (t: string) => t.replace(/<header class="top">.*<\/header>/, "").replace(/<link rel="stylesheet" href="\/s\/brand\/[a-z0-9-]+\.css">\n/, "");
    expect(strip(linked.text)).toBe(strip(before.text));
    // An item that does not exist answers the one not-found page, with no brand.
    const missing = await imagePage(deps, "aaaaaaaaaaaaaaaaaaaa");
    expect(missing.status).toBe(404);
    expect(missing.text).not.toContain("/s/logo/");
    // The workspace's name reaches neither the page nor the logo's answer.
    await deps.db.run("UPDATE workspace SET name = ? WHERE id = ?", ["zq-private-workspace-name", a.workspaceId]);
    expect((await imagePage(deps, link)).text).not.toContain("zq-private-workspace-name");
    expect(new TextDecoder().decode((await send(deps, "GET", `/s/logo/${hash}.png`)).bytes)).not.toContain("zq-private-workspace-name");
    // A colour without a logo: the page of before, but for the one stylesheet of the links' colour; the product's name keeps its own look.
    await deleteLogo(deps, sa);
    const colourOnly = await imagePage(deps, link);
    expect(colourOnly.text.replace('<link rel="stylesheet" href="/s/brand/0f766e.css">\n', "")).toBe(before.text);
    // Nothing left: byte for byte as before.
    await putBrand(deps, sa, { link: null, colour_mode: "own", colour: null });
    await deps.db.run("UPDATE workspace SET name = 'Cowfee' WHERE id = ?", [a.workspaceId]);
    const back = await imagePage(deps, link);
    expect([back.text, back.headers.get("etag")]).toEqual([before.text, before.headers.get("etag")]);
  });

  it("an image page's header at 320 px: the logo's box may shrink and its picture with it, so a 200 px logo cannot widen the page", async () => {
    const { SHARE_CSS } = await import("../src/media-assets.ts");
    const decl = (css: string, selector: string) => {
      const m = new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{ ([^}]*) \\}`).exec(css);
      if (m === null) throw new Error(`no rule ${selector}`);
      return Object.fromEntries(m[1].split(/;\s*/).filter(Boolean).map((d) => [d.slice(0, d.indexOf(":")).trim(), d.slice(d.indexOf(":") + 1).trim()]));
    };
    const box = decl(BRAND_LOGO_CSS, ".top .brand");
    const img = decl(BRAND_LOGO_CSS, ".top .brand img");
    expect([box["min-width"], img["max-width"], img.height]).toEqual(["0", "100%", "auto"]);
    // The header row: 18 px of padding a side, a 10 px gap, and "Shared image" at 14 px (about 0.62 em a letter).
    const top = decl(SHARE_CSS, ".top");
    expect([top.padding, top.gap]).toEqual(["12px 18px", "10px"]);
    const who = Math.ceil("Shared image".length * 14 * 0.62);
    const room = 320 - 2 * 18 - 10 - who;
    // The widest logo a page writes is SHARE_LOGO_SIZE.maxWidth; more than the room, so the box must give way, and does.
    expect(shownSize({ width: 2048, height: 60 }, 24, 200).width).toBe(200);
    expect(room).toBeLessThan(200);
    expect(room).toBeGreaterThan(64);
  });

  it("the restricted pages read the brand in their own one lookup and show it as the public pages do", SLOW, async () => {
    const { deps, a, sa } = await site();
    const slug = await tourOf(deps, a);
    const { link } = await imageOf(deps, a.workspaceId);
    await putLogo(deps, sa, png(300, 60, 3000));
    await putBrand(deps, sa, { link: LINK, colour_mode: "one", colour: "#0f766e" });
    const { hash } = await rowOf(deps, a.workspaceId);
    const served = await tourForServing(deps, { slug });
    const brand = brandOf(served!.brand) as Brand;
    expect(brand).toEqual({ logo: { name: hash, type: "png", width: 300, height: 60 }, link: LINK, colour: "#0f766e", stamp: null });
    const tour = pageTour(JSON.parse(served!.data!));
    const html = restrictedPageHtml(tour, slug, "mara@example.com", undefined, brand);
    const data = JSON.parse(DATA_BLOCK.exec(html)![1]) as PageData;
    expect(data.base).toBe(`/t/${slug}`);
    expect(data.brand).toEqual({ logo: `/brand/logo/${hash}.png`, width: 300, height: 60, label: "www.example.com", link: LINK });
    expect(html).not.toContain("Cowfee");
    expect(data.tour.theme.accent).toBe("#0f766e");
    expect(restrictedPageHtml(tour, slug, "mara@example.com").replace(DATA_BLOCK, "")).toBe(html.replace(DATA_BLOCK, ""));
    const item = await onlineItemFiles(deps, link);
    const page = sharePageHtml({ ...item!, link } as ShareItem, "", "mara@example.com", undefined, brandOf(item!.brand));
    expect(page).toContain(`<a class="brand" href="${LINK}" target="_blank" rel="noopener noreferrer nofollow"><img src="/s/logo/${hash}.png" alt="www.example.com" width="120" height="24"></a>`);
    expect(page).not.toContain("Cowfee");
    expect(page).toContain('<p class="dp-shared">Shared with you, mara@example.com');
  });

  it("the tour's not-found page knows nothing of a brand, and a page without one is the page of before", () => {
    expect(NOT_FOUND_HTML).not.toMatch(/brand|logo/);
    const tour = pageTour({ title: "T", spotlight_dim: null, theme: { card_style: "dark", accent: "#5dcaa5", hotspot: "pulse", progress_bar: true, backdrop: "auto", spotlight_soft: true }, zoom: { enabled: true, percent: 118 }, cover: null, cta: null, end: null, autoplay: { enabled: false, seconds: 5 }, chapters: [] });
    expect(pageHtml(tour, ".")).toBe(pageHtml(tour, ".", {}, undefined, null));
  });
});

describe("a database migration 0032 has not reached yet", () => {
  it("still serves every page as before the brand existed, uploads and usage still work; the migration then finds it as it was", SLOW, async () => {
    for (const billing of [false, true]) {
      const before = await makeDepsBefore((n) => n < "0032");
      const { deps } = before;
      deps.now = () => T0;
      if (billing) withBilling(deps, BILLING_ALL);
      await seedAccount(deps, { admin: true });
      const a = await seedAccount(deps);
      const what = billing ? "with billing" : "without billing";
      const slug = await tourOf(deps, a);
      const { link } = await imageOf(deps, a.workspaceId);
      const t = await pageOf(deps, slug);
      // With billing, one call more: that database has no trial end of its own either (migration 0044, trialEndToo).
      // The page's lookup reads a free plan at the request's clock (migration 0050), which names the trial's
      // end first, so the missing trial end is found by the first try and the one for 0044-0049 is skipped.
      expect([t.status, dataOf(t).brand, t.calls], what).toEqual([200, undefined, billing ? 3 : 2]);
      const i = await imagePage(deps, link);
      expect([i.status, i.text.includes('<span class="brand">Mythicshot</span>')], what).toEqual([200, true]);
      expect((await tourForServing(deps, { slug }))?.brand, what).toBeNull();
      expect((await usageOf(deps, a.workspaceId)).used, what).toBeGreaterThan(0);
      expect((await send(deps, "GET", `/brand/logo/${"0".repeat(32)}.png`)).status, what).toBe(404);
      expect(await before.migrate(), what).toEqual(["0032_brand.sql", "0033_brand_stamp.sql", "0034_direct_put.sql", "0035_stamp_shape.sql", "0036_direct_checking.sql", "0037_jobs.sql", "0038_stamped.sql", "0039_recorded_click.sql", "0040_publish_reuse.sql", "0041_media_replace.sql", "0042_kept_version.sql", "0043_hidden_pictures.sql", ...AFTER_0043]);
      const after = await pageOf(deps, slug);
      expect([after.status, after.calls, after.text], what).toEqual([200, 1, t.text]);
    }
  });
});
