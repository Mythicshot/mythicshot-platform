// The limit on connected computers per workspace (CONNECTIONS_BY_PLAN, src/billing.ts): on a
// site with billing on, a workspace on a plan or a trial may have that many computers connected
// through the app's sign-in (tokens of kind sign_in, not revoked, not past their lifetimes),
// counting the requests confirmed but not yet collected. The limit is decided when a person
// confirms a computer on the Connections page (POST /api/v1/connect/confirm), and again when the
// app collects its token. A site without billing, and a workspace billing exempts, have none.
// Runs on both targets.
import { describe, expect, it } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { CONNECTIONS_BY_PLAN } from "../src/billing.ts";
import { CONNECT_MS } from "../src/connect.ts";
import { hashToken, newId } from "../src/auth.ts";
import type { Config, Deps } from "../src/ports.ts";
import { SESSION_COOKIE, createSignInCode, csrfFor, redeemSignInCode } from "../src/sessions.ts";
import { BILLING } from "./fake-stripe.ts";
import { ORIGIN, send, type Call } from "./bundle.ts";

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const LIMIT_DETAIL = "this workspace has reached the most computers its plan allows (3), counting any that are still connecting; disconnect one, or wait a minute, then confirm again (the code works until it expires)";

type Signed = { cookie: string; csrf: string };

async function site(config: Partial<Config> = {}) {
  const made = await makeDeps(config);
  const clock = { now: NOW };
  made.deps.now = () => clock.now;
  const admin = await seedAccount(made.deps, { admin: true, username: "boss" });
  const a = await seedAccount(made.deps, { username: "alice" });
  const b = await seedAccount(made.deps, { username: "bob" });
  // A workspace on its trial, as every workspace made while billing is on starts.
  for (const w of [a, b]) await made.deps.db.run("UPDATE workspace SET billing_trial = 1, created_at = ? WHERE id = ?", [NOW, w.workspaceId]);
  return { deps: made.deps, clock, admin, a, b, tick: (ms: number) => void (clock.now += ms) };
}

async function signIn(deps: Deps, userId: string): Promise<Signed> {
  const made = await redeemSignInCode(deps, await createSignInCode(deps, userId), null, null);
  if (made === null) throw new Error("the sign-in was refused");
  return { cookie: `${SESSION_COOKIE}=${made.secret}`, csrf: await csrfFor(made.secret) };
}

const page = (s: Signed): Record<string, string> => ({ cookie: s.cookie, origin: ORIGIN, "x-csrf-token": s.csrf, "sec-fetch-site": "same-origin", "content-type": "application/json" });
const appPost = (deps: Deps, path: string, body: unknown) => send(deps, "POST", path, { body: JSON.stringify(body), headers: { "content-type": "application/json" } });
const start = async (deps: Deps, name = "Work laptop") => {
  const r = await appPost(deps, "/api/v1/connect/start", { device_name: name });
  expect(r.status, r.text).toBe(201);
  return { deviceCode: r.json.device_code as string, userCode: r.json.user_code as string };
};
const confirm = (deps: Deps, s: Signed, code: string) => send(deps, "POST", "/api/v1/connect/confirm", { body: JSON.stringify({ user_code: code }), headers: page(s) });
const lookup = (deps: Deps, s: Signed, code: string) => send(deps, "POST", "/api/v1/connect/lookup", { body: JSON.stringify({ user_code: code }), headers: page(s) });
const poll = (deps: Deps, code: string) => appPost(deps, "/api/v1/connect/token", { device_code: code });
const tokens = (deps: Deps, s: Signed) => send(deps, "GET", "/api/v1/tokens", { headers: { cookie: s.cookie } });
const revoke = (deps: Deps, s: Signed, id: string) => send(deps, "DELETE", `/api/v1/tokens/${id}`, { headers: page(s) });

/** Starts, confirms and collects one computer; answers the token's id. */
async function connect(deps: Deps, s: Signed, name = "Work laptop"): Promise<string> {
  const r = await start(deps, name);
  const c = await confirm(deps, s, r.userCode);
  expect(c.status, c.text).toBe(204);
  const p = await poll(deps, r.deviceCode);
  expect(p.json.status, p.text).toBe("connected");
  const row = await deps.db.first<{ id: string }>("SELECT id FROM api_token WHERE kind = 'sign_in' ORDER BY created_at DESC, rowid DESC LIMIT 1");
  return row!.id;
}

const liveComputers = async (deps: Deps, workspaceId: string) =>
  (await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM api_token WHERE workspace_id = ? AND kind = 'sign_in' AND revoked_at IS NULL", [workspaceId]))!.n;

function refusedForLimit(c: Call) {
  expect(c.status, c.text).toBe(409);
  expect(c.json).toEqual({ error: "connection_limit", detail: LIMIT_DETAIL, limit: 3 });
}

describe("the limit on connected computers", () => {
  it("is one number per plan and for a trial: 3 each", () => {
    expect(CONNECTIONS_BY_PLAN).toEqual({ monthly: 3, yearly: 3, personal: 3, trial: 3 });
  });

  it("a trial workspace connects three computers; the fourth is refused with connection_limit, nothing changes, and the code stays usable", async () => {
    const { deps, a } = await site({ billing: BILLING });
    const s = await signIn(deps, a.userId);
    for (const name of ["One", "Two", "Three"]) await connect(deps, s, name);
    expect((await tokens(deps, s)).json.computers).toEqual({ connected: 3, held: 0, limit: 3 });
    const fourth = await start(deps, "Four");
    refusedForLimit(await confirm(deps, s, fourth.userCode));
    // The request is still open: neither confirmed nor refused, and the app is told to wait.
    expect((await lookup(deps, s, fourth.userCode)).status).toBe(200);
    expect((await poll(deps, fourth.deviceCode)).json).toEqual({ status: "pending" });
    expect(await liveComputers(deps, a.workspaceId)).toBe(3);
    const row = await deps.db.first<{ confirmed_at: number | null; refused_at: number | null }>("SELECT confirmed_at, refused_at FROM connect_request WHERE device_name = 'Four'");
    expect(row).toEqual({ confirmed_at: null, refused_at: null });
  });

  it("a disconnect frees a slot: the same code is then confirmed and collected", async () => {
    const { deps, a, tick } = await site({ billing: BILLING });
    const s = await signIn(deps, a.userId);
    const first = await connect(deps, s, "One");
    await connect(deps, s, "Two");
    await connect(deps, s, "Three");
    const fourth = await start(deps, "Four");
    refusedForLimit(await confirm(deps, s, fourth.userCode));
    expect((await revoke(deps, s, first)).status).toBe(204);
    expect((await tokens(deps, s)).json.computers).toEqual({ connected: 2, held: 0, limit: 3 });
    expect((await confirm(deps, s, fourth.userCode)).status).toBe(204);
    tick(5_000);
    expect((await poll(deps, fourth.deviceCode)).json.status).toBe("connected");
    expect(await liveComputers(deps, a.workspaceId)).toBe(3);
  });

  it("an expired connection does not count", async () => {
    const { deps, a, tick } = await site({ billing: BILLING, lifetimes: { sessionMaxDays: null, connectionIdleDays: 30, connectionMaxDays: null } });
    const s = await signIn(deps, a.userId);
    for (const name of ["One", "Two", "Three"]) await connect(deps, s, name);
    tick(31 * DAY);
    const again = await signIn(deps, a.userId);
    expect((await tokens(deps, again)).json.computers).toEqual({ connected: 0, held: 0, limit: 3 });
    await connect(deps, again, "Four");
    expect((await tokens(deps, again)).json.computers).toEqual({ connected: 1, held: 0, limit: 3 });
  });

  it("a confirmed computer the app has not collected yet holds its slot", async () => {
    const { deps, a } = await site({ billing: BILLING });
    const s = await signIn(deps, a.userId);
    await connect(deps, s, "One");
    await connect(deps, s, "Two");
    const third = await start(deps, "Three");
    expect((await confirm(deps, s, third.userCode)).status).toBe(204);
    // The page's count says so: two connected, one still connecting.
    expect((await tokens(deps, s)).json.computers).toEqual({ connected: 2, held: 1, limit: 3 });
    const fourth = await start(deps, "Four");
    refusedForLimit(await confirm(deps, s, fourth.userCode));
    expect((await poll(deps, third.deviceCode)).json.status).toBe("connected");
    expect((await tokens(deps, s)).json.computers).toEqual({ connected: 3, held: 0, limit: 3 });
  });

  it("a held slot is freed when its request expires: a new code then confirms", async () => {
    const { deps, a, tick } = await site({ billing: BILLING });
    const s = await signIn(deps, a.userId);
    await connect(deps, s, "One");
    await connect(deps, s, "Two");
    const third = await start(deps, "Three");
    expect((await confirm(deps, s, third.userCode)).status).toBe(204);
    refusedForLimit(await confirm(deps, s, (await start(deps, "Four")).userCode));
    tick(CONNECT_MS + 1);
    expect((await tokens(deps, s)).json.computers).toEqual({ connected: 2, held: 0, limit: 3 });
    expect((await confirm(deps, s, (await start(deps, "Five")).userCode)).status).toBe(204);
  });

  it("a held request whose confirming session was signed out still holds its slot until it expires", async () => {
    const { deps, a, tick } = await site({ billing: BILLING });
    const s = await signIn(deps, a.userId);
    await connect(deps, s, "One");
    await connect(deps, s, "Two");
    const third = await start(deps, "Three");
    expect((await confirm(deps, s, third.userCode)).status).toBe(204);
    expect((await send(deps, "POST", "/api/v1/signout", { headers: page(s) })).status).toBe(204);
    const other = await signIn(deps, a.userId);
    refusedForLimit(await confirm(deps, other, (await start(deps, "Four")).userCode));
    // Its token can never be made now (the session ended), and the request still counts until it expires.
    tick(5_000);
    expect((await poll(deps, third.deviceCode)).status).toBe(410);
    tick(CONNECT_MS);
    expect((await confirm(deps, other, (await start(deps, "Five")).userCode)).status).toBe(204);
  });

  it("an ended subscription and a trial that is over are each held to 3", async () => {
    for (const [name, sql, params] of [
      ["ended", "UPDATE workspace SET stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'canceled', subscription_period_end = ?, subscription_ended_at = ?, subscription_plan = 'monthly' WHERE id = ?", [NOW - DAY, NOW - DAY]],
      ["trial over", "UPDATE workspace SET billing_trial = 1, created_at = ? WHERE id = ?", [NOW - 400 * DAY]],
    ] as [string, string, number[]][]) {
      const { deps, a } = await site({ billing: BILLING });
      await deps.db.run(sql, [...params, a.workspaceId]);
      const s = await signIn(deps, a.userId);
      for (const n of ["One", "Two", "Three"]) await connect(deps, s, n);
      expect((await confirm(deps, s, (await start(deps, "Four")).userCode)).status, name).toBe(409);
      expect((await tokens(deps, s)).json.computers, name).toEqual({ connected: 3, held: 0, limit: 3 });
    }
  });

  it("two confirms racing for the last slot: one is made, the other refused, and one token is collected", async () => {
    const { deps, a, tick } = await site({ billing: BILLING });
    const s = await signIn(deps, a.userId);
    await connect(deps, s, "One");
    await connect(deps, s, "Two");
    const x = await start(deps, "X");
    const y = await start(deps, "Y");
    const answers = await Promise.all([confirm(deps, s, x.userCode), confirm(deps, s, y.userCode)]);
    expect(answers.map((c) => c.status).sort()).toEqual([204, 409]);
    tick(5_000);
    const polled = await Promise.all([poll(deps, x.deviceCode), poll(deps, y.deviceCode)]);
    expect(polled.map((p) => p.json.status).sort()).toEqual(["connected", "pending"]);
    expect(await liveComputers(deps, a.workspaceId)).toBe(3);
  });

  it("the app's collection makes no token over the limit, even when the slot was taken another way meanwhile", async () => {
    const { deps, a } = await site({ billing: BILLING });
    const s = await signIn(deps, a.userId);
    await connect(deps, s, "One");
    await connect(deps, s, "Two");
    const third = await start(deps, "Three");
    expect((await confirm(deps, s, third.userCode)).status).toBe(204);
    // A connection written straight into the database, as an older build could have.
    await deps.db.run("INSERT INTO api_token (id, workspace_id, name, hash, created_at, kind) VALUES (?, ?, 'Elsewhere', ?, ?, 'sign_in')", [newId("tok"), a.workspaceId, await hashToken("dp_elsewhere"), NOW]);
    const p = await poll(deps, third.deviceCode);
    expect([p.status, p.json.error]).toEqual([410, "expired_code"]);
    expect(await liveComputers(deps, a.workspaceId)).toBe(3);
    // The request is settled at once, refused with its confirmation taken back: its slot is no longer
    // held, and asking again is the same final answer.
    expect(await deps.db.first("SELECT refused_at, confirmed_at FROM connect_request WHERE device_name = 'Three'")).toEqual({ refused_at: NOW, confirmed_at: null });
    expect((await tokens(deps, s)).json.computers).toEqual({ connected: 3, held: 0, limit: 3 });
    expect((await poll(deps, third.deviceCode)).status).toBe(410);
    // The site's refusal is recorded, in the same guarded batch, with its reason.
    expect(await deps.db.all("SELECT event, user_id, workspace_id, detail FROM audit WHERE event = 'connection_refused'")).toEqual([{ event: "connection_refused", user_id: null, workspace_id: a.workspaceId, detail: '{"reason":"limit"}' }]);
    // A settled request's code can never be confirmed again, also once there is room.
    const ids = await deps.db.all<{ id: string }>("SELECT id FROM api_token WHERE workspace_id = ? AND kind = 'sign_in' AND revoked_at IS NULL", [a.workspaceId]);
    expect((await revoke(deps, s, ids[0].id)).status).toBe(204);
    expect((await confirm(deps, s, third.userCode)).status).toBe(404);
  });

  it("a workspace already over the limit keeps every computer and cannot add another", async () => {
    const { deps, a } = await site({ billing: BILLING });
    for (let i = 0; i < 5; i++) await deps.db.run("INSERT INTO api_token (id, workspace_id, name, hash, created_at, kind) VALUES (?, ?, ?, ?, ?, 'sign_in')", [newId("tok"), a.workspaceId, `Old ${i}`, await hashToken(`dp_old_${i}`), NOW]);
    const s = await signIn(deps, a.userId);
    expect((await tokens(deps, s)).json.computers).toEqual({ connected: 5, held: 0, limit: 3 });
    const r = await start(deps, "New");
    refusedForLimit(await confirm(deps, s, r.userCode));
    expect(await liveComputers(deps, a.workspaceId)).toBe(5);
  });

  it("the plans: monthly, yearly and Personal are held to 3 each", async () => {
    const plans: Record<string, string> = {
      monthly: "subscription_plan = 'monthly'",
      yearly: "subscription_plan = 'yearly'",
      personal: "subscription_plan = NULL, subscription_plan_personal = 1",
    };
    for (const [name, plan] of Object.entries(plans)) {
      const { deps, a } = await site({ billing: BILLING });
      await deps.db.run(`UPDATE workspace SET stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'active', subscription_period_end = ?, ${plan} WHERE id = ?`, [NOW + 30 * DAY, a.workspaceId]);
      const s = await signIn(deps, a.userId);
      for (const n of ["One", "Two", "Three"]) await connect(deps, s, n);
      const r = await start(deps, "Four");
      expect((await confirm(deps, s, r.userCode)).status, name).toBe(409);
      expect((await tokens(deps, s)).json.computers, name).toEqual({ connected: 3, held: 0, limit: 3 });
    }
  });

  it("a site without billing has no limit, as before", async () => {
    const { deps, a } = await site();
    const s = await signIn(deps, a.userId);
    for (const n of ["1", "2", "3", "4", "5"]) await connect(deps, s, n);
    expect((await tokens(deps, s)).json.computers).toEqual({ connected: 5, held: 0, limit: null });
  });

  it("the workspaces billing exempts have no limit: made while billing was off, the admin's, an allowance set by hand", async () => {
    for (const which of ["made_before", "admin", "allowance"] as const) {
      const { deps, a, admin } = await site({ billing: BILLING });
      const who = which === "admin" ? admin : a;
      if (which === "made_before") await deps.db.run("UPDATE workspace SET billing_trial = 0 WHERE id = ?", [a.workspaceId]);
      if (which === "allowance") await deps.db.run("UPDATE workspace SET storage_allowance_bytes = 1000000000 WHERE id = ?", [a.workspaceId]);
      const s = await signIn(deps, who.userId);
      for (const n of ["1", "2", "3", "4"]) await connect(deps, s, n);
      expect((await tokens(deps, s)).json.computers, which).toEqual({ connected: 4, held: 0, limit: null });
    }
  });

  it("the count is per workspace: another workspace's computers neither count nor show", async () => {
    const { deps, a, b } = await site({ billing: BILLING });
    const sa = await signIn(deps, a.userId);
    const sb = await signIn(deps, b.userId);
    for (const n of ["One", "Two", "Three"]) await connect(deps, sa, n);
    expect((await tokens(deps, sb)).json.computers).toEqual({ connected: 0, held: 0, limit: 3 });
    for (const n of ["One", "Two", "Three"]) await connect(deps, sb, n);
    expect((await tokens(deps, sa)).json.computers).toEqual({ connected: 3, held: 0, limit: 3 });
    expect((await tokens(deps, sb)).json.computers).toEqual({ connected: 3, held: 0, limit: 3 });
  });

  it("a setup token is no connected computer", async () => {
    const { deps, a } = await site({ billing: BILLING });
    expect((await deps.db.first<{ kind: string }>("SELECT kind FROM api_token WHERE workspace_id = ?", [a.workspaceId]))!.kind).toBe("setup");
    const s = await signIn(deps, a.userId);
    expect((await tokens(deps, s)).json.computers).toEqual({ connected: 0, held: 0, limit: 3 });
  });

  it("a workspace whose content was removed gets content_removed before the limit is looked at; under the limit, content_removed too", async () => {
    const { deps, a } = await site({ billing: BILLING });
    const s = await signIn(deps, a.userId);
    for (const n of ["One", "Two", "Three"]) await connect(deps, s, n);
    await deps.db.run("UPDATE workspace SET content_removed_at = ? WHERE id = ?", [NOW - DAY, a.workspaceId]);
    const over = await start(deps, "Four");
    const r = await confirm(deps, s, over.userCode);
    expect([r.status, r.json.error]).toEqual([409, "content_removed"]);
    const ids = await deps.db.all<{ id: string }>("SELECT id FROM api_token WHERE workspace_id = ? AND kind = 'sign_in' AND revoked_at IS NULL", [a.workspaceId]);
    expect((await revoke(deps, s, ids[0].id)).status).toBe(204);
    const under = await confirm(deps, s, over.userCode);
    expect([under.status, under.json.error]).toEqual([409, "content_removed"]);
    // Subscribed again: the mark no longer counts, and the limit decides as before.
    await deps.db.run("UPDATE workspace SET stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'active', subscription_period_end = ?, subscription_plan = 'monthly' WHERE id = ?", [NOW + 30 * DAY, a.workspaceId]);
    expect((await confirm(deps, s, over.userCode)).status).toBe(204);
    refusedForLimit(await confirm(deps, s, (await start(deps, "Five")).userCode));
  });
});

