// "Your own stamp" (Plan 16, src/workspace-brand.ts and src/stamp.ts), on both targets: the rule
// in SQL and in TypeScript, held together over every billing row and every stored choice, and
// never beside the trial stamp; the Settings page's request (session only, own workspace only,
// every refusal, one audit row of ids per change, the rate limit); the pages (a tour's page and
// its data block, the restricted page, an image page and a clip page, one call as before, cached
// as any page, the same policy, and back to the page of before byte for byte); the files, the link
// previews and the export left clean; and a database migration 0033 has not reached. The geometry
// of the four corners is in test/player-layout.test.ts, the migration in
// test/node-migration-0033.test.ts, the Settings card in test/dash-settings.test.ts and
// test/node-dash-settings.test.ts.
import { describe, expect, it } from "vitest";
import { makeDeps, makeDepsBefore, seedAccount } from "#harness";
import { tourForServing } from "../src/access.ts";
import { newId, newLinkId } from "../src/auth.ts";
import { BILLING_COLUMNS_SQL, DAY, TRIAL_MS, type BillingRow } from "../src/billing-rules.ts";
import { SHAPE_COLUMNS, STAMP_COLUMNS, isBeforeShape, isBeforeStamp } from "../src/brand-db.ts";
import { creditOf, creditSql } from "../src/credit.ts";
import { SHARE_STAMP_CSS, STAMP_CSS_PATH, sharePageHtml, type ShareItem } from "../src/media-page.ts";
import { EXPORT_PATH } from "../src/export.ts";
import { filesOf } from "./zip-reader.ts";
import { onlineItemFiles } from "../src/media.ts";
import { PAGE_CACHE, contentSecurityPolicy, pageHtml, pageTour, renderPage, type PageData } from "../src/page.ts";
import type { Deps } from "../src/ports.ts";
import { restrictedPageHtml } from "../src/restricted.ts";
import { OWN_STAMP, OWN_STAMP_JS, OWN_STAMP_RECT, STAMP_CLASS, STAMP_CORNERS, STAMP_CSS, STAMP_LABEL, STAMP_NEW_TAB, STAMP_SHAPES, ownStampHtml, pageStamp, stampHtml } from "../src/stamp.ts";
import { BRAND_LOGO_PATH, BRAND_PATH, BRAND_STAMP_PATH, LIMITS_BRAND, brandOf, brandRuleOf, brandSql, cornerOf, ownStampOf, shapeOf, type Brand } from "../src/workspace-brand.ts";
import { fixtures, gif, png, send, uploadTour, type Call, type Json } from "./bundle.ts";
import { BILLING_ALL, sessionOf, withBilling } from "./fake-stripe.ts";
import { AFTER_0043 } from "./migration-names.ts";

const SLOW = { timeout: 600_000 };
const T0 = Date.UTC(2026, 10, 30, 12);
const DATA_BLOCK = /<script type="application\/json" id="tour">([\s\S]*?)<\/script>/;
const LINK = "https://www.example.com/start";

type Account = { workspaceId: string; userId: string; token: string };
type Session = { headers: Record<string, string> };

async function site(opts: { billing?: boolean } = {}) {
  const { deps } = await makeDeps();
  deps.now = () => T0;
  if (opts.billing === true) withBilling(deps, BILLING_ALL);
  await seedAccount(deps, { admin: true });
  const a = await seedAccount(deps);
  const b = await seedAccount(deps);
  await deps.db.run("UPDATE workspace SET name = 'zq-private-workspace-name' WHERE id = ?", [a.workspaceId]);
  return { deps, a, b, sa: await sessionOf(deps, a.userId), sb: await sessionOf(deps, b.userId) };
}

async function tourOf(deps: Deps, a: Account): Promise<string> {
  const t = await uploadTour(deps, a.token, fixtures.v2 as Json);
  const r = await send(deps, "POST", `/api/v1/tours/${t.tour_id}/publish`, { token: a.token });
  if (r.status !== 200) throw new Error(`publish: ${r.status} ${r.text}`);
  return r.json.slug as string;
}

async function itemOf(deps: Deps, workspaceId: string, kind: "image" | "clip"): Promise<string> {
  const id = newId("med");
  const link = newLinkId();
  const file = kind === "image" ? png(400, 250, 3000, 7) : gif(400, 250, 3000, 7);
  const type = kind === "image" ? "image/png" : "image/gif";
  const claim = newId("med").slice(4);
  await deps.db.run(
    "INSERT INTO media (id, workspace_id, link_id, kind, content_type, bytes, parts, width, height, duration_ms, title, state, created_at, online_at) VALUES (?, ?, ?, ?, ?, ?, 1, 400, 250, ?, 'Stamp', 'online', ?, ?)",
    [id, workspaceId, link, kind, type, file.length, kind === "clip" ? 2000 : null, T0 - 2, T0 - 1],
  );
  await deps.db.run("INSERT INTO media_object (media_id, claim, n, ext, bytes, claimed_at, stored_at, current) VALUES (?, ?, 0, NULL, ?, ?, ?, 1)", [id, claim, file.length, T0 - 2, T0 - 2]);
  await deps.drafts.put(`m/${id}/part-000.${claim}`, file, { contentType: type, cacheControl: "no-store" });
  return link;
}

const json = (s: Session, extra: Record<string, string> = {}) => ({ ...s.headers, "content-type": "application/json", ...extra });
const putStamp = (deps: Deps, s: Session, body: unknown, extra: Record<string, string> = {}) => send(deps, "PUT", BRAND_STAMP_PATH, { headers: json(s, extra), body: JSON.stringify(body) });
const putBrand = (deps: Deps, s: Session, body: unknown) => send(deps, "PUT", BRAND_PATH, { headers: json(s), body: JSON.stringify(body) });
const putLogo = (deps: Deps, s: Session, bytes: Uint8Array) => send(deps, "PUT", BRAND_LOGO_PATH, { headers: { ...s.headers, "content-type": "application/octet-stream" }, body: bytes });
const deleteLogo = (deps: Deps, s: Session) => send(deps, "DELETE", BRAND_LOGO_PATH, { headers: s.headers });
const getBrand = (deps: Deps, s: Session) => send(deps, "GET", BRAND_PATH, { headers: s.headers });
const pageOf = (deps: Deps, slug: string) => send(deps, "GET", `/t/${slug}`);
const dataOf = (r: Call | string): PageData => JSON.parse(DATA_BLOCK.exec(typeof r === "string" ? r : r.text)![1]);
const hashOf = async (deps: Deps, ws: string) => (await deps.db.first<{ h: string }>("SELECT brand_logo_hash AS h FROM workspace WHERE id = ?", [ws]))!.h;
const stampAudits = (deps: Deps) => deps.db.all<Json>("SELECT event, user_id, workspace_id, subject, detail FROM audit WHERE event = 'brand_stamp_changed' ORDER BY at, id");

/** A trial, as billing stores it: no subscription, made now. */
const TRIAL = "UPDATE workspace SET billing_trial = 1, storage_allowance_bytes = NULL, stripe_subscription_id = NULL, subscription_status = NULL WHERE id = ?";
const PERSONAL = "UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'active', subscription_period_end = ?, subscription_plan = NULL, subscription_plan_personal = 1 WHERE id = ?";
const MONTHLY = "UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'active', subscription_period_end = ?, subscription_plan = 'monthly', subscription_plan_personal = NULL WHERE id = ?";

describe("the rule", () => {
  it("pageStamp: the trial stamp wins, so the two never both show", () => {
    expect(pageStamp(false, null)).toBeNull();
    expect(pageStamp(true, null)).toBe("trial");
    for (const c of STAMP_CORNERS) {
      expect(pageStamp(true, c)).toBe("trial");
      expect(pageStamp(false, c)).toEqual({ own: c });
    }
    expect([cornerOf(null), cornerOf("tl"), cornerOf("tr"), cornerOf("bl"), cornerOf("br"), cornerOf("x")]).toEqual(["br", "tl", "tr", "bl", "br", "br"]);
    expect(STAMP_LABEL).toBe(`Mythicshot${STAMP_NEW_TAB}`);
    expect(STAMP_COLUMNS).toEqual(["brand_stamp", "brand_stamp_corner"]);
    expect(brandSql({}, "t.workspace_id", "brand", null)).not.toContain("brand_stamp");
    expect(brandSql({}, "t.workspace_id", "none", null)).toBe("NULL");
    // The stamp's columns come after every brand column, so a database without 0032 names a brand column first.
    const sql = brandSql({ billing: BILLING_ALL }, "t.workspace_id", true, null);
    expect(sql.lastIndexOf("brand_logo_hash IS NOT NULL OR")).toBeLessThan(sql.indexOf("brand_stamp"));
    for (const m of ["no such column: workspace.brand_stamp", "D1_ERROR: no such column: brand_stamp_corner at offset 12"]) expect(isBeforeStamp(new Error(m)), m).toBe(true);
    for (const m of ["no such column: workspace.brand_logo_hash", "no such column: workspace.brand_stampx", "no such table: workspace"]) expect(isBeforeStamp(new Error(m)), m).toBe(false);
  });

  it("the SQL the pages fold in and the rule in TypeScript agree on every billing row and every stored choice, and the trial stamp never shows beside it", SLOW, async () => {
    const { deps } = await makeDeps();
    withBilling(deps, BILLING_ALL);
    const ids: string[] = [];
    const stmts: { sql: string; params: (string | number | null)[] }[] = [];
    let n = 0;
    // Every status the column takes ("paused" among them, which neither rule names; a string the column does not take cannot be stored); billing_trial 0 and 1 (the column is NOT NULL); the corner turns with the row.
    for (const status of [null, "active", "trialing", "past_due", "canceled", "unpaid", "incomplete", "incomplete_expired", "paused"])
      for (const plan of [null, "monthly", "personal"])
        for (const trial of [0, 1])
          for (const allowance of [null, 5000])
            for (const created of [T0, T0 - TRIAL_MS - DAY])
              for (const logo of [false, true])
                for (const stamp of [null, 1]) {
                    const corner = [null, "tl", "tr", "bl"][Math.floor(n / 4) % 4];
                    const id = "ws_" + (++n).toString(16).padStart(24, "0");
                    const hash = n.toString(16).padStart(32, "0");
                    ids.push(id);
                    // A logo is its six columns together, or none of them.
                    const logoColumns = logo ? [`brand/${id}/${hash}.png`, "png", 100, 40, 20, hash] : [null, null, null, null, null, null];
                    stmts.push({
                      sql: `INSERT INTO workspace (id, name, created_at, billing_trial, storage_allowance_bytes, stripe_subscription_id, subscription_status, subscription_period_end, subscription_ended_at, subscription_plan, subscription_plan_personal,
                              brand_logo_key, brand_logo_type, brand_logo_bytes, brand_logo_width, brand_logo_height, brand_logo_hash, brand_stamp, brand_stamp_corner) VALUES (?, 'W', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                      params: [id, created, trial, allowance, status === null ? null : `sub_${n}`, status, T0 + DAY, status === "canceled" || status === "unpaid" ? T0 - DAY : null, plan === "personal" ? null : plan, plan === "personal" ? 1 : null, ...logoColumns, stamp, corner],
                    });
                  }
    // One workspace owned by the site's admin: on a trial by its columns, exempt by its owner.
    const adminWs = (await seedAccount(deps, { admin: true })).workspaceId;
    stmts.push({
      sql: "UPDATE workspace SET billing_trial = 1, created_at = ?, brand_logo_key = ?, brand_logo_type = 'png', brand_logo_bytes = 100, brand_logo_width = 40, brand_logo_height = 20, brand_logo_hash = ?, brand_stamp = 1, brand_stamp_corner = 'tr' WHERE id = ?",
      params: [T0, `brand/${adminWs.toLowerCase()}/${"ad".repeat(16)}.png`, "ad".repeat(16), adminWs],
    });
    ids.push(adminWs);
    for (let i = 0; i < stmts.length; i += 100) await deps.db.batch(stmts.slice(i, i + 100));
    const brand = brandSql(deps.config, "m.workspace_id", true, null);
    const credit = creditSql(deps.config, "m.workspace_id", true, null);
    const seen = new Map<string, number>();
    for (let i = 0; i < ids.length; i += 50) {
      const some = ids.slice(i, i + 50);
      const marks = some.map(() => "?").join(", ");
      const rows = await deps.db.all<BillingRow & { hash: string | null; stamp: number | null; corner: string | null }>(
        `SELECT ${BILLING_COLUMNS_SQL}, workspace.brand_logo_hash AS hash, workspace.brand_stamp AS stamp, workspace.brand_stamp_corner AS corner FROM workspace WHERE workspace.id IN (${marks})`,
        some,
      );
      const pages = new Map((await deps.db.all<{ id: string; brand: unknown; credit: unknown }>(`SELECT m.workspace_id AS id, ${brand} AS brand, ${credit} AS credit FROM (SELECT id AS workspace_id FROM workspace WHERE id IN (${marks})) m`, some)).map((r) => [r.id, r]));
      expect(rows.length).toBe(some.length);
      for (const row of rows) {
        const page = pages.get(row.id)!;
        const sqlStamp = brandOf(page.brand)?.stamp ?? null;
        if (row.id === adminWs) expect(sqlStamp, "the admin's workspace").toBe("tr");
        const tsStamp = ownStampOf(brandRuleOf(deps.config, row, T0), row);
        expect(sqlStamp, JSON.stringify(row)).toBe(tsStamp);
        const trial = creditOf(deps.config, page.credit).stamp;
        expect(trial && sqlStamp !== null, JSON.stringify(row)).toBe(false);
        const key = trial ? "trial" : sqlStamp === null ? "none" : `own ${sqlStamp}`;
        seen.set(key, (seen.get(key) ?? 0) + 1);
      }
    }
    // Every outcome is met: the trial stamp, no stamp, and the own stamp in each corner.
    expect([...seen.keys()].sort()).toEqual(["none", "own bl", "own br", "own tl", "own tr", "trial"]);
  });

  it("without billing every workspace with a logo and the choice on has it", () => {
    for (const c of [null, "tl"]) expect(ownStampOf(brandRuleOf({}, null, T0), { hash: "a".repeat(32), stamp: 1, corner: c })).toBe(c ?? "br");
    expect(ownStampOf(brandRuleOf({}, null, T0), { hash: null, stamp: 1, corner: "tl" })).toBeNull();
    expect(ownStampOf(brandRuleOf({ billing: BILLING_ALL }, null, T0), { hash: "a".repeat(32), stamp: 1, corner: null })).toBeNull();
  });
});

describe("the Settings page's request", () => {
  it("sets the session's own workspace's choice and corner only, with one audit row of ids per change; refuses without a session, with a token, a wrong origin or anti-forgery value, every other body, and the stamp without a logo", SLOW, async () => {
    const { deps, a, b, sa, sb } = await site();
    const good = { stamp: true, corner: "tl" };
    const refusals: [string, Call, number, string][] = [
      ["no session", await send(deps, "PUT", BRAND_STAMP_PATH, { headers: { "content-type": "application/json", origin: sa.headers.origin }, body: JSON.stringify(good) }), 401, "unauthorized"],
      ["a token", await send(deps, "PUT", BRAND_STAMP_PATH, { token: a.token, headers: { "content-type": "application/json" }, body: JSON.stringify(good) }), 401, "unauthorized"],
      ["no anti-forgery value", await putStamp(deps, sa, good, { "x-csrf-token": "" }), 403, "bad_csrf"],
      ["another session's anti-forgery value", await putStamp(deps, sa, good, { "x-csrf-token": sb.headers["x-csrf-token"] }), 403, "bad_csrf"],
      ["another origin", await putStamp(deps, sa, good, { origin: "https://elsewhere.example.org", "sec-fetch-site": "cross-site" }), 403, "bad_origin"],
      ["the other workspace named", await putStamp(deps, sa, { ...good, workspace_id: b.workspaceId }), 400, "bad_request"],
      ["a field missing", await putStamp(deps, sa, { stamp: true }), 400, "bad_request"],
      ["a corner unknown", await putStamp(deps, sa, { stamp: true, corner: "middle" }), 400, "bad_request"],
      ["a stamp not a boolean", await putStamp(deps, sa, { stamp: 1, corner: "tl" }), 400, "bad_request"],
      ["not an object", await putStamp(deps, sa, [good]), 400, "bad_request"],
      ["the stamp without a logo", await putStamp(deps, sa, good), 409, "brand_no_logo"],
    ];
    for (const [what, r, status, error] of refusals) expect([r.status, r.json?.error], what).toEqual([status, error]);
    expect(await stampAudits(deps)).toEqual([]);
    // "No stamp" is never refused for the logo, and its corner is kept.
    expect((await putStamp(deps, sa, { stamp: false, corner: "bl" })).json).toMatchObject({ stamp: false, corner: "bl", stamp_shown: false });
    expect(await putLogo(deps, sa, png(300, 60, 3000))).toMatchObject({ status: 200 });
    const set = await putStamp(deps, sa, good);
    expect([set.status, set.json.stamp, set.json.corner, set.json.stamp_shown]).toEqual([200, true, "tl", true]);
    expect(await deps.db.first("SELECT brand_stamp, brand_stamp_corner FROM workspace WHERE id = ?", [a.workspaceId])).toEqual({ brand_stamp: 1, brand_stamp_corner: "tl" });
    // The bottom right corner is stored as null, the migration's default.
    await putStamp(deps, sa, { stamp: true, corner: "br" });
    expect(await deps.db.first("SELECT brand_stamp, brand_stamp_corner FROM workspace WHERE id = ?", [a.workspaceId])).toEqual({ brand_stamp: 1, brand_stamp_corner: null });
    // The same again writes no row; B's is as it was.
    await putStamp(deps, sa, { stamp: true, corner: "br" });
    expect(await stampAudits(deps)).toEqual([0, 1, 2].map(() => ({ event: "brand_stamp_changed", user_id: a.userId, workspace_id: a.workspaceId, subject: null, detail: null })));
    expect((await getBrand(deps, sb)).json).toMatchObject({ stamp: false, corner: "br", stamp_shown: false });
    expect(await deps.db.first("SELECT brand_stamp, brand_stamp_corner FROM workspace WHERE id = ?", [b.workspaceId])).toEqual({ brand_stamp: null, brand_stamp_corner: null });
    // Removing the logo leaves the choice stored, and nothing is shown.
    await deleteLogo(deps, sa);
    expect((await getBrand(deps, sa)).json).toMatchObject({ logo: null, stamp: true, corner: "br", stamp_shown: false });
  });

  it("turning it on is refused for a plan that does not show a brand, which keeps its choice, and turning it off never is; counts per workspace and refuses past the hour's limit, a refusal that changes nothing counting nothing", SLOW, async () => {
    const { deps, a, sa } = await site({ billing: true });
    await deps.db.run(MONTHLY, [T0 + 30 * DAY, a.workspaceId]);
    await putLogo(deps, sa, png(300, 60, 3000));
    expect((await putStamp(deps, sa, { stamp: true, corner: "tr" })).json.stamp_shown).toBe(true);
    for (const [what, sql, params] of [["trial", TRIAL, [a.workspaceId]], ["personal", PERSONAL, [T0 + 30 * DAY, a.workspaceId]], ["lapsed", "UPDATE workspace SET subscription_status = 'canceled', subscription_ended_at = ? WHERE id = ?", [T0 - DAY, a.workspaceId]]] as const) {
      await deps.db.run(sql, [...params]);
      await deps.db.run("UPDATE workspace SET brand_stamp = 1, brand_stamp_corner = 'tr' WHERE id = ?", [a.workspaceId]);
      expect([(await putStamp(deps, sa, { stamp: true, corner: "bl" })).json.error], what).toEqual(["brand_not_in_plan"]);
      expect((await getBrand(deps, sa)).json, what).toMatchObject({ allowed: false, stamp: true, corner: "tr", stamp_shown: false });
      // Switching it off: always, as removing the logo is.
      const off = await putStamp(deps, sa, { stamp: false, corner: "tr" });
      expect([off.status, off.json.stamp, off.json.allowed], what).toEqual([200, false, false]);
      expect(await deps.db.first("SELECT brand_stamp, brand_stamp_corner FROM workspace WHERE id = ?", [a.workspaceId]), what).toEqual({ brand_stamp: null, brand_stamp_corner: "tr" });
    }
    await deps.db.run(MONTHLY, [T0 + 30 * DAY, a.workspaceId]);
    await deps.db.run("UPDATE workspace SET subscription_ended_at = NULL WHERE id = ?", [a.workspaceId]);
    await deps.db.run("DELETE FROM rate_counter WHERE bucket = ?", [LIMITS_BRAND.stamp.bucket]);
    const counted = async () => (await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM rate_counter WHERE bucket = ?", [LIMITS_BRAND.stamp.bucket]))!.n;
    const before = await counted();
    await putStamp(deps, sa, { stamp: true, corner: "nowhere" });
    expect(await counted()).toBe(before);
    for (let i = 0; i < LIMITS_BRAND.stamp.most; i++) expect((await putStamp(deps, sa, { stamp: true, corner: STAMP_CORNERS[i % 4] })).status, String(i)).toBe(200);
    const over = await putStamp(deps, sa, { stamp: true, corner: "tl" });
    expect([over.status, over.json.error, Number(over.headers.get("retry-after")) > 0]).toEqual([429, "rate_limited", true]);
  });
});

describe("the pages", () => {
  it("a tour's page: the own stamp in the data block with the logo, its name, its link and its corner; one call; cached as any page, the same policy; back to the page of before byte for byte", SLOW, async () => {
    const { deps, a, sa } = await site();
    const slug = await tourOf(deps, a);
    await putLogo(deps, sa, png(300, 60, 3000));
    await putBrand(deps, sa, { link: LINK, colour_mode: "own", colour: null });
    const plain = await pageOf(deps, slug);
    expect(dataOf(plain).own).toBeUndefined();
    const hash = await hashOf(deps, a.workspaceId);
    await putStamp(deps, sa, { stamp: true, corner: "tl" });
    const stamped = await pageOf(deps, slug);
    expect([stamped.status, stamped.calls, stamped.headers.get("cache-control"), stamped.headers.get("content-security-policy")]).toEqual([200, 1, PAGE_CACHE, plain.headers.get("content-security-policy")]);
    expect(dataOf(stamped).own).toEqual({ logo: `/brand/logo/${hash}.png`, width: 300, height: 60, label: "www.example.com", link: LINK, corner: "tl" });
    expect(dataOf(stamped).stamp).toBeUndefined();
    // Nothing else of the page changes, and the workspace's name reaches none of it.
    expect(stamped.text.replace(DATA_BLOCK, "")).toBe(plain.text.replace(DATA_BLOCK, ""));
    expect(stamped.text).not.toContain("zq-private-workspace-name");
    // Without a link: the logo alone, named "Logo".
    await putBrand(deps, sa, { link: null, colour_mode: "own", colour: null });
    expect(dataOf(await pageOf(deps, slug)).own).toEqual({ logo: `/brand/logo/${hash}.png`, width: 300, height: 60, label: "Logo", corner: "tl" });
    // "No stamp": the page of before, byte for byte, with its ETag.
    await putBrand(deps, sa, { link: LINK, colour_mode: "own", colour: null });
    await putStamp(deps, sa, { stamp: false, corner: "tl" });
    const back = await pageOf(deps, slug);
    expect([back.text, back.headers.get("etag")]).toEqual([plain.text, plain.headers.get("etag")]);
    // The logo removed: no stamp, and the choice still stored.
    await putStamp(deps, sa, { stamp: true, corner: "tl" });
    await deleteLogo(deps, sa);
    expect(dataOf(await pageOf(deps, slug)).own).toBeUndefined();
    // With an image base of another origin, a page with the stamp takes 'self' for the logo, as the logo in the header does, and only that.
    expect(contentSecurityPolicy("https://images.example.net", true)).toContain("img-src https://images.example.net 'self';");
  });

  it("a trial's page carries the trial stamp alone, whatever its stored choice, and stays no-cache; Personal carries none", SLOW, async () => {
    const { deps, a, sa } = await site({ billing: true });
    await deps.db.run(MONTHLY, [T0 + 30 * DAY, a.workspaceId]);
    const slug = await tourOf(deps, a);
    await putLogo(deps, sa, png(300, 60, 3000));
    await putStamp(deps, sa, { stamp: true, corner: "bl" });
    const paid = await pageOf(deps, slug);
    expect([dataOf(paid).own?.corner, dataOf(paid).stamp, paid.headers.get("cache-control")]).toEqual(["bl", undefined, PAGE_CACHE]);
    await deps.db.run(TRIAL, [a.workspaceId]);
    const trial = await pageOf(deps, slug);
    expect([dataOf(trial).own, dataOf(trial).stamp, trial.headers.get("cache-control")]).toEqual([undefined, true, "no-cache"]);
    await deps.db.run(PERSONAL, [T0 + 30 * DAY, a.workspaceId]);
    const personal = await pageOf(deps, slug);
    expect([dataOf(personal).own, dataOf(personal).stamp]).toEqual([undefined, undefined]);
    // Even a brand that says it has a stamp is not drawn beside the trial's (pageStamp).
    const tour = pageTour(JSON.parse((await tourForServing(deps, { slug }))!.data!));
    const brand: Brand = { logo: { name: "a".repeat(32), type: "png", width: 300, height: 60 }, link: null, colour: null, stamp: "tl" };
    const both = dataOf(pageHtml(tour, "", {}, { line: true, stamp: true }, brand));
    expect([both.stamp, both.own]).toEqual([true, undefined]);
  });

  it("the restricted tour's page reads it in its own one lookup and carries it as the public page does", SLOW, async () => {
    const { deps, a, sa } = await site();
    const slug = await tourOf(deps, a);
    await putLogo(deps, sa, png(300, 60, 3000));
    await putStamp(deps, sa, { stamp: true, corner: "tr" });
    const served = await tourForServing(deps, { slug });
    const brand = brandOf(served!.brand)!;
    expect(brand.stamp).toBe("tr");
    const html = restrictedPageHtml(pageTour(JSON.parse(served!.data!)), slug, "a viewer", undefined, brand);
    expect(dataOf(html).own).toMatchObject({ logo: `/brand/logo/${await hashOf(deps, a.workspaceId)}.png`, corner: "tr", label: "Logo" });
  });

  it("an image page and a clip page: the stamp over the picture with the stamp's stylesheet, from the media address; the file, Download and the link preview unchanged; no call more", SLOW, async () => {
    const { deps, a, sa } = await site();
    const image = await itemOf(deps, a.workspaceId, "image");
    const clip = await itemOf(deps, a.workspaceId, "clip");
    await putLogo(deps, sa, png(300, 60, 3000));
    await putBrand(deps, sa, { link: LINK, colour_mode: "own", colour: null });
    const hash = await hashOf(deps, a.workspaceId);
    for (const [kind, link] of [["image", `/i/${image}`], ["clip", `/r/${clip}`]] as const) {
      const before = await send(deps, "GET", link);
      const file = /<a class="btn" href="([^"]+)">/.exec(before.text)![1];
      const fileBefore = await send(deps, "GET", file);
      const download = await send(deps, "GET", `${link}/download`);
      await putStamp(deps, sa, { stamp: true, corner: "bl" });
      const after = await send(deps, "GET", link);
      const markup = ownStampHtml({ src: `/s/logo/${hash}.png`, width: 140, height: 28, label: "www.example.com", link: LINK, corner: "bl" });
      expect(after.text, kind).toContain(`<script src="/s/stamp.js" defer></script>`);
      expect(markup).toBe(`<div class="ms-trial"><a class="ms-stamp ms-own ms-bl" href="${LINK}" target="_blank" rel="noopener noreferrer nofollow" aria-label="www.example.com (opens in a new tab)"><img class="ms-logo" src="/s/logo/${hash}.png" alt="" width="140" height="28"></a></div>`);
      expect(after.text, kind).toContain(`<div class="ms-pic">`);
      expect(after.text, kind).toContain(markup);
      expect(after.text, kind).toContain(`<link rel="stylesheet" href="${STAMP_CSS_PATH}">`);
      expect(after.text, kind).not.toContain(stampHtml());
      expect([after.calls, after.headers.get("cache-control"), after.headers.get("content-security-policy")], kind).toEqual([before.calls, before.headers.get("cache-control"), before.headers.get("content-security-policy")]);
      // The link preview's tags name the file's own preview, never the stamp.
      const og = (t: string) => [...t.matchAll(/<meta property="og:[^>]*>/g)].map((m) => m[0]);
      expect(og(after.text), kind).toEqual(og(before.text));
      // The file and Download are the same bytes with the same headers.
      const fileAfter = await send(deps, "GET", file);
      expect([fileAfter.status, Buffer.from(fileAfter.bytes).equals(Buffer.from(fileBefore.bytes)), fileAfter.headers.get("etag")], kind).toEqual([200, true, fileBefore.headers.get("etag")]);
      expect(Buffer.from((await send(deps, "GET", `${link}/download`)).bytes).equals(Buffer.from(download.bytes)), kind).toBe(true);
      expect(after.text).not.toContain("zq-private-workspace-name");
      await putStamp(deps, sa, { stamp: false, corner: "bl" });
      expect((await send(deps, "GET", link)).text, kind).toBe(before.text);
    }
  });

  it("markup: every value escaped; without a link the chip alone, the picture named; a page's own markup with no inline style", () => {
    const s = { src: '/s/logo/x".png', width: 10, height: 5, label: "<b>a</b>", link: null, corner: "tr" as const };
    expect(ownStampHtml(s)).toBe('<div class="ms-trial"><span class="ms-stamp ms-own ms-tr"><img class="ms-logo" src="/s/logo/x&quot;.png" alt="&lt;b&gt;a&lt;/b&gt;" width="10" height="5"></span></div>');
    expect(ownStampHtml({ ...s, link: 'https://x.example/"><script>' })).toContain('href="https://x.example/&quot;&gt;&lt;script&gt;"');
    expect(ownStampHtml(s)).not.toMatch(/style=|<script/);
    expect(OWN_STAMP).toEqual({ logoMaxPx: 28, logoMinPx: 12, widthShare: 3, minPicturePx: 200, paddingPx: 22, fallbackLogoPx: 120, fallbackChipPx: 140 });
  });

  it("the not-found pages and the zip of Download all my data never carry it; the restricted media page does", SLOW, async () => {
    const { deps, a, sa } = await site();
    const slug = await tourOf(deps, a);
    const link = await itemOf(deps, a.workspaceId, "image");
    await putLogo(deps, sa, png(300, 60, 3000));
    await putStamp(deps, sa, { stamp: true, corner: "tl" });
    const hash = await hashOf(deps, a.workspaceId);
    expect(dataOf(await pageOf(deps, slug)).own?.corner).toBe("tl");
    expect((await send(deps, "GET", "/t/aaaaaaaaaa")).text).not.toMatch(/ms-own|ms-logo/);
    expect((await send(deps, "GET", `/i/${"a".repeat(20)}`)).text).not.toMatch(/ms-own|ms-logo/);
    // The zip: the tour's offline page and every other file hold nothing of the stamp or the logo.
    const asked = await send(deps, "POST", EXPORT_PATH, { headers: sa.headers });
    expect(asked.status).toBe(200);
    const zip = await send(deps, "GET", asked.json.url as string, { headers: { cookie: sa.headers.cookie } });
    expect([zip.status, zip.headers.get("content-type")]).toEqual([200, "application/zip"]);
    const files = filesOf(zip.bytes);
    const pages = [...files.keys()].filter((n) => n.endsWith(".html"));
    expect(pages.length).toBeGreaterThan(0);
    for (const [name, bytes] of files) {
      const t = new TextDecoder().decode(bytes);
      // The player bundled into an offline page knows the class names; its data block and every file hold no stamp and no logo.
      const block = DATA_BLOCK.exec(t)?.[1] ?? "";
      for (const gone of ['"own":', '"stamp":', '"brand":']) expect(block.includes(gone), `${name} ${gone}`).toBe(false);
      expect(t.includes(hash), name).toBe(false);
    }
    const item = await onlineItemFiles(deps, link);
    const page = sharePageHtml({ ...item!, link } as ShareItem, "", "a viewer", undefined, brandOf(item!.brand));
    expect(page).toContain('class="ms-stamp ms-own ms-tl"');
    expect(page).toContain('<script src="/s/stamp.js" defer></script>');
  });

  it("a tour whose cover has its own logo: no logo in the header, the own stamp still drawn, and with an image base of another origin only 'self' is added to img-src", async () => {
    const tour = pageTour({ title: "T", spotlight_dim: null, theme: { card_style: "dark", accent: "#5dcaa5", hotspot: "pulse", progress_bar: true, backdrop: "auto", spotlight_soft: true }, zoom: { enabled: true, percent: 118 }, cover: { title: "C", body: "", button: "Start", logo: `p/${"b".repeat(32)}.png` }, cta: null, end: null, autoplay: { enabled: false, seconds: 5 }, chapters: [] });
    const base = "https://images.example.net";
    const brand: Brand = { logo: { name: "a".repeat(32), type: "png", width: 300, height: 60 }, link: null, colour: null, stamp: "br" };
    const plain = await renderPage(tour, base, null, { line: true, stamp: false }, { ...brand, stamp: null });
    const stamped = await renderPage(tour, base, null, { line: true, stamp: false }, brand);
    const data = dataOf(await stamped.text());
    expect([data.brand, data.own?.corner]).toEqual([undefined, "br"]);
    expect(plain.headers.get("content-security-policy")).toBe(contentSecurityPolicy(base));
    expect(stamped.headers.get("content-security-policy")).toBe(contentSecurityPolicy(base).replace(`img-src ${base};`, `img-src ${base} 'self';`));
    expect(stamped.headers.get("cache-control")).toBe(PAGE_CACHE);
  });
});

describe("the stamp's stylesheet and the share pages' stamp script", () => {
  it("the own stamp's logo has fixed sizes first and the sizes by the picture after, never through a custom property, and fixed sizes where container units are unknown; never unbounded", () => {
    const own = STAMP_CSS.slice(STAMP_CSS.indexOf("/* The own stamp"));
    const logoRule = /\.ms-stamp\.ms-own \.ms-logo \{ ([^}]*) \}/.exec(own)![1];
    expect(logoRule).toBe("display: block; flex: none; width: auto; height: auto; max-height: 28px; max-width: 120px; max-height: clamp(12px, calc(8px + 2cqw), 28px); max-width: calc(100cqw / 3 - 22px);");
    expect(logoRule.indexOf("max-height: 28px")).toBeLessThan(logoRule.indexOf("max-height: clamp("));
    expect(logoRule.indexOf("max-width: 120px")).toBeLessThan(logoRule.indexOf("max-width: calc("));
    expect(logoRule).not.toContain("var(");
    expect(own).toContain(".ms-trial .ms-stamp.ms-own { height: auto; max-width: 140px; max-width: calc(100cqw / 3); padding: 4px 9px; padding: calc(var(--ms-h) * 0.22) calc(var(--ms-h) * 0.45); }");
    expect(own).toContain("@supports not (container-type: size) { .ms-trial .ms-stamp.ms-own { max-width: 140px; padding: 4px 9px; } .ms-stamp.ms-own .ms-logo { max-height: 28px; max-width: 120px; } }");
    // Hidden until its logo has loaded.
    expect(own).toContain(".ms-trial .ms-stamp.ms-own:not(.ms-ready) { visibility: hidden; }");
    // On image and clip pages the picture's box clips the stamp's layer.
    expect(SHARE_STAMP_CSS.startsWith(".ms-pic { position: relative; max-width: 100%; line-height: 0; overflow: hidden; }")).toBe(true);
  });

  it("the stamp script (/s/stamp.js) shows a chip once its logo has loaded and takes the stamp away when the logo cannot be loaded", () => {
    type El = { classList: Set<string> & { contains?: (c: string) => boolean }; parentNode: El | null; removed?: boolean; complete?: boolean; naturalWidth?: number; listeners?: Record<string, () => void> };
    const run = (logo: Partial<El>) => {
      const stage: El = { classList: new Set(), parentNode: null };
      const layer: El = { classList: new Set(["ms-trial"]), parentNode: stage };
      const chip: El = { classList: new Set(["ms-stamp", "ms-own"]), parentNode: layer };
      const img = { classList: new Set(["ms-logo"]), parentNode: chip, listeners: {} as Record<string, () => void>, ...logo, addEventListener(t: string, f: () => void) { this.listeners[t] = f; } };
      for (const e of [stage, layer, chip, img]) (e.classList as unknown as { contains: (c: string) => boolean }).contains = (c: string) => e.classList.has(c);
      (stage as unknown as { removeChild: (c: El) => void }).removeChild = (c: El) => (c.removed = true);
      const document = { getElementsByClassName: (c: string) => (c === "ms-logo" ? [img] : []), getElementById: () => null };
      new Function("document", OWN_STAMP_JS)(document);
      return { chip, layer, img };
    };
    expect(run({ complete: true, naturalWidth: 300 }).chip.classList.has("ms-ready")).toBe(true);
    expect(run({ complete: true, naturalWidth: 0 }).layer.removed).toBe(true);
    const later = run({ complete: false });
    expect(later.chip.classList.has("ms-ready")).toBe(false);
    later.img.listeners.load();
    expect(later.chip.classList.has("ms-ready")).toBe(true);
    const broken = run({ complete: false });
    broken.img.listeners.error();
    expect([broken.layer.removed, broken.chip.classList.has("ms-ready")]).toEqual([true, false]);
  });
});

describe("a database migration 0033 has not reached yet", () => {
  it("serves every page with the brand and no stamp, reads no stamp, refuses to store one with a plain 503; the migration then finds the brand as it was", SLOW, async () => {
    const before = await makeDepsBefore((n) => n < "0033");
    const { deps } = before;
    deps.now = () => T0;
    await seedAccount(deps, { admin: true });
    const a = await seedAccount(deps);
    const sa = await sessionOf(deps, a.userId);
    const slug = await tourOf(deps, a);
    const link = await itemOf(deps, a.workspaceId, "image");
    expect(await putLogo(deps, sa, png(300, 60, 3000))).toMatchObject({ status: 200 });
    const t = await pageOf(deps, slug);
    expect([t.status, typeof dataOf(t).brand?.logo, dataOf(t).own, t.calls]).toEqual([200, "string", undefined, 2]);
    const i = await send(deps, "GET", `/i/${link}`);
    expect([i.status, i.text.includes("/s/logo/"), i.text.includes("ms-own")]).toEqual([200, true, false]);
    expect((await getBrand(deps, sa)).json).toMatchObject({ allowed: true, stamp: false, corner: "br", stamp_shown: false });
    const r = await putStamp(deps, sa, { stamp: true, corner: "tl" });
    expect([r.status, r.json?.error, typeof r.json?.detail]).toEqual([503, "stamp_unavailable", "string"]);
    expect(await before.migrate()).toEqual(["0033_brand_stamp.sql", "0034_direct_put.sql", "0035_stamp_shape.sql", "0036_direct_checking.sql", "0037_jobs.sql", "0038_stamped.sql", "0039_recorded_click.sql", "0040_publish_reuse.sql", "0041_media_replace.sql", "0042_kept_version.sql", "0043_hidden_pictures.sql", ...AFTER_0043]);
    const after = await pageOf(deps, slug);
    expect([after.status, after.calls, after.text]).toEqual([200, 1, t.text]);
    expect((await putStamp(deps, sa, { stamp: true, corner: "tl" })).status).toBe(200);
    expect(dataOf(await pageOf(deps, slug)).own?.corner).toBe("tl");
  });
});

// ---- The stamp's shape (migration 0035): "Pill" (the default) or "Rectangle" ----

const shapeRow = async (deps: Deps, ws: string) => (await deps.db.first<{ s: string }>("SELECT brand_stamp_shape AS s FROM workspace WHERE id = ?", [ws]))!.s;

describe("the stamp's shape", () => {
  it("the rule: two shapes, 'pill' for anything else; carried in the brand's JSON only while the stamp shows and only as 'rectangle'; the column named last", async () => {
    expect(STAMP_SHAPES).toEqual(["pill", "rectangle"]);
    expect([shapeOf(null), shapeOf("pill"), shapeOf("rectangle"), shapeOf("Rectangle"), shapeOf(1)]).toEqual(["pill", "pill", "rectangle", "pill", "pill"]);
    expect(SHAPE_COLUMNS).toEqual(["brand_stamp_shape"]);
    expect(STAMP_CLASS.rect).toBe("ms-rect");
    // Level "stamp" (a database without 0035) reads no shape; the default level reads it after the stamp's columns.
    expect(brandSql({}, "t.workspace_id", "stamp", null)).not.toContain("brand_stamp_shape");
    expect(brandSql({}, "t.workspace_id", "brand", null)).not.toContain("brand_stamp");
    const sql = brandSql({ billing: BILLING_ALL }, "t.workspace_id", true, null);
    expect(sql.indexOf("brand_stamp_corner")).toBeLessThan(sql.indexOf("brand_stamp_shape"));
    expect(sql).toBe(brandSql({ billing: BILLING_ALL }, "t.workspace_id", "shape", null));
    for (const m of ["no such column: workspace.brand_stamp_shape", "D1_ERROR: no such column: brand_stamp_shape at offset 9"]) {
      expect(isBeforeShape(new Error(m)), m).toBe(true);
      expect(isBeforeStamp(new Error(m)), m).toBe(false);
    }
    for (const m of ["no such column: workspace.brand_stamp", "no such column: workspace.brand_stamp_shapes", "no such column: workspace.brand_logo_hash"]) expect(isBeforeShape(new Error(m)), m).toBe(false);
    const logo = { name: "a".repeat(32), type: "png" as const, width: 300, height: 60 };
    const text = (o: Record<string, unknown>) => JSON.stringify({ logo: logo.name, type: "png", width: 300, height: 60, link: null, colour: null, ...o });
    expect(brandOf(text({ stamp: "tl", shape: "rectangle" }))).toEqual({ logo, link: null, colour: null, stamp: "tl", shape: "rectangle" });
    // A pill, a shape it does not know, or a shape without a stamp: no shape at all, the brand as before.
    for (const o of [{ stamp: "tl", shape: null }, { stamp: "tl", shape: "pill" }, { stamp: "tl", shape: "round" }, { stamp: null, shape: "rectangle" }]) {
      expect(brandOf(text(o)), JSON.stringify(o)).toStrictEqual({ logo, link: null, colour: null, stamp: o.stamp });
    }
    // In SQL: each stored combination, through the pages' own expression.
    const { deps } = await makeDeps();
    let n = 0;
    for (const hasLogo of [false, true])
      for (const stamp of [null, 1])
        for (const shape of ["pill", "rectangle"]) {
          const id = "ws_" + (++n).toString(16).padStart(24, "0");
          const hash = n.toString(16).padStart(32, "0");
          await deps.db.run(
            "INSERT INTO workspace (id, name, created_at, brand_logo_key, brand_logo_type, brand_logo_bytes, brand_logo_width, brand_logo_height, brand_logo_hash, brand_color_mode, brand_color, brand_stamp, brand_stamp_corner, brand_stamp_shape) VALUES (?, 'W', 1, ?, ?, ?, ?, ?, ?, 'one', '#0f766e', ?, 'bl', ?)",
            [id, hasLogo ? `brand/${id}/${hash}.png` : null, hasLogo ? "png" : null, hasLogo ? 100 : null, hasLogo ? 40 : null, hasLogo ? 20 : null, hasLogo ? hash : null, stamp, shape],
          );
          const got = brandOf((await deps.db.first<{ b: unknown }>(`SELECT ${brandSql(deps.config, "m.workspace_id", true, null)} AS b FROM (SELECT ? AS workspace_id) m`, [id]))!.b);
          const what = JSON.stringify({ hasLogo, stamp, shape });
          expect(got?.stamp ?? null, what).toBe(hasLogo && stamp === 1 ? "bl" : null);
          expect(got?.shape, what).toBe(hasLogo && stamp === 1 && shape === "rectangle" ? "rectangle" : undefined);
        }
  });

  it("the request stores the shape with strict checks, one audit row per change, keeps it when the body leaves it out, and never reads or sets another workspace's", SLOW, async () => {
    const { deps, a, b, sa, sb } = await site();
    await putLogo(deps, sa, png(300, 60, 3000));
    expect((await getBrand(deps, sa)).json).toMatchObject({ stamp: false, corner: "br", shape: "pill" });
    for (const bad of ["round", "", null, 1, true, "Pill", "RECTANGLE", "rect", ["pill"], { shape: "pill" }]) {
      const r = await putStamp(deps, sa, { stamp: true, corner: "tl", shape: bad });
      expect([r.status, r.json?.error], JSON.stringify(bad)).toEqual([400, "bad_request"]);
    }
    for (const body of [{ stamp: true, corner: "tl", shape: "pill", workspace_id: b.workspaceId }, { stamp: true, shape: "rectangle" }, { corner: "tl", shape: "rectangle" }]) {
      expect((await putStamp(deps, sa, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect([(await stampAudits(deps)).length, await shapeRow(deps, a.workspaceId)]).toEqual([0, "pill"]);
    const set = await putStamp(deps, sa, { stamp: true, corner: "tl", shape: "rectangle" });
    expect([set.status, set.json.stamp, set.json.corner, set.json.shape, set.json.stamp_shown]).toEqual([200, true, "tl", "rectangle", true]);
    expect(await deps.db.first("SELECT brand_stamp, brand_stamp_corner, brand_stamp_shape FROM workspace WHERE id = ?", [a.workspaceId])).toEqual({ brand_stamp: 1, brand_stamp_corner: "tl", brand_stamp_shape: "rectangle" });
    expect((await stampAudits(deps)).length).toBe(1);
    // The same again writes nothing; a body without the shape (a page of before) keeps it.
    await putStamp(deps, sa, { stamp: true, corner: "tl", shape: "rectangle" });
    expect((await putStamp(deps, sa, { stamp: true, corner: "tr" })).json).toMatchObject({ corner: "tr", shape: "rectangle" });
    expect([(await stampAudits(deps)).length, await shapeRow(deps, a.workspaceId)]).toEqual([2, "rectangle"]);
    // Back to a pill: one row more, ids only.
    expect((await putStamp(deps, sa, { stamp: true, corner: "tr", shape: "pill" })).json.shape).toBe("pill");
    expect(await stampAudits(deps)).toEqual([0, 1, 2].map(() => ({ event: "brand_stamp_changed", user_id: a.userId, workspace_id: a.workspaceId, subject: null, detail: null })));
    // B (no logo, stamp off) may set its own shape: never refused with "stamp": false; A's stays as it is, and each reads its own.
    await putStamp(deps, sa, { stamp: true, corner: "tr", shape: "rectangle" });
    expect((await getBrand(deps, sb)).json).toMatchObject({ stamp: false, corner: "br", shape: "pill" });
    expect((await putStamp(deps, sb, { stamp: false, corner: "br", shape: "pill" })).json.shape).toBe("pill");
    expect([await shapeRow(deps, a.workspaceId), await shapeRow(deps, b.workspaceId)]).toEqual(["rectangle", "pill"]);
    expect((await putStamp(deps, sb, { stamp: false, corner: "br", shape: "rectangle" })).json).toMatchObject({ stamp: false, shape: "rectangle", stamp_shown: false });
    await putStamp(deps, sa, { stamp: true, corner: "tr", shape: "pill" });
    expect([await shapeRow(deps, a.workspaceId), await shapeRow(deps, b.workspaceId)]).toEqual(["pill", "rectangle"]);
    expect((await getBrand(deps, sa)).json.shape).toBe("pill");
    expect((await getBrand(deps, sb)).json.shape).toBe("rectangle");
    // A plan that does not show a brand cannot turn the stamp on in any shape; "stamp": false is still taken.
    const billed = await site({ billing: true });
    await billed.deps.db.run(MONTHLY, [T0 + 30 * DAY, billed.a.workspaceId]);
    await putLogo(billed.deps, billed.sa, png(300, 60, 3000));
    await billed.deps.db.run(PERSONAL, [T0 + 30 * DAY, billed.a.workspaceId]);
    expect((await putStamp(billed.deps, billed.sa, { stamp: true, corner: "br", shape: "rectangle" })).json.error).toBe("brand_not_in_plan");
    expect((await putStamp(billed.deps, billed.sa, { stamp: false, corner: "br", shape: "rectangle" })).status).toBe(200);
  });

  it("the pages draw it with a class, never a style: tours (public and restricted), image and clip pages; a pill page is the page of before byte for byte; one workspace's choice never reaches another's pages; the trial stamp never takes it", SLOW, async () => {
    const { deps, a, b, sa, sb } = await site();
    const slugA = await tourOf(deps, a);
    const slugB = await tourOf(deps, b);
    const image = await itemOf(deps, a.workspaceId, "image");
    const clip = await itemOf(deps, a.workspaceId, "clip");
    const imageB = await itemOf(deps, b.workspaceId, "image");
    await putLogo(deps, sa, png(300, 60, 3000));
    await putLogo(deps, sb, png(300, 60, 3000));
    await putStamp(deps, sa, { stamp: true, corner: "bl", shape: "pill" });
    await putStamp(deps, sb, { stamp: true, corner: "bl", shape: "pill" });
    const links = [`/t/${slugA}`, `/i/${image}`, `/r/${clip}`, `/t/${slugB}`, `/i/${imageB}`];
    const getAll = async () => {
      const out: Call[] = [];
      for (const l of links) out.push(await send(deps, "GET", l));
      return out;
    };
    const pills = await getAll();
    for (const p of pills) expect(p.text).not.toContain("ms-rect");
    expect(dataOf(pills[0]).own).not.toHaveProperty("shape");
    // A chooses the rectangle: A's pages carry the class, B's stay as they were, byte for byte.
    await putStamp(deps, sa, { stamp: true, corner: "bl", shape: "rectangle" });
    const rects = await getAll();
    expect(dataOf(rects[0]).own).toMatchObject({ corner: "bl", shape: "rectangle" });
    expect([rects[0].calls, rects[0].headers.get("cache-control"), rects[0].headers.get("content-security-policy")]).toEqual([pills[0].calls, pills[0].headers.get("cache-control"), pills[0].headers.get("content-security-policy")]);
    expect(rects[0].text.replace(DATA_BLOCK, "")).toBe(pills[0].text.replace(DATA_BLOCK, ""));
    const hash = await hashOf(deps, a.workspaceId);
    for (const i of [1, 2]) {
      expect(rects[i].text, links[i]).toContain('class="ms-stamp ms-own ms-bl ms-rect"');
      expect(rects[i].text, links[i]).toContain(`<img class="ms-logo" src="/s/logo/${hash}.png"`);
      expect(rects[i].text.replace(' ms-rect"', '"'), links[i]).toBe(pills[i].text);
      expect([rects[i].calls, rects[i].headers.get("content-security-policy")], links[i]).toEqual([pills[i].calls, pills[i].headers.get("content-security-policy")]);
      expect(rects[i].text, links[i]).not.toMatch(/style=/);
    }
    for (const i of [3, 4]) expect(rects[i].text, links[i]).toBe(pills[i].text);
    for (const r of rects) expect(r.text).not.toContain("zq-private-workspace-name");
    // The restricted tour's lookup and the restricted media page carry it the same way.
    const served = await tourForServing(deps, { slug: slugA });
    const brand = brandOf(served!.brand)!;
    expect([brand.stamp, brand.shape]).toEqual(["bl", "rectangle"]);
    expect(dataOf(restrictedPageHtml(pageTour(JSON.parse(served!.data!)), slugA, "a viewer", undefined, brand)).own).toMatchObject({ corner: "bl", shape: "rectangle" });
    const item = await onlineItemFiles(deps, image);
    expect(sharePageHtml({ ...item!, link: image } as ShareItem, "", "a viewer", undefined, brandOf(item!.brand))).toContain('class="ms-stamp ms-own ms-bl ms-rect"');
    // Back to a pill: every page of before, byte for byte.
    await putStamp(deps, sa, { stamp: true, corner: "bl", shape: "pill" });
    const back = await getAll();
    for (let i = 0; i < links.length; i++) expect([back[i].text, back[i].headers.get("etag")], links[i]).toEqual([pills[i].text, pills[i].headers.get("etag")]);
    // The trial stamp is a pill always: a brand that says rectangle is not drawn beside it, and no class reaches the trial's page.
    const tour = pageTour(JSON.parse(served!.data!));
    const both = pageHtml(tour, "", {}, { line: true, stamp: true }, brand);
    expect([dataOf(both).stamp, dataOf(both).own, both.includes("rectangle")]).toEqual([true, undefined, false]);
    const trialShare = sharePageHtml({ ...item!, link: image } as ShareItem, "", undefined, { line: true, stamp: true }, brand);
    expect([trialShare.includes(stampHtml()), trialShare.includes("ms-rect"), trialShare.includes("ms-own")]).toEqual([true, false, false]);
  });

  it("a request without the shape never writes one: a page of before changing the corner while another tab sets the rectangle leaves the rectangle, and its audit row claims no shape", SLOW, async () => {
    const { deps, a, sa } = await site();
    await putLogo(deps, sa, png(300, 60, 3000));
    await putStamp(deps, sa, { stamp: true, corner: "tl", shape: "pill" });
    const before = (await stampAudits(deps)).length;
    // The first request (no shape) has read the row and is about to write when the second one commits.
    const real = deps.db.batch.bind(deps.db);
    let held = true;
    deps.db.batch = async (stmts) => {
      if (held && stmts.some((s) => s.sql.startsWith("UPDATE workspace SET brand_stamp ="))) {
        held = false;
        const other = await putStamp(deps, sa, { stamp: true, corner: "tl", shape: "rectangle" });
        expect([other.status, other.json.shape]).toEqual([200, "rectangle"]);
      }
      return real(stmts);
    };
    const first = await putStamp(deps, sa, { stamp: true, corner: "br" });
    deps.db.batch = real;
    expect([held, first.status]).toEqual([false, 200]);
    expect(await deps.db.first("SELECT brand_stamp, brand_stamp_corner, brand_stamp_shape FROM workspace WHERE id = ?", [a.workspaceId])).toEqual({ brand_stamp: 1, brand_stamp_corner: null, brand_stamp_shape: "rectangle" });
    // One row for each request, ids only: neither names a shape.
    const rows = (await stampAudits(deps)).slice(before);
    expect(rows).toEqual([0, 1].map(() => ({ event: "brand_stamp_changed", user_id: a.userId, workspace_id: a.workspaceId, subject: null, detail: null })));
    // A request without the shape that repeats the stored choice and corner changes nothing and writes no row, whatever shape is stored.
    await putStamp(deps, sa, { stamp: true, corner: "br" });
    expect([(await stampAudits(deps)).length, await shapeRow(deps, a.workspaceId)]).toEqual([before + 2, "rectangle"]);
    // Its statement neither sets nor compares the shape.
    const seen: string[] = [];
    deps.db.batch = async (stmts) => (stmts.forEach((s) => seen.push(s.sql)), real(stmts));
    await putStamp(deps, sa, { stamp: true, corner: "bl" });
    deps.db.batch = real;
    const update = seen.find((s) => s.startsWith("UPDATE workspace SET brand_stamp ="))!;
    expect(update).toBeDefined();
    expect(update).not.toContain("brand_stamp_shape");
    expect(await shapeRow(deps, a.workspaceId)).toBe("rectangle");
  });

  it("a trial's pages show the Mythicshot stamp as a pill whatever shape is stored", SLOW, async () => {
    const { deps, a, sa } = await site({ billing: true });
    await deps.db.run(MONTHLY, [T0 + 30 * DAY, a.workspaceId]);
    const slug = await tourOf(deps, a);
    const image = await itemOf(deps, a.workspaceId, "image");
    await putLogo(deps, sa, png(300, 60, 3000));
    await putStamp(deps, sa, { stamp: true, corner: "tr", shape: "rectangle" });
    expect(dataOf(await pageOf(deps, slug)).own).toMatchObject({ shape: "rectangle" });
    await deps.db.run(TRIAL, [a.workspaceId]);
    const t = await pageOf(deps, slug);
    expect([dataOf(t).stamp, dataOf(t).own, t.text.includes("rectangle")]).toEqual([true, undefined, false]);
    const i = await send(deps, "GET", `/i/${image}`);
    expect([i.text.includes(stampHtml()), i.text.includes("ms-rect")]).toEqual([true, false]);
  });

  it("markup: the class after the corner's, only for a rectangle; a pill's markup is the one of before", () => {
    const s = { src: "/s/logo/x.png", width: 10, height: 5, label: "Logo", link: null, corner: "tr" as const };
    const before = '<div class="ms-trial"><span class="ms-stamp ms-own ms-tr"><img class="ms-logo" src="/s/logo/x.png" alt="Logo" width="10" height="5"></span></div>';
    expect(ownStampHtml(s)).toBe(before);
    expect(ownStampHtml({ ...s, shape: "pill" })).toBe(before);
    expect(ownStampHtml({ ...s, shape: "rectangle" })).toBe(before.replace("ms-own ms-tr", "ms-own ms-tr ms-rect"));
    expect(ownStampHtml({ ...s, shape: "rectangle", link: LINK })).toContain(`<a class="ms-stamp ms-own ms-tr ms-rect" href="${LINK}"`);
    expect(ownStampHtml({ ...s, shape: "rectangle" })).not.toMatch(/style=/);
  });

  it("the stylesheet: a rectangle has 8px corners and the side padding and logo budget of before 0.1.92, with fixed sizes where container units are unknown; a pill's rules are unchanged", () => {
    const own = STAMP_CSS.slice(STAMP_CSS.indexOf("/* The own stamp"));
    expect(OWN_STAMP_RECT).toEqual({ paddingPx: 15 });
    expect(own).toContain(".ms-trial .ms-stamp.ms-own.ms-rect { border-radius: var(--radius-md); padding: 4px 6px; padding: calc(var(--ms-h) * 0.22) calc(var(--ms-h) * 0.3); }");
    expect(own).toContain(".ms-stamp.ms-own.ms-rect .ms-logo { max-width: 120px; max-width: calc(100cqw / 3 - 15px); }");
    expect(own).toContain("@supports not (container-type: size) { .ms-trial .ms-stamp.ms-own.ms-rect { padding: 4px 6px; } .ms-stamp.ms-own.ms-rect .ms-logo { max-width: 120px; } }");
    // The rectangle's rules come after the pill's, so they win only where the class is.
    expect(own.indexOf(".ms-trial .ms-stamp.ms-own.ms-rect {")).toBeGreaterThan(own.indexOf("@supports not (container-type: size) { .ms-trial .ms-stamp.ms-own {"));
    // The trial stamp's chip and the pill keep their round ends: no other rule names the class.
    expect([...STAMP_CSS.matchAll(/ms-rect/g)]).toHaveLength(4);
    expect(STAMP_CSS).toContain("border-radius: var(--radius-pill); background: rgba(22, 18, 28, 0.72);");
    expect(SHARE_STAMP_CSS).toContain(".ms-trial .ms-stamp.ms-own.ms-rect { border-radius: var(--radius-md);");
  });
});

describe("a database migration 0035 has not reached yet", () => {
  it("serves every page with the stamp as a pill, reads no shape, stores the stamp and a pill but refuses a rectangle with a plain 503; the migration then finds everything as it was", SLOW, async () => {
    const before = await makeDepsBefore((n) => n < "0035");
    const { deps } = before;
    deps.now = () => T0;
    await seedAccount(deps, { admin: true });
    const a = await seedAccount(deps);
    const sa = await sessionOf(deps, a.userId);
    const slug = await tourOf(deps, a);
    const link = await itemOf(deps, a.workspaceId, "image");
    expect(await putLogo(deps, sa, png(300, 60, 3000))).toMatchObject({ status: 200 });
    expect((await getBrand(deps, sa)).json).toMatchObject({ allowed: true, stamp: false, corner: "br", shape: "pill" });
    // The stamp and its corner can be stored, with or without the default shape; a rectangle cannot yet.
    expect((await putStamp(deps, sa, { stamp: true, corner: "tr" })).status).toBe(200);
    expect((await putStamp(deps, sa, { stamp: true, corner: "tl", shape: "pill" })).json).toMatchObject({ stamp: true, corner: "tl", shape: "pill" });
    const r = await putStamp(deps, sa, { stamp: true, corner: "bl", shape: "rectangle" });
    expect([r.status, r.json?.error, typeof r.json?.detail]).toEqual([503, "stamp_unavailable", "string"]);
    expect((await stampAudits(deps)).length).toBe(2);
    const t = await pageOf(deps, slug);
    expect([t.status, dataOf(t).own?.corner, "shape" in (dataOf(t).own ?? {}), t.calls]).toEqual([200, "tl", false, 2]);
    const i = await send(deps, "GET", `/i/${link}`);
    expect([i.status, i.text.includes('class="ms-stamp ms-own ms-tl"'), i.text.includes("ms-rect")]).toEqual([200, true, false]);
    expect(await before.migrate()).toEqual(["0035_stamp_shape.sql", "0036_direct_checking.sql", "0037_jobs.sql", "0038_stamped.sql", "0039_recorded_click.sql", "0040_publish_reuse.sql", "0041_media_replace.sql", "0042_kept_version.sql", "0043_hidden_pictures.sql", ...AFTER_0043]);
    const after = await pageOf(deps, slug);
    expect([after.status, after.calls, after.text]).toEqual([200, 1, t.text]);
    expect((await send(deps, "GET", `/i/${link}`)).text).toBe(i.text);
    expect((await putStamp(deps, sa, { stamp: true, corner: "tl", shape: "rectangle" })).status).toBe(200);
    expect(dataOf(await pageOf(deps, slug)).own).toMatchObject({ corner: "tl", shape: "rectangle" });
  });
});
