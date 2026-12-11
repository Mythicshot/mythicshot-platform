// "Made with Mythicshot" and the trial stamp (src/credit.ts, src/stamp.ts), on both targets: who
// sees what, row by row of the owner's table, on a public tour's page and a shared image's page;
// that the public pages decide it in the lookups they already make (a site without billing makes
// no call more and never shows a stamp); that the stamp is gone on the very next view after a
// workspace subscribes (the caching); the wordmark's route and the pages' policies; and the
// Settings page's request for the workspace's switch, with every refusal and why it is locked. The restricted pages
// are in test/restricted.test.ts and test/media-access.test.ts; the migration in
// test/node-migration-0031.test.ts; the stamp's corner in test/player-layout.test.ts.
import { describe, expect, it } from "vitest";
import { makeDeps, makeDepsBefore, seedAccount } from "#harness";
import { tourForServing } from "../src/access.ts";
import { newId, newLinkId } from "../src/auth.ts";
import { MARK_SMALL_SVG, WORDMARK_DARK_PNG } from "../src/brand-assets.ts";
import { PICTURE_CSP } from "../src/brand-routes.ts";
import { BILLING_COLUMNS_SQL, DAY, TRIAL_MS, type BillingRow } from "../src/billing-rules.ts";
import { CREDIT_LINE_PATH, LIMITS_CREDIT, NO_CREDIT, creditLineSetting, creditOf, creditRuleOf, creditSql } from "../src/credit.ts";
import { SHARE_LOOKUP_CALLS, SHARE_PAGE_CSP, SHARE_STAMP_CSS, STAMP_CSS_PATH } from "../src/media-page.ts";
import { CREDIT_LINE, CREDIT_LINE_HTML, PAGE_CACHE, STAMPED_PAGE_CACHE, contentSecurityPolicy, type PageData } from "../src/page.ts";
import { PLAYER_CSS, PLAYER_JS } from "../src/player/assets.ts";
import type { Config, Deps } from "../src/ports.ts";
import { STAMP_CSS, STAMP_LABEL, STAMP_SITE, STAMP_WORDMARK_PATH, stampHtml } from "../src/stamp.ts";
import { fixtures, png, send, uploadTour, type Call, type Json } from "./bundle.ts";
import { BILLING_PATHS } from "../src/billing.ts";
import { BILLING_ALL, sessionOf, withBilling, checkoutBody } from "./fake-stripe.ts";
import { AFTER_0043 } from "./migration-names.ts";

const SLOW = { timeout: 600_000 };
const T0 = Date.UTC(2026, 10, 29, 12);
const IMAGE_BASE = "https://images.example.net";
const DATA_BLOCK = /<script type="application\/json" id="tour">([\s\S]*?)<\/script>/;
const MEDIA_LINE = `<footer class="foot">Made with <a href="https://mythicshot.com/" target="_blank" rel="noopener noreferrer">Mythicshot</a>, a screenshot and recording tool.</footer>`;

type Account = { workspaceId: string; userId: string; token: string };

async function site(opts: { billing?: boolean; config?: Partial<Config> } = {}) {
  const { deps } = await makeDeps(opts.config);
  deps.now = () => T0;
  if (opts.billing === true) withBilling(deps, BILLING_ALL);
  // The site's admin, whom a site needs before anyone may sign in; its own workspace is not used.
  await seedAccount(deps, { admin: true });
  const a = await seedAccount(deps);
  const b = await seedAccount(deps);
  return { deps, a, b };
}

/** A published public tour of this account's workspace: its slug. */
async function tourOf(deps: Deps, a: Account): Promise<string> {
  const t = await uploadTour(deps, a.token, fixtures.v2 as Json);
  const r = await send(deps, "POST", `/api/v1/tours/${t.tour_id}/publish`, { token: a.token });
  if (r.status !== 200) throw new Error(`publish: ${r.status} ${r.text}`);
  return r.json.slug as string;
}

/** An online public image of this workspace, as the API leaves one: its link id and its file. */
async function imageOf(deps: Deps, workspaceId: string): Promise<{ link: string; file: Uint8Array; id: string }> {
  const id = newId("med");
  const link = newLinkId();
  const file = png(40, 30, 3000, 7);
  const claim = newId("med").slice(4);
  await deps.db.run(
    "INSERT INTO media (id, workspace_id, link_id, kind, content_type, bytes, parts, width, height, duration_ms, title, state, created_at, online_at) VALUES (?, ?, ?, 'image', 'image/png', ?, 1, 40, 30, NULL, 'Credit', 'online', ?, ?)",
    [id, workspaceId, link, file.length, T0 - 2, T0 - 1],
  );
  await deps.db.run("INSERT INTO media_object (media_id, claim, n, ext, bytes, claimed_at, stored_at, current) VALUES (?, ?, 0, NULL, ?, ?, ?, 1)", [id, claim, file.length, T0 - 2, T0 - 2]);
  await deps.drafts.put(`m/${id}/part-000.${claim}`, file, { contentType: "image/png", cacheControl: "no-store" });
  return { link, file, id };
}

const pageOf = (deps: Deps, slug: string, headers: Record<string, string> = {}) => send(deps, "GET", `/t/${slug}`, { headers });
const imagePage = (deps: Deps, link: string, headers: Record<string, string> = {}) => send(deps, "GET", `/i/${link}`, { headers });

function dataOf(r: Call): PageData {
  const m = DATA_BLOCK.exec(r.text);
  if (m === null) throw new Error("no data block");
  return JSON.parse(m[1]);
}

/** What a tour page shows: the line, the stamp (the data block asks the player for it). */
const tourShows = (r: Call) => ({ line: r.text.includes(CREDIT_LINE_HTML), stamp: dataOf(r).stamp === true });
/** What an image page shows: the footer, the stamp (its markup and its stylesheet). */
function imageShows(r: Call) {
  const stamp = r.text.includes(stampHtml());
  expect(r.text.includes(`<link rel="stylesheet" href="${STAMP_CSS_PATH}">`)).toBe(stamp);
  expect(r.text.includes('<div class="ms-pic">')).toBe(stamp);
  return { line: r.text.includes(MEDIA_LINE), stamp };
}

/** The workspace's standing, written as billing stores it. */
const STANDINGS: Record<string, { sql: string; params?: (string | number)[] }> = {
  trial: { sql: "UPDATE workspace SET billing_trial = 1 WHERE id = ?" },
  personal: { sql: "UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'active', subscription_period_end = ?, subscription_plan = NULL, subscription_plan_personal = 1 WHERE id = ?", params: [T0 + 30 * DAY] },
  monthly: { sql: "UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'active', subscription_period_end = ?, subscription_plan = 'monthly', subscription_plan_personal = NULL WHERE id = ?", params: [T0 + 30 * DAY] },
  yearly: { sql: "UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'active', subscription_period_end = ?, subscription_plan = 'yearly', subscription_plan_personal = NULL WHERE id = ?", params: [T0 + 300 * DAY] },
  // Stripe's own trial is a live subscription: subscribed, no stamp.
  trialing: { sql: "UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'trialing', subscription_period_end = ?, subscription_plan = 'monthly' WHERE id = ?", params: [T0 + 7 * DAY] },
  exempt: { sql: "UPDATE workspace SET billing_trial = 0 WHERE id = ?" },
  allowance: { sql: "UPDATE workspace SET billing_trial = 1, storage_allowance_bytes = 1000000000 WHERE id = ?" },
  lapsed: { sql: "UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'canceled', subscription_period_end = ?, subscription_ended_at = ?, subscription_plan = 'monthly' WHERE id = ?", params: [T0 - DAY, T0 - DAY] },
};

async function stand(deps: Deps, a: Account, standing: string, hidden: boolean): Promise<void> {
  // Each standing from a clean billing row.
  await deps.db.run(
    "UPDATE workspace SET billing_trial = 1, storage_allowance_bytes = NULL, stripe_customer_id = NULL, stripe_subscription_id = NULL, subscription_status = NULL, subscription_period_end = NULL, subscription_ended_at = NULL, subscription_plan = NULL, subscription_plan_personal = NULL, credit_line_off = ? WHERE id = ?",
    [hidden ? 1 : null, a.workspaceId],
  );
  await deps.db.run("UPDATE user SET is_admin = 0 WHERE id = ?", [a.userId]);
  if (standing === "admin") {
    await deps.db.run("UPDATE user SET is_admin = 1 WHERE id = ?", [a.userId]);
    return;
  }
  const s = STANDINGS[standing];
  await deps.db.run(s.sql, [...(s.params ?? []), a.workspaceId]);
}

/** The owner's table: per standing, with the switch off and on, what both pages show. */
const TABLE: { standing: string; stamp: boolean; mayHide: boolean; locked: "trial" | "personal" | "lapsed" | null }[] = [
  { standing: "trial", stamp: true, mayHide: false, locked: "trial" },
  { standing: "personal", stamp: false, mayHide: false, locked: "personal" },
  { standing: "monthly", stamp: false, mayHide: true, locked: null },
  { standing: "yearly", stamp: false, mayHide: true, locked: null },
  { standing: "trialing", stamp: false, mayHide: true, locked: null },
  { standing: "exempt", stamp: false, mayHide: true, locked: null },
  { standing: "admin", stamp: false, mayHide: true, locked: null },
  { standing: "allowance", stamp: false, mayHide: true, locked: null },
  { standing: "lapsed", stamp: false, mayHide: false, locked: "lapsed" },
];

describe("the credit's pieces", () => {
  it("the site setting: off (any case, spaces around it) turns the line off, anything else leaves it on", () => {
    for (const v of ["off", "OFF", " Off ", "\toff\n"]) expect(creditLineSetting(v), JSON.stringify(v)).toBe(false);
    for (const v of [undefined, null, "", "on", "no", "false", "0", "of", "offf", 0, false, {}]) expect(creditLineSetting(v), JSON.stringify(v)).toBe(true);
  });

  it("creditOf: the stamp only with billing, the line unless the site or an allowed switch hides it", () => {
    const billing = { billing: BILLING_ALL };
    expect(creditOf(billing, 1)).toEqual({ line: true, stamp: true });
    expect(creditOf(billing, 2)).toEqual({ line: false, stamp: false });
    expect(creditOf(billing, 0)).toEqual({ line: true, stamp: false });
    expect(creditOf(billing, null)).toEqual({ line: true, stamp: false });
    expect(creditOf(billing, "1")).toEqual({ line: true, stamp: false });
    // No billing: never a stamp, whatever the value says.
    expect(creditOf({}, 1)).toEqual({ line: true, stamp: false });
    expect(creditOf({}, 3)).toEqual({ line: false, stamp: false });
    expect(creditOf({ creditLine: false }, 0)).toEqual({ line: false, stamp: false });
    expect(creditOf({ billing: BILLING_ALL, creditLine: false }, 1)).toEqual({ line: false, stamp: true });
    expect(NO_CREDIT).toEqual({ line: false, stamp: false });
    // The expression takes a workspace column of the query, never anything else.
    for (const bad of ["?", "t.id", "'ws_x'", "t.workspace_id; DROP TABLE tour", "tt.workspace_idx"]) expect(() => creditSql({}, bad, true, null), bad).toThrow();
    // Without billing and with the line off for the site, nothing is read at all.
    expect(creditSql({ creditLine: false }, "t.workspace_id", true, null)).toBe("0");
    expect(creditSql({}, "t.workspace_id", true, null)).not.toMatch(/billing|subscription|stripe/);
  });

  it("the stamp's mark is the brand's small mark, without its title, hidden from screen readers, with presentation attributes only", () => {
    const inline = MARK_SMALL_SVG.replace(/<title>[^<]*<\/title>\n?/, "").replace(' role="img"', ' class="ms-mark" width="16" height="16" aria-hidden="true" focusable="false"').replace(/>\n</g, "><").replace(/"\/>/g, '"/>').trim();
    const html = stampHtml();
    const mark = html.slice(html.indexOf("<svg"), html.indexOf("</svg>") + 6);
    expect(mark).toBe(inline.replace(/\n/g, ""));
    expect(html).not.toMatch(/\sstyle\s*=|\son[a-z]+\s*=|<script|<title/i);
    expect(html).toBe(
      `<div class="ms-trial"><a class="ms-stamp" href="${STAMP_SITE}" target="_blank" rel="noopener noreferrer" aria-label="${STAMP_LABEL}">${mark}<img class="ms-word" src="${STAMP_WORDMARK_PATH}" alt="" width="102" height="16"></a></div>`,
    );
    expect([STAMP_SITE, STAMP_LABEL, STAMP_WORDMARK_PATH]).toEqual(["https://mythicshot.com/", "Mythicshot (opens in a new tab)", "/brand/wordmark-dark.png"]);
    // The approved choices: bottom right, the solid chip, the mark alone below 375 px, never wider than a quarter.
    expect(STAMP_CSS).toContain("right: var(--ms-in); bottom: var(--ms-in);");
    expect(STAMP_CSS).toContain("background: rgba(22, 18, 28, 0.72);");
    expect(STAMP_CSS).toContain("max-width: 25cqw;");
    expect(STAMP_CSS).toContain("@container ms-pic (max-width: 375px) { .ms-stamp .ms-word { display: none; } }");
    expect(STAMP_CSS).not.toMatch(/url\(|@import|https?:/);
    // The player's stylesheet ends with the stamp's rules, and its script builds the same stamp.
    expect(PLAYER_CSS.endsWith(STAMP_CSS)).toBe(true);
    expect(PLAYER_CSS).toContain(".dp-shared + .dp-made { padding-top: 0; }");
    for (const s of [STAMP_LABEL, STAMP_WORDMARK_PATH, "ms-trial", "ms-tl", "ms-tr", "ms-bl", "ms-off", "ms-own", "ms-logo", "53.2,19.14 53.2,8.54 87.5,28.35 87.5,67.96 78.32,62.66"]) expect(PLAYER_JS, s).toContain(s);
    expect(SHARE_STAMP_CSS.endsWith(STAMP_CSS)).toBe(true);
  });

  it("the tour page's policy takes 'self' for the wordmark only on a stamped page with an image base of another origin", () => {
    const plain = (img: string) => `default-src 'none'; img-src ${img}; style-src 'self'; font-src 'self'; script-src 'self'; base-uri 'none'; form-action 'none'`;
    expect(contentSecurityPolicy("")).toBe(plain("'self'"));
    expect(contentSecurityPolicy("", true)).toBe(plain("'self'"));
    expect(contentSecurityPolicy(IMAGE_BASE)).toBe(plain(IMAGE_BASE));
    expect(contentSecurityPolicy(IMAGE_BASE, true)).toBe(plain(`${IMAGE_BASE} 'self'`));
    expect(contentSecurityPolicy("http://images.example.net")).toBe(plain("'none'"));
    // A base that cannot be used loads nothing, the wordmark included: 'none' stays 'none'.
    expect(contentSecurityPolicy("http://images.example.net", true)).toBe(plain("'none'"));
    expect(contentSecurityPolicy("not a url", true)).toBe(plain("'none'"));
  });
});

describe("who sees what", () => {
  it("on a site with billing: every row of the owner's table, with the switch off and on, on a tour's page and an image's page, in the lookups the pages already make", SLOW, async () => {
    const { deps, a } = await site({ billing: true });
    const slug = await tourOf(deps, a);
    const { link } = await imageOf(deps, a.workspaceId);
    for (const row of TABLE) {
      for (const hidden of [false, true]) {
        await stand(deps, a, row.standing, hidden);
        const want = { line: !(hidden && row.mayHide), stamp: row.stamp };
        const what = `${row.standing}, switch ${hidden ? "off" : "on"}`;
        const t = await pageOf(deps, slug);
        expect(t.status, what).toBe(200);
        expect(tourShows(t), `tour: ${what}`).toEqual(want);
        expect(t.calls, `tour: ${what}`).toBe(1);
        const i = await imagePage(deps, link);
        expect(i.status, what).toBe(200);
        expect(imageShows(i), `image: ${what}`).toEqual(want);
        expect(i.calls, `image: ${what}`).toBe(SHARE_LOOKUP_CALLS);
        // The switch is kept, whatever the standing does with it.
        expect((await deps.db.first<{ off: number | null }>("SELECT credit_line_off AS off FROM workspace WHERE id = ?", [a.workspaceId]))!.off, what).toBe(hidden ? 1 : null);
      }
    }
  });

  it("with CREDIT_LINE=off: no line on any page, the stamp as the table says", SLOW, async () => {
    const { deps, a } = await site({ billing: true, config: { creditLine: false } });
    const slug = await tourOf(deps, a);
    const { link } = await imageOf(deps, a.workspaceId);
    for (const row of TABLE) {
      await stand(deps, a, row.standing, false);
      expect(tourShows(await pageOf(deps, slug)), row.standing).toEqual({ line: false, stamp: row.stamp });
      const i = await imagePage(deps, link);
      expect(imageShows(i), row.standing).toEqual({ line: false, stamp: row.stamp });
      expect(i.text, row.standing).not.toContain("<footer");
    }
  });

  it("a site without billing: every workspace may switch the line off, never a stamp, and no call more than before", SLOW, async () => {
    const { deps, a, b } = await site();
    const slug = await tourOf(deps, a);
    const { link } = await imageOf(deps, a.workspaceId);
    // Even a row that would be a trial on a site with billing (billing_trial 1, no subscription).
    await deps.db.run("UPDATE workspace SET billing_trial = 1 WHERE id = ?", [a.workspaceId]);
    for (const hidden of [false, true]) {
      await deps.db.run("UPDATE workspace SET credit_line_off = ? WHERE id = ?", [hidden ? 1 : null, a.workspaceId]);
      const t = await pageOf(deps, slug);
      expect(tourShows(t)).toEqual({ line: !hidden, stamp: false });
      expect(t.calls).toBe(1);
      expect(t.headers.get("cache-control")).toBe(PAGE_CACHE);
      const i = await imagePage(deps, link);
      expect(imageShows(i)).toEqual({ line: !hidden, stamp: false });
      expect(i.calls).toBe(SHARE_LOOKUP_CALLS);
    }
    // Another workspace's switch changes nothing here.
    await deps.db.run("UPDATE workspace SET credit_line_off = NULL WHERE id = ?", [a.workspaceId]);
    await deps.db.run("UPDATE workspace SET credit_line_off = 1 WHERE id = ?", [b.workspaceId]);
    expect(tourShows(await pageOf(deps, slug))).toEqual({ line: true, stamp: false });
    expect(imageShows(await imagePage(deps, link))).toEqual({ line: true, stamp: false });
  });

  it("the SQL the pages fold in and the rule the dashboard reads agree on every billing row", SLOW, async () => {
    const { deps } = await makeDeps();
    withBilling(deps, BILLING_ALL);
    const ids: string[] = [];
    const stmts: { sql: string; params: (string | number | null)[] }[] = [];
    let n = 0;
    for (const status of [null, "active", "trialing", "past_due", "canceled", "unpaid", "incomplete", "incomplete_expired"])
      for (const plan of [null, "yearly", "personal"])
        for (const trial of [0, 1])
          for (const isAdmin of [false, true])
            for (const allowance of [null, 5000])
              for (const sub of [null, "sub_X"])
                for (const off of [null, 1])
                  for (const created of [T0, T0 - TRIAL_MS - DAY]) {
                    const id = "ws_" + (++n).toString(16).padStart(24, "0");
                    ids.push(id);
                    stmts.push({
                      sql: "INSERT INTO workspace (id, name, created_at, billing_trial, storage_allowance_bytes, stripe_subscription_id, subscription_status, subscription_period_end, subscription_ended_at, subscription_plan, subscription_plan_personal, credit_line_off) VALUES (?, 'W', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                      params: [id, created, trial, allowance, sub === null ? null : `${sub}_${n}`, status, T0 + DAY, status === "canceled" || status === "unpaid" ? T0 - DAY : null, plan === "personal" ? null : plan, plan === "personal" ? 1 : null, off],
                    });
                    if (isAdmin) {
                      const user = "usr_" + n.toString(16).padStart(24, "0");
                      stmts.push({ sql: "INSERT INTO user (id, workspace_id, email, created_at, is_admin) VALUES (?, ?, ?, 1, 1)", params: [user, id, `admin-${n}@example.com`] });
                      stmts.push({ sql: "INSERT INTO membership (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', 1)", params: [id, user] });
                    }
                  }
    for (let i = 0; i < stmts.length; i += 100) await deps.db.batch(stmts.slice(i, i + 100));
    const sql = creditSql(deps.config, "m.workspace_id", true, null);
    let stamps = 0;
    let hides = 0;
    const locks = new Map<string, number>();
    for (let i = 0; i < ids.length; i += 50) {
      const some = ids.slice(i, i + 50);
      const marks = `${some.map(() => "?").join(", ")}`;
      const rows = await deps.db.all<BillingRow & { off: number | null }>(`SELECT ${BILLING_COLUMNS_SQL}, workspace.credit_line_off AS off FROM workspace WHERE workspace.id IN (${marks})`, some);
      // The expression as the pages fold it in: over a column of the query naming the workspace.
      const credits = new Map(
        (await deps.db.all<{ id: string; credit: number }>(`SELECT m.workspace_id AS id, ${sql} AS credit FROM (SELECT id AS workspace_id FROM workspace WHERE id IN (${marks})) m`, some)).map((r) => [r.id, r.credit]),
      );
      expect([rows.length, credits.size]).toEqual([some.length, some.length]);
      for (const row of rows) {
        const rule = creditRuleOf(deps.config, row, T0);
        const shown = creditOf(deps.config, credits.get(row.id));
        expect({ stamp: shown.stamp, line: shown.line }, JSON.stringify(row)).toEqual({ stamp: rule.stamp, line: !(row.off === 1 && rule.mayHide) });
        // The lock the Settings page tells is the same rule: the stamp is the trial's, and only an unlocked switch hides the line.
        expect({ stamp: shown.stamp, hides: row.off === 1 && !shown.line }, JSON.stringify(row)).toEqual({ stamp: rule.lock === "trial", hides: row.off === 1 && rule.lock === null });
        expect(rule.mayHide, JSON.stringify(row)).toBe(rule.lock === null);
        locks.set(String(rule.lock), (locks.get(String(rule.lock)) ?? 0) + 1);
        if (rule.stamp) stamps++;
        if (row.off === 1 && rule.mayHide) hides++;
      }
    }
    expect(stamps).toBeGreaterThan(0);
    expect(hides).toBeGreaterThan(0);
    // Every lock, and no lock, comes out of the rows above.
    expect([...locks.keys()].sort()).toEqual(["lapsed", "null", "personal", "trial"]);
    for (const n of locks.values()) expect(n).toBeGreaterThan(0);
  });

  it("the rule's lock: none without billing, whatever the row; the strictest that shows what a page shows for no row", () => {
    expect(creditRuleOf({}, null, T0)).toEqual({ stamp: false, mayHide: true, lock: null });
    expect(creditRuleOf({ creditLine: false }, null, T0)).toEqual({ stamp: false, mayHide: true, lock: null });
    expect(creditRuleOf({ billing: BILLING_ALL }, null, T0)).toEqual({ stamp: false, mayHide: false, lock: "lapsed" });
    expect(creditOf({ billing: BILLING_ALL }, null)).toEqual({ line: true, stamp: false });
  });
});

describe("the stamp is gone on the very next view after the workspace subscribes", () => {
  it("a stamped tour page asks the cache again every time (no-cache with an ETag), and the view after subscribing is the page without it; every other tour page keeps its minute", SLOW, async () => {
    const { deps, a } = await site({ billing: true });
    const slug = await tourOf(deps, a);
    await stand(deps, a, "trial", false);
    const first = await pageOf(deps, slug);
    expect(tourShows(first)).toEqual({ line: true, stamp: true });
    expect(first.headers.get("cache-control")).toBe(STAMPED_PAGE_CACHE);
    expect(STAMPED_PAGE_CACHE).toBe("no-cache");
    const etag = first.headers.get("etag")!;
    // Nothing changed: the cheap 304, after the one lookup.
    const again = await pageOf(deps, slug, { "if-none-match": etag });
    expect([again.status, again.bytes.length, again.calls, again.headers.get("cache-control")]).toEqual([304, 0, 1, STAMPED_PAGE_CACHE]);
    // Subscribed: the same validator is no longer the page's.
    await stand(deps, a, "monthly", false);
    const after = await pageOf(deps, slug, { "if-none-match": etag });
    expect(after.status).toBe(200);
    expect(tourShows(after)).toEqual({ line: true, stamp: false });
    expect(after.headers.get("etag")).not.toBe(etag);
    expect(after.headers.get("cache-control")).toBe(PAGE_CACHE);
    expect(PAGE_CACHE).toBe("public, max-age=60");
  });

  it("an image page (no-cache with an ETag over the page, as before) loses the stamp at the next view; its file, download and preview never had it", SLOW, async () => {
    const { deps, a } = await site({ billing: true });
    const { link, file } = await imageOf(deps, a.workspaceId);
    await stand(deps, a, "trial", false);
    const first = await imagePage(deps, link);
    expect(imageShows(first)).toEqual({ line: true, stamp: true });
    expect(first.headers.get("cache-control")).toBe("no-cache");
    expect(first.headers.get("content-security-policy")).toBe(SHARE_PAGE_CSP);
    // The file and its download are the stored bytes, stamp or not.
    for (const path of [`/i/${link}.png`, `/i/${link}/download`]) {
      const r = await send(deps, "GET", path);
      expect([r.status, r.bytes], path).toEqual([200, file]);
    }
    const etag = first.headers.get("etag")!;
    await stand(deps, a, "yearly", false);
    const after = await imagePage(deps, link, { "if-none-match": etag });
    expect(after.status).toBe(200);
    expect(imageShows(after)).toEqual({ line: true, stamp: false });
  });
});

describe("the wordmark and the policies", () => {
  it("the wordmark is the app's own file on every address, with a picture's policy, and costs no call", async () => {
    const { deps } = await makeDeps();
    const r = await send(deps, "GET", STAMP_WORDMARK_PATH);
    expect(r.status).toBe(200);
    expect(r.bytes).toEqual(WORDMARK_DARK_PNG());
    expect(Object.fromEntries(r.headers.entries())).toMatchObject({ "content-type": "image/png", "content-security-policy": PICTURE_CSP, "x-content-type-options": "nosniff", "cache-control": "public, max-age=3600" });
    expect(r.calls).toBe(0);
    const css = await send(deps, "GET", STAMP_CSS_PATH);
    expect([css.status, css.text, css.headers.get("content-type"), css.calls]).toEqual([200, SHARE_STAMP_CSS, "text/css; charset=utf-8", 0]);
  });

  it("a stamped tour page with an image base of another origin takes 'self' for the wordmark, and only while stamped; no page carries an inline style or script", SLOW, async () => {
    // With EMBEDDING=on, the policy of before the switch (test/embedding.test.ts has it off).
    const { deps, a } = await site({ billing: true, config: { publicImageBase: IMAGE_BASE, embedding: true } });
    const slug = await tourOf(deps, a);
    await stand(deps, a, "trial", false);
    const stamped = await pageOf(deps, slug);
    expect(stamped.headers.get("content-security-policy")).toBe(contentSecurityPolicy(IMAGE_BASE, true));
    expect(stamped.headers.get("content-security-policy")).toContain(`img-src ${IMAGE_BASE} 'self';`);
    await stand(deps, a, "monthly", false);
    const plain = await pageOf(deps, slug);
    expect(plain.headers.get("content-security-policy")).toBe(contentSecurityPolicy(IMAGE_BASE));
    for (const r of [stamped, plain]) {
      const html = r.text.replace(DATA_BLOCK, "");
      expect(html).not.toMatch(/\sstyle\s*=|\son[a-z]+\s*=/i);
      expect(html.match(/<script\b/g)).toEqual(["<script"]);
    }
    const { link } = await imageOf(deps, a.workspaceId);
    await stand(deps, a, "trial", false);
    const image = await imagePage(deps, link);
    expect(image.text).not.toMatch(/\sstyle\s*=|\son[a-z]+\s*=|<script(?! src="\/s\/share\.js")/i);
    expect(image.headers.get("content-security-policy")).toBe(SHARE_PAGE_CSP);
  });
});

describe("the workspace's switch, PUT and GET /api/v1/workspace/credit-line", () => {
  const put = (deps: Deps, headers: Record<string, string>, body: unknown) =>
    send(deps, "PUT", CREDIT_LINE_PATH, { headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  const get = (deps: Deps, headers: Record<string, string>) => send(deps, "GET", CREDIT_LINE_PATH, { headers });
  const offOf = async (deps: Deps, ws: string) => (await deps.db.first<{ off: number | null }>("SELECT credit_line_off AS off FROM workspace WHERE id = ?", [ws]))!.off;
  const auditsOf = (deps: Deps) => deps.db.all<Json>("SELECT event, user_id, workspace_id, subject, detail FROM audit WHERE event = 'credit_line_changed' ORDER BY at, id");

  it("changes the session's own workspace's switch only, once per change, with an audit row of ids alone; and refuses without a session, with a token, a wrong origin or anti-forgery value, or a body naming anything else", SLOW, async () => {
    const { deps, a, b } = await site();
    const sa = await sessionOf(deps, a.userId);
    const sb = await sessionOf(deps, b.userId);
    const slugB = await tourOf(deps, b);
    expect(await get(deps, sa.headers)).toMatchObject({ status: 200, json: { hidden: false, may_hide: true, shown: true, site_off: false, locked: null } });

    // Refused, and nothing changed.
    const refusals: [string, Call, number, string][] = [
      ["no session", await put(deps, { origin: sa.headers.origin }, { hidden: true }), 401, "unauthorized"],
      ["a token", await send(deps, "PUT", CREDIT_LINE_PATH, { token: a.token, headers: { "content-type": "application/json" }, body: '{"hidden":true}' }), 401, "unauthorized"],
      ["no anti-forgery value", await put(deps, { ...sa.headers, "x-csrf-token": "" }, { hidden: true }), 403, "bad_csrf"],
      ["another session's anti-forgery value", await put(deps, { ...sa.headers, "x-csrf-token": sb.headers["x-csrf-token"] }, { hidden: true }), 403, "bad_csrf"],
      ["another origin", await put(deps, { ...sa.headers, origin: "https://elsewhere.example.org", "sec-fetch-site": "cross-site" }, { hidden: true }), 403, "bad_origin"],
      ["the other workspace named in the body", await put(deps, sa.headers, { hidden: true, workspace_id: b.workspaceId }), 400, "bad_request"],
      ["no field", await put(deps, sa.headers, {}), 400, "bad_request"],
      ["not a boolean", await put(deps, sa.headers, { hidden: "true" }), 400, "bad_request"],
      ["not an object", await put(deps, sa.headers, [true]), 400, "bad_request"],
    ];
    for (const [what, r, status, error] of refusals) expect([r.status, r.json?.error], what).toEqual([status, error]);
    expect(await get(deps, {})).toMatchObject({ status: 401 });
    expect([await offOf(deps, a.workspaceId), await offOf(deps, b.workspaceId)]).toEqual([null, null]);
    expect(await auditsOf(deps)).toEqual([]);

    // A's switch, and nothing of B's.
    const off = await put(deps, sa.headers, { hidden: true });
    expect([off.status, off.json]).toEqual([200, { hidden: true, may_hide: true, shown: false, site_off: false, locked: null }]);
    expect([await offOf(deps, a.workspaceId), await offOf(deps, b.workspaceId)]).toEqual([1, null]);
    expect((await get(deps, sb.headers)).json).toEqual({ hidden: false, may_hide: true, shown: true, site_off: false, locked: null });
    expect(tourShows(await pageOf(deps, slugB))).toEqual({ line: true, stamp: false });
    // The same again changes nothing and writes no second row.
    expect((await put(deps, sa.headers, { hidden: true })).status).toBe(200);
    // The ids and the new value of the switch, nothing more.
    expect(await auditsOf(deps)).toEqual([{ event: "credit_line_changed", user_id: a.userId, workspace_id: a.workspaceId, subject: null, detail: '{"hidden":1}' }]);
    // On again.
    expect((await put(deps, sa.headers, { hidden: false })).json).toEqual({ hidden: false, may_hide: true, shown: true, site_off: false, locked: null });
    expect(await offOf(deps, a.workspaceId)).toBeNull();
    // Both written in the same millisecond here, so in no fixed order: one off, one on again.
    expect((await auditsOf(deps)).map((r) => r.detail).sort()).toEqual(['{"hidden":0}', '{"hidden":1}']);
  });

  it("is refused for a workspace whose plan always shows the line (a trial, Personal, a lapsed subscription), which keeps the switch it had; Essentials and exempt workspaces may switch it", SLOW, async () => {
    const { deps, a } = await site({ billing: true });
    const s = await sessionOf(deps, a.userId);
    for (const row of TABLE) {
      // The switch as an earlier standing left it: on.
      await stand(deps, a, row.standing, true);
      const state = await get(deps, s.headers);
      expect(state.json, row.standing).toEqual({ hidden: true, may_hide: row.mayHide, shown: !row.mayHide, site_off: false, locked: row.locked });
      const r = await put(deps, s.headers, { hidden: false });
      if (row.mayHide) {
        expect(r.status, row.standing).toBe(200);
        expect(await offOf(deps, a.workspaceId), row.standing).toBeNull();
      } else {
        expect([r.status, r.json.error], row.standing).toEqual([409, "credit_line_required"]);
        expect(await offOf(deps, a.workspaceId), row.standing).toBe(1);
      }
    }
  });

  it("is refused while the site has the line off, and says so", async () => {
    const { deps, a } = await site({ config: { creditLine: false } });
    const s = await sessionOf(deps, a.userId);
    expect((await get(deps, s.headers)).json).toEqual({ hidden: false, may_hide: false, shown: false, site_off: true, locked: "site_off" });
    const r = await put(deps, s.headers, { hidden: true });
    expect([r.status, r.json.error]).toEqual([409, "credit_line_site_off"]);
    expect(await offOf(deps, a.workspaceId)).toBeNull();
  });

  it("the locks the Settings page links to the plans for get a checkout there; Personal, which it does not link, is refused one", SLOW, async () => {
    const { deps, a } = await site({ billing: true });
    const s = await sessionOf(deps, a.userId);
    const checkout = () => send(deps, "POST", BILLING_PATHS.checkout, { headers: { ...s.headers, "content-type": "application/json" }, body: checkoutBody("monthly") });
    for (const [standing, pastDays, locked, ok] of [
      ["trial", false, "trial", true],
      ["trial", true, "trial", true],
      ["lapsed", false, "lapsed", true],
      ["personal", false, "personal", false],
    ] as [string, boolean, string, boolean][]) {
      const what = `${standing}${pastDays ? ", past its days" : ""}`;
      await stand(deps, a, standing, false);
      await deps.db.run("UPDATE workspace SET created_at = ?, checkout_session_id = NULL WHERE id = ?", [pastDays ? T0 - TRIAL_MS - DAY : T0 - DAY, a.workspaceId]);
      expect((await get(deps, s.headers)).json.locked, what).toBe(locked);
      const r = await checkout();
      if (ok) expect([r.status, typeof r.json.client_secret], what).toEqual([200, "string"]);
      else expect([r.status, r.json.error], what).toEqual([409, "already_subscribed"]);
    }
  });

  it("the site's line off is the lock it names, whatever the plan would say, on a site with billing too", SLOW, async () => {
    const { deps, a } = await site({ billing: true, config: { creditLine: false } });
    const s = await sessionOf(deps, a.userId);
    for (const row of TABLE) {
      await stand(deps, a, row.standing, false);
      expect((await get(deps, s.headers)).json, row.standing).toEqual({ hidden: false, may_hide: false, shown: false, site_off: true, locked: "site_off" });
    }
  });

  it("counts the changes per workspace and refuses past the hour's limit", SLOW, async () => {
    const { deps, a, b } = await site();
    const s = await sessionOf(deps, a.userId);
    for (let i = 0; i < LIMITS_CREDIT.change.most; i++) expect((await put(deps, s.headers, { hidden: i % 2 === 0 })).status, String(i)).toBe(200);
    const over = await put(deps, s.headers, { hidden: true });
    expect([over.status, over.json.error]).toEqual([429, "rate_limited"]);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    // Another workspace's count is its own.
    expect((await put(deps, (await sessionOf(deps, b.userId)).headers, { hidden: true })).status).toBe(200);
  });

  it("a refusal that changes nothing (a plan that may not switch, the site's line off) uses none of the hour's count", SLOW, async () => {
    const counted = async (deps: Deps) => (await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM rate_counter WHERE bucket = ?", [LIMITS_CREDIT.change.bucket]))!.n;
    const billed = await site({ billing: true });
    const s = await sessionOf(billed.deps, billed.a.userId);
    await stand(billed.deps, billed.a, "trial", false);
    for (let i = 0; i < LIMITS_CREDIT.change.most + 5; i++) expect((await put(billed.deps, s.headers, { hidden: true })).json.error).toBe("credit_line_required");
    expect(await counted(billed.deps)).toBe(0);
    // Once it may, the whole count is there.
    await stand(billed.deps, billed.a, "monthly", false);
    for (let i = 0; i < LIMITS_CREDIT.change.most; i++) expect((await put(billed.deps, s.headers, { hidden: i % 2 === 0 })).status, String(i)).toBe(200);
    expect((await put(billed.deps, s.headers, { hidden: true })).status).toBe(429);
    const off = await site({ config: { creditLine: false } });
    const so = await sessionOf(off.deps, off.a.userId);
    for (let i = 0; i < 3; i++) expect((await put(off.deps, so.headers, { hidden: true })).json.error).toBe("credit_line_site_off");
    expect(await counted(off.deps)).toBe(0);
  });
});

describe("a database migration 0031 has not reached yet", () => {
  it("still serves every public page as before the switch existed: the line, no stamp, never an error; the next migration finds it as it was", SLOW, async () => {
    for (const billing of [false, true]) {
      const before = await makeDepsBefore((n) => n < "0031");
      const { deps } = before;
      deps.now = () => T0;
      if (billing) withBilling(deps, BILLING_ALL);
      await seedAccount(deps, { admin: true });
      const a = await seedAccount(deps);
      const slug = await tourOf(deps, a);
      const { link } = await imageOf(deps, a.workspaceId);
      const what = billing ? "with billing" : "without billing";
      const t = await pageOf(deps, slug);
      expect([t.status, tourShows(t)], what).toEqual([200, { line: true, stamp: false }]);
      // One call more than on a migrated database, only on such a database: the lookup again without the column;
      // with billing, two more again, as that database has no trial end of its own either (migration 0044, trialEndToo).
      expect(t.calls, what).toBe(billing ? 4 : 2);
      const i = await imagePage(deps, link);
      expect([i.status, imageShows(i)], what).toEqual([200, { line: true, stamp: false }]);
      expect((await tourForServing(deps, { slug }))?.credit, what).toBe(0);
      expect(await before.migrate(), what).toEqual(["0031_credit_line.sql", "0032_brand.sql", "0033_brand_stamp.sql", "0034_direct_put.sql", "0035_stamp_shape.sql", "0036_direct_checking.sql", "0037_jobs.sql", "0038_stamped.sql", "0039_recorded_click.sql", "0040_publish_reuse.sql", "0041_media_replace.sql", "0042_kept_version.sql", "0043_hidden_pictures.sql", ...AFTER_0043]);
      const after = await pageOf(deps, slug);
      expect([after.status, after.calls], what).toEqual([200, 1]);
    }
  });
});

describe("the fallback's own check", () => {
  it("takes the missing switch column by its name on both runtimes, and nothing else", async () => {
    const { isBeforeCreditLine } = await import("../src/credit.ts");
    for (const m of ["no such column: workspace.credit_line_off", "D1_ERROR: no such column: workspace.credit_line_off at offset 120: SQLITE_ERROR", "no such column: credit_line_off"]) {
      expect(isBeforeCreditLine(new Error(m)), m).toBe(true);
      expect(isBeforeCreditLine(new Error("D1_ERROR", { cause: new Error(m) })), m).toBe(true);
    }
    for (const m of ["no such column: workspace.credit_line_offx", "no such column: workspace.credit_line", "no such table: workspace", "database is locked", "no such column: t.access"]) expect(isBeforeCreditLine(new Error(m)), m).toBe(false);
    expect(isBeforeCreditLine("no such column: workspace.credit_line_off")).toBe(false);
  });
});
