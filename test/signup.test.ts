// Open sign-up (src/signup.ts, the SIGNUP setting): the setting, the sign-in page and its answers on
// both settings, the sign-up link and its page's two requests, the limits (per address, per network,
// per mail domain, the unknown network, the paused and the closed day), one trial per address across
// a removal by either door, a disabled address, usernames that differ only by hyphens, two links
// followed at once, and a new account seeing nothing of any other workspace. Runs on both targets. No
// mail is sent: every mailer here is the fake one.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, makeDepsBefore, seedAccount, seedWorkspace } from "#harness";
import { createApp } from "../src/app.ts";
import { billingColumnsSql, standingOf, type BillingRow } from "../src/billing-rules.ts";
import { billingSweep } from "../src/billing-sweep.ts";
import { setClientAddress } from "../src/client.ts";
import type { Config, Db, Deps } from "../src/ports.ts";
import { LIMITS_SIGNIN, LIMITS_SIGNUP } from "../src/rate.ts";
import { SESSION_COOKIE, SIGNIN_CODE_MS } from "../src/sessions.ts";
import { SIGNIN_HTML } from "../src/signin/page.ts";
import { OPEN_SIGNIN_HTML } from "../src/signin/signup-page.ts";
import { forgetUnknownNetworkLine, UNKNOWN_SAY_EVERY_MS } from "../src/signin.ts";
import { checkStorage } from "../src/storage-alert.ts";
import { linksUpSql } from "../src/removal-rules.ts";
import { claimFirstAdmin } from "../src/admin.ts";
import { SIGNUP_DAILY_DEFAULT, TRIAL_USED_KEPT_MS, signupSetting, trialAddressHash, trialFingerprint } from "../src/signup.ts";
import { OPEN_SIGNIN_WORDS, SIGNUP_LIMIT_UNUSABLE, SIGNUP_LINES, SIGNUP_SAYS, SIGNUP_UNUSABLE, TRIAL_USED_MAIL_WORDS } from "../src/signup-words.ts";
import { ORIGIN, send, type Call, type SendOptions } from "./bundle.ts";
import { BILLING, FakeStripe, sessionOf } from "./fake-stripe.ts";
import { AFTER_0043 } from "./migration-names.ts";

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const OPEN: Partial<Config> = { siteHost: "tours.example.com", signup: { dailyLimit: SIGNUP_DAILY_DEFAULT } };
const INVITE: Partial<Config> = { siteHost: "tours.example.com" };
const NEWCOMER = "newcomer@example.com";
const OK = '{"ok":true}';

afterEach(() => {
  vi.restoreAllMocks();
});

/** A site with a clock the test moves, an admin and one more account, on the setting asked for. */
async function site(config: Partial<Config> = OPEN, opts: { admin?: boolean } = {}) {
  const made = await makeDeps(config);
  const clock = { now: NOW };
  made.deps.now = () => clock.now;
  const admin = opts.admin === false ? null : await seedAccount(made.deps, { admin: true, username: "boss" });
  const a = await seedAccount(made.deps, { username: "alice" });
  return { ...made, clock, admin, a };
}

/** The app with the client address an entry would have set; null: none, as behind a proxy the site cannot see through. */
const from = (address: string | null) => (deps: Deps) => ({
  fetch: (req: Request) => {
    setClientAddress(req, address);
    return createApp(deps).fetch(req);
  },
});

/** A public address no other request of the file uses, so the per-network limits never meet unless a test means them to. */
let nextNet = 0;
const freshNet = () => {
  nextNet += 1;
  return `11.${(nextNet >> 16) & 255}.${(nextNet >> 8) & 255}.${nextNet & 255}`;
};

/** A POST of JSON as the site's own page sends it, from a network of its own unless `app` says otherwise. */
function post(deps: Deps, path: string, body: unknown, more: SendOptions = {}): Promise<Call> {
  return send(deps, "POST", path, { app: from(freshNet()), ...more, body: JSON.stringify(body), headers: { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin", ...more.headers } });
}
const ask = (deps: Deps, email: string, more: SendOptions = {}) => post(deps, "/api/v1/signin/request", { email }, more);
const check = (deps: Deps, code: string, more: SendOptions = {}) => post(deps, "/api/v1/signup/check", { code }, more);
const complete = (deps: Deps, code: string, username: string, more: SendOptions = {}) => post(deps, "/api/v1/signup/complete", { code, username }, more);

/** Everything a client can see of an answer. */
const seen = (c: Call) => ({ status: c.status, headers: [...c.headers.entries()].sort(), body: c.text });

/** The sign-up code in a mail's text, or null when it holds none. */
function signupCodeIn(text: string): string | null {
  const found = text.match(/dpn_[0-9a-f]{40}/g) ?? [];
  expect(found.length).toBeLessThanOrEqual(1);
  return found[0] ?? null;
}

/** The code of the newest mail to `to`. */
function lastCode(mail: { sent: { to: string; text: string }[] }, to: string): string {
  const mine = mail.sent.filter((m) => m.to === to);
  const code = signupCodeIn(mine[mine.length - 1]?.text ?? "");
  if (code === null) throw new Error("no sign-up code mailed");
  return code;
}

const countOf = async (deps: Deps, table: string) => (await deps.db.first<{ n: number }>(`SELECT count(*) AS n FROM ${table}`))!.n;
const counters = (deps: Deps) => deps.db.all<{ bucket: string; key: string; count: number }>("SELECT bucket, key, count FROM rate_counter ORDER BY bucket, key");

/** Records the kind of every database call from now on. */
function recordKinds(deps: Deps): string[] {
  const kinds: string[] = [];
  const db = deps.db;
  const wrapped: Db = {
    all: (sql, params) => (kinds.push("all"), db.all(sql, params)),
    first: (sql, params) => (kinds.push("first"), db.first(sql, params)),
    run: (sql, params) => (kinds.push("run"), db.run(sql, params)),
    batch: (stmts) => (kinds.push("batch"), db.batch(stmts)),
  };
  deps.db = wrapped;
  return kinds;
}

const ANSWER = "| answer";
/** The app that marks the moment it handed its answer back, with the client address given. */
const answered = (list: string[], address: string | null) => (deps: Deps) => ({
  fetch: async (req: Request) => {
    setClientAddress(req, address);
    const res = await createApp(deps).fetch(req);
    list.push(ANSWER);
    return res;
  },
});
function split(list: string[]): { before: string[]; after: string[] } {
  const all = list.splice(0);
  const at = all.indexOf(ANSWER);
  expect(at).toBeGreaterThanOrEqual(0);
  return { before: all.slice(0, at), after: all.slice(at + 1) };
}

/** A signed-up account: asks, follows the link with `username`, and answers the new account's id and the session cookie. */
async function signUp(deps: Deps, mail: { sent: { to: string; text: string }[] }, email: string, username: string): Promise<{ userId: string; cookie: string }> {
  await ask(deps, email);
  const made = await complete(deps, lastCode(mail, email), username);
  expect(made.status, made.text).toBe(200);
  const userId = (await deps.db.first<{ id: string }>("SELECT id FROM user WHERE email = ?", [email]))!.id;
  return { userId, cookie: made.headers.getSetCookie()[0].split(";")[0] };
}

/** Disables and deletes an account as the admin does. */
async function removeAccount(deps: Deps, adminId: string, userId: string, username: string): Promise<void> {
  const headers = { ...(await sessionOf(deps, adminId)).headers, "content-type": "application/json" };
  expect((await send(deps, "POST", `/api/v1/admin/accounts/${userId}/disable`, { headers })).status).toBe(204);
  const del = await send(deps, "DELETE", `/api/v1/admin/accounts/${userId}`, { headers, body: JSON.stringify({ username }) });
  expect([del.status, del.json]).toEqual([200, { deleted: true }]);
}

/** Sends an admin's invite to `email` and accepts it with `username`, as the person's page does. */
async function invited(deps: Deps, mail: { sent: { to: string; text: string }[] }, adminId: string, email: string, username: string): Promise<Call> {
  const headers = { ...(await sessionOf(deps, adminId)).headers, "content-type": "application/json" };
  expect((await send(deps, "POST", "/api/v1/admin/invites", { headers, body: JSON.stringify({ email }) })).status).toBe(201);
  const code = (mail.sent.filter((m) => m.to === email).at(-1)!.text.match(/dpi_[0-9a-f]{40}/) ?? [""])[0];
  return post(deps, "/api/v1/invite/accept", { code, username });
}

describe("the SIGNUP setting", () => {
  it("only open opens sign-up; anything else is invite-only, with one line that never holds the value", () => {
    expect(signupSetting("open", undefined)).toEqual({ signup: { dailyLimit: 200 }, problems: [] });
    for (const quiet of [undefined, null, "", "invite"]) expect(signupSetting(quiet, "5")).toEqual({ signup: null, problems: [] });
    for (const odd of ["Open", " open", "yes", "on", 1, true]) expect(signupSetting(odd, undefined)).toEqual({ signup: null, problems: [SIGNUP_UNUSABLE] });
    expect(SIGNUP_UNUSABLE).toContain("SIGNUP");
    expect(SIGNUP_UNUSABLE).not.toMatch(/yes|Open/);
  });

  it("SIGNUP_DAILY_LIMIT is a whole number from 0 to 100000, as text or as a number (a Worker var keeps its JSON type), else 200 with its line", () => {
    expect(signupSetting("open", "0")).toEqual({ signup: { dailyLimit: 0 }, problems: [] });
    expect(signupSetting("open", "100000")).toEqual({ signup: { dailyLimit: 100000 }, problems: [] });
    expect(signupSetting("open", "")).toEqual({ signup: { dailyLimit: 200 }, problems: [] });
    for (const n of [0, 7, 100000]) expect(signupSetting("open", n)).toEqual({ signup: { dailyLimit: n }, problems: [] });
    for (const bad of ["100001", "-1", "5.5", " 5", "lots", 7.5, -1, 100001, true]) expect(signupSetting("open", bad), String(bad)).toEqual({ signup: { dailyLimit: 200 }, problems: [SIGNUP_LIMIT_UNUSABLE] });
    expect(signupSetting("invite", "lots")).toEqual({ signup: null, problems: [] });
    expect(SIGNUP_LIMIT_UNUSABLE).not.toContain("lots");
  });
});

describe("invite-only, the default", () => {
  it("the sign-in page, the sign-up routes and the page are exactly as before: no sign-up exists", async () => {
    const { deps } = await site(INVITE);
    const page = await send(deps, "GET", "/signin");
    expect(page.text).toContain("Mythicshot is invite-only for now.");
    expect(page.text).toContain(SIGNIN_HTML.slice(SIGNIN_HTML.indexOf("<main"), SIGNIN_HTML.indexOf("</main>")));
    for (const [method, path] of [["POST", "/api/v1/signup/check"], ["POST", "/api/v1/signup/complete"], ["GET", "/signup"], ["GET", "/signup/signup.js"]]) {
      const r = method === "POST" ? await post(deps, path, { code: "dpn_" + "0".repeat(40), username: "newcomer" }) : await send(deps, method, path);
      expect([r.status, r.text], path).toEqual([404, '{"error":"not_found"}']);
    }
  });

  it("an address with no account gets no mail and nothing is stored", async () => {
    const { deps, mail } = await site(INVITE);
    const r = await ask(deps, NEWCOMER);
    expect([r.status, r.text]).toEqual([200, OK]);
    expect(mail.sent).toEqual([]);
    expect(await countOf(deps, "signup_code")).toBe(0);
  });
});

describe("the sign-in page with open sign-up", () => {
  it("never says invite-only, words sign-up, says an email is on its way, and keeps the same form and script", async () => {
    const { deps } = await site(OPEN);
    const page = await send(deps, "GET", "/signin");
    expect(page.status).toBe(200);
    expect(page.text).not.toMatch(/invite/i);
    for (const words of [OPEN_SIGNIN_WORDS.heading, OPEN_SIGNIN_WORDS.lead, OPEN_SIGNIN_WORDS.button, OPEN_SIGNIN_WORDS.sentAfter]) expect(page.text).toContain(words);
    expect(OPEN_SIGNIN_WORDS.sentAfter).toContain("an email is on its way");
    expect(page.text).not.toContain("has an account, a sign-in link");
    for (const id of ['id="ask-form"', 'id="email"', 'id="ask-button"', 'id="ask-message"', 'id="sent-to"', 'id="again"', 'src="/signin/signin.js"']) expect(OPEN_SIGNIN_HTML, id).toContain(id);
    const withContact = await site({ ...OPEN, inviteContact: "hello@example.com" });
    expect((await send(withContact.deps, "GET", "/signin")).text).not.toContain("hello@example.com");
  });
});

describe("asking for a link with open sign-up", () => {
  it("answers the same for an account, an address with none and a disabled one: status, body, headers, database calls, and the network's counters", async () => {
    const { deps, mail, a } = await site();
    const b = await seedAccount(deps, { username: "bert" });
    await deps.db.run("UPDATE user SET status = 'disabled' WHERE id = ?", [b.userId]);
    const kinds = recordKinds(deps);
    const net = "203.0.113.7";
    const network = async () => (await counters(deps)).filter((c) => c.bucket === LIMITS_SIGNUP.newNetwork.bucket || c.bucket === LIMITS_SIGNUP.newNetworkDay.bucket);
    const known = await ask(deps, a.email, { app: answered(kinds, net) });
    const knownCalls = split(kinds);
    const afterKnown = await network();
    kinds.length = 0;
    const stranger = await ask(deps, NEWCOMER, { app: answered(kinds, net) });
    const strangerCalls = split(kinds);
    const afterStranger = await network();
    kinds.length = 0;
    const disabled = await ask(deps, b.email, { app: answered(kinds, net) });
    const disabledCalls = split(kinds);
    expect(seen(stranger)).toEqual(seen(known));
    expect(seen(disabled)).toEqual(seen(known));
    expect(seen(known)).toEqual({ status: 200, headers: [["cache-control", "no-store"], ["content-type", "application/json"], ["x-content-type-options", "nosniff"]], body: OK });
    expect(strangerCalls).toEqual(knownCalls);
    expect(disabledCalls).toEqual(knownCalls);
    // The link limit, two counts per recipient, the read, the network's two, the mail domain's, the day's accounts, the mail cap; the two sweeps; then one write and one batch.
    expect(knownCalls.before).toEqual(["first", "first", "first", "first", "first", "first", "first", "first", "first", "batch", "run"]);
    expect(knownCalls.after).toEqual(["run", "batch"]);
    // The very same network counters moved by one for the account and for the address with none.
    expect(afterKnown.map((c) => [c.bucket, c.key, c.count])).toEqual(afterKnown.map((c) => [c.bucket, c.key, 1]));
    expect(afterStranger).toEqual(afterKnown.map((c) => ({ ...c, count: 2 })));
    // And they really were different: a sign-in mail to the account, a sign-up mail to the new address, nothing to the disabled one.
    expect(mail.sent.map((m) => [m.to, signupCodeIn(m.text) === null ? "signin" : "signup"])).toEqual([[a.email, "signin"], [NEWCOMER, "signup"]]);
  });

  it("before the link is followed nothing exists but one pending-link row: no account, workspace, session or count of accounts", async () => {
    const { deps, mail } = await site();
    const tables = ["user", "workspace", "membership", "session", "signin_method", "api_token", "audit", "signin_code"];
    const before = await Promise.all(tables.map((t) => countOf(deps, t)));
    await ask(deps, NEWCOMER);
    expect(await Promise.all(tables.map((t) => countOf(deps, t)))).toEqual(before);
    expect(await deps.db.all("SELECT email, created_at, expires_at, used_at FROM signup_code")).toEqual([{ email: NEWCOMER, created_at: NOW, expires_at: NOW + SIGNIN_CODE_MS, used_at: null }]);
    const code = lastCode(mail, NEWCOMER);
    expect(JSON.stringify(await deps.db.all("SELECT * FROM signup_code"))).not.toContain(code);
    expect(await deps.db.first("SELECT 1 AS x FROM rate_counter WHERE bucket = 'signup_accounts_day'")).toBeNull();
    const looked = await check(deps, code);
    expect([looked.status, looked.json]).toEqual([200, { email: NEWCOMER, expires_at: NOW + SIGNIN_CODE_MS }]);
    expect(await Promise.all(tables.map((t) => countOf(deps, t)))).toEqual(before);
    expect((await deps.db.first<{ used_at: number | null }>("SELECT used_at FROM signup_code"))!.used_at).toBeNull();
  });

  it("the mail holds the sign-up link on the configured address once", async () => {
    const { deps, mail } = await site();
    await ask(deps, `  ${NEWCOMER.toUpperCase()} `);
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].to).toBe(NEWCOMER);
    expect(mail.sent[0].subject).toBe("Finish making your Mythicshot account");
    expect(mail.sent[0].text.split("\n").filter((l) => l.includes("://"))).toEqual([expect.stringMatching(/^https:\/\/tours\.example\.com\/signup#dpn_[0-9a-f]{40}$/)]);
  });

  it("a sign-up mail the server did not take leaves a mail_not_sent row of signup_link, with no address or id", async () => {
    const { deps, mail } = await site();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    mail.failNext();
    expect((await ask(deps, NEWCOMER)).text).toBe(OK);
    expect(errors.mock.calls).toEqual([[`${SIGNUP_LINES.mailFailed} (failed)`]]);
    const rows = await deps.db.all<{ user_id: string | null; workspace_id: string | null; subject: string | null; detail: string }>("SELECT user_id, workspace_id, subject, detail FROM audit WHERE event = 'mail_not_sent'");
    expect(rows).toEqual([{ user_id: null, workspace_id: null, subject: null, detail: '{"mail":"signup_link","reason":"failed"}' }]);
    expect(JSON.stringify(rows)).not.toContain(NEWCOMER);
  });

  it("an obviously invalid address is refused as before, and nothing is counted or stored", async () => {
    const { deps, mail } = await site();
    for (const bad of ["", "nobody", "a@b", "x@localhost", "two@@example.com"]) expect([(await ask(deps, bad)).status], bad).toEqual([400]);
    expect(mail.sent).toEqual([]);
    expect(await countOf(deps, "signup_code")).toBe(0);
  });

  it("a site without an admin (before setup) sends no sign-up link", async () => {
    const { deps, mail } = await site(OPEN, { admin: false });
    expect((await ask(deps, NEWCOMER)).text).toBe(OK);
    expect(mail.sent).toEqual([]);
    expect(await countOf(deps, "signup_code")).toBe(0);
  });

  it("a caller whose network the site cannot tell gets the same answer and no sign-up mail, one line an hour per process; an account still gets its sign-in link", async () => {
    const { deps, mail, a, clock } = await site();
    forgetUnknownNetworkLine();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const none = from(null);
    expect(seen(await ask(deps, NEWCOMER, { app: none }))).toEqual(seen(await ask(deps, a.email, { app: none })));
    await ask(deps, "second@example.com", { app: none });
    expect(mail.sent.map((m) => m.to)).toEqual([a.email]);
    expect(await countOf(deps, "signup_code")).toBe(0);
    const lines = () => errors.mock.calls.filter((c) => c[0] === SIGNUP_LINES.unknownNetwork).length;
    // Exactly one line for the two new addresses, and none for the account.
    expect(lines()).toBe(1);
    clock.now += UNKNOWN_SAY_EVERY_MS - 1;
    await ask(deps, "third@example.com", { app: none });
    expect(lines()).toBe(1);
    clock.now += 1;
    await ask(deps, "fourth@example.com", { app: none });
    expect(lines()).toBe(2);
    expect(SIGNUP_LINES.unknownNetwork).toContain("CLIENT_ADDRESS_HEADER");
  });
});

describe("following the link", () => {
  it("makes the account, its workspace and a session as accepting an invite does, and the terms screen comes first", async () => {
    const { deps, mail } = await site();
    await ask(deps, NEWCOMER);
    const made = await complete(deps, lastCode(mail, NEWCOMER), "newcomer");
    expect([made.status, made.text]).toEqual([200, OK]);
    const cookie = made.headers.getSetCookie();
    expect(cookie[0]).toMatch(new RegExp(`^${SESSION_COOKIE}=dps_[0-9a-f]{64}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=34560000$`));
    const user = (await deps.db.first<{ id: string; username: string; status: string; is_admin: number }>("SELECT id, username, status, is_admin FROM user WHERE email = ?", [NEWCOMER]))!;
    expect(user).toMatchObject({ username: "newcomer", status: "active", is_admin: 0 });
    const ws = await deps.db.first("SELECT w.name, w.storage_allowance_bytes, w.billing_trial, w.trial_ends_at FROM workspace w JOIN membership m ON m.workspace_id = w.id WHERE m.user_id = ? AND m.role = 'owner'", [user.id]);
    expect(ws).toEqual({ name: "newcomer", storage_allowance_bytes: null, billing_trial: 0, trial_ends_at: null });
    const events = await deps.db.all<{ event: string }>("SELECT event FROM audit WHERE user_id = ? ORDER BY event", [user.id]);
    expect(events.map((e) => e.event)).toEqual(["signin", "signup_completed"]);
    const secret = cookie[0].split(";")[0].split("=")[1];
    const session = await send(deps, "GET", "/api/v1/session", { headers: { cookie: `${SESSION_COOKIE}=${secret}` } });
    expect(session.json.account).toMatchObject({ email: NEWCOMER, username: "newcomer", admin: false });
    await deps.db.run("INSERT INTO terms_version (id, seq, title, version_label, points, links, body, sha256, published_at) VALUES (?, 1, 'Terms', 'v1', '[]', '[]', 'Terms.', ?, ?)", ["trm_" + "0".repeat(24), "a".repeat(64), NOW]);
    const held = await send(deps, "GET", "/api/v1/tours", { headers: { cookie: `${SESSION_COOKIE}=${secret}` } });
    expect([held.status, held.json?.error]).toEqual([403, "terms_required"]);
  });

  it("removes an open invite to the address, so it can never make a second account", async () => {
    const { deps, mail, admin } = await site();
    const headers = { ...(await sessionOf(deps, admin!.userId)).headers, "content-type": "application/json" };
    expect((await send(deps, "POST", "/api/v1/admin/invites", { headers, body: JSON.stringify({ email: NEWCOMER }) })).status).toBe(201);
    const inviteCode = (mail.sent.at(-1)!.text.match(/dpi_[0-9a-f]{40}/) ?? [""])[0];
    await signUp(deps, mail, NEWCOMER, "newcomer");
    expect(await deps.db.all("SELECT id FROM invite WHERE email = ?", [NEWCOMER])).toEqual([]);
    const accepted = await post(deps, "/api/v1/invite/accept", { code: inviteCode, username: "another" });
    expect([accepted.status, accepted.json.error]).toEqual([404, "invite_invalid"]);
  });

  it("a link works once and for 15 minutes; a code that cannot be used gets the one answer, whatever the username; the sweep removes it a day later", async () => {
    const { deps, mail, clock } = await site();
    await ask(deps, NEWCOMER);
    const code = lastCode(mail, NEWCOMER);
    expect((await complete(deps, code, "newcomer")).status).toBe(200);
    expect([(await complete(deps, code, "another")).json.error, (await check(deps, code)).status]).toEqual(["signup_invalid", 404]);
    await ask(deps, "late@example.com");
    const late = lastCode(mail, "late@example.com");
    clock.now += SIGNIN_CODE_MS;
    for (const r of [await check(deps, late), await complete(deps, late, "late"), await complete(deps, late, "BAD NAME"), await complete(deps, "dpn_" + "0".repeat(40), "late"), await complete(deps, "dpl_" + "0".repeat(40), "late")]) expect([r.status, r.json.error]).toEqual([404, "signup_invalid"]);
    clock.now += DAY;
    await ask(deps, "someone@example.com");
    expect(await deps.db.all("SELECT email FROM signup_code WHERE email IN ('late@example.com', ?)", [NEWCOMER])).toEqual([]);
  });

  it("the username is checked as an invite's, and one that differs from a taken one only by hyphens is taken too; a refused one uses nothing up", async () => {
    const { deps, mail } = await site();
    await ask(deps, NEWCOMER);
    const code = lastCode(mail, NEWCOMER);
    expect((await complete(deps, code, "Bad Name")).json.error).toBe("bad_username");
    expect((await complete(deps, code, "admin")).json.error).toBe("reserved_username");
    expect((await complete(deps, code, "alice")).json.error).toBe("username_taken");
    expect((await complete(deps, code, "al-ice")).json.error).toBe("username_taken");
    expect(await countOf(deps, "user")).toBe(2);
    expect((await complete(deps, code, "newcomer")).status).toBe(200);
  });

  it("an invite's username is held to the hyphen rule too", async () => {
    const { deps, mail, admin } = await site();
    const accepted = await invited(deps, mail, admin!.userId, "invitee@example.com", "a-lice");
    expect([accepted.status, accepted.json.error]).toEqual([409, "username_taken"]);
  });

  it("refuses a token, a signed-in browser, another origin and a caller whose network the site cannot tell", async () => {
    const { deps, mail, a } = await site();
    await ask(deps, NEWCOMER);
    const code = lastCode(mail, NEWCOMER);
    expect((await complete(deps, code, "newcomer", { token: a.token })).json.error).toBe("credentials_not_allowed");
    const signed = await sessionOf(deps, a.userId);
    expect((await complete(deps, code, "newcomer", { headers: { cookie: signed.headers.cookie } })).json.error).toBe("signed_in");
    for (const path of ["/api/v1/signup/check", "/api/v1/signup/complete"]) {
      const unknown = await post(deps, path, { code, username: "newcomer" }, { app: from(null) });
      expect([unknown.status, unknown.json.error, unknown.json.detail], path).toEqual([403, "network_unknown", SIGNUP_SAYS.networkUnknown]);
    }
    const elsewhere = await send(deps, "POST", "/api/v1/signup/complete", { app: from(freshNet()), body: JSON.stringify({ code, username: "newcomer" }), headers: { "content-type": "application/json", origin: "https://evil.example.net" } });
    expect([elsewhere.status, elsewhere.json.error]).toEqual([403, "bad_origin"]);
    expect(await countOf(deps, "user")).toBe(2);
  });

  it("two links for one new address followed at once make one account; one link followed twice at once makes one too", async () => {
    const { deps, mail } = await site();
    await ask(deps, NEWCOMER);
    await ask(deps, NEWCOMER);
    const codes = mail.sent.map((m) => signupCodeIn(m.text)!);
    expect(new Set(codes).size).toBe(2);
    const [one, two] = await Promise.all([complete(deps, codes[0], "first-name"), complete(deps, codes[1], "second-name")]);
    expect([one.status, two.status].sort()).toEqual([200, 409]);
    expect([one, two].find((r) => r.status === 409)!.json.error).toBe("has_account");
    expect(await deps.db.all("SELECT email FROM user WHERE email = ?", [NEWCOMER])).toHaveLength(1);
    expect((await deps.db.first<{ n: number }>("SELECT coalesce(sum(count), 0) AS n FROM rate_counter WHERE bucket = 'signup_accounts_day'"))!.n).toBe(1);
    await ask(deps, "twice@example.com");
    const code = lastCode(mail, "twice@example.com");
    const both = await Promise.all([complete(deps, code, "twice-a"), complete(deps, code, "twice-b")]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 404]);
    expect(await deps.db.all("SELECT email FROM user WHERE email = 'twice@example.com'")).toHaveLength(1);
  });

  it("an address that got an account after its link was mailed answers has_account at the look-up and at the making", async () => {
    const { deps, mail } = await site();
    await ask(deps, NEWCOMER);
    const code = lastCode(mail, NEWCOMER);
    const other = await seedAccount(deps, {});
    await deps.db.run("UPDATE user SET email = ? WHERE id = ?", [NEWCOMER, other.userId]);
    for (const r of [await check(deps, code), await complete(deps, code, "newcomer")]) expect([r.status, r.json.error, r.json.detail]).toEqual([409, "has_account", SIGNUP_SAYS.hasAccount]);
  });
});

describe("a disabled or existing address", () => {
  it("an address the admin disabled never gets a sign-up link, and cannot make a second account", async () => {
    const { deps, mail, a } = await site();
    await deps.db.run("UPDATE user SET status = 'disabled' WHERE id = ?", [a.userId]);
    expect((await ask(deps, a.email)).text).toBe(OK);
    expect(mail.sent).toEqual([]);
    const { createSignupCode } = await import("../src/signup.ts");
    expect(await createSignupCode(deps, a.email)).toBeNull();
  });

  it("an account, the admin included, gets its sign-in link as before, never a sign-up link", async () => {
    const { deps, mail, admin, a } = await site();
    await ask(deps, admin!.email);
    await ask(deps, a.email);
    expect(mail.sent.map((m) => m.to)).toEqual([admin!.email, a.email]);
    for (const m of mail.sent) expect(m.text).toMatch(/\/signin\/link#c=dpl_[0-9a-f]{40}/);
  });
});

describe("the limits", () => {
  it("one address gets no more links than a sign-in would send it", async () => {
    const { deps, mail, clock } = await site();
    vi.spyOn(console, "error").mockImplementation(() => {});
    clock.now = NOW - (NOW % DAY);
    for (let i = 0; i < 4; i++) expect((await ask(deps, NEWCOMER)).text).toBe(OK);
    expect(mail.sent).toHaveLength(LIMITS_SIGNIN.linkRecipient.most);
    for (let q = 1; q < 12; q++) {
      clock.now += 900_000;
      for (let i = 0; i < 3; i++) await ask(deps, NEWCOMER);
    }
    // Ten requests counted in the day, one of them over its quarter hour: nine mails, and no more that day.
    expect(mail.sent).toHaveLength(9);
  });

  it("one network: every request counts, whatever the address; over ten an hour or forty a day only the sign-up mail is held back, and an account still gets its sign-in link; IPv6 counts as its /48", async () => {
    const { deps, mail, clock, a } = await site();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    clock.now = NOW - (NOW % DAY);
    const here = from("203.0.113.9");
    // Spread over the hour, so sign-in's own 10 a quarter hour per network (a 429) never meets them.
    const step = () => void (clock.now += 270_000);
    await ask(deps, a.email, { app: here });
    for (let i = 0; i < 9; i++) {
      step();
      await ask(deps, `new@n${i}.example`, { app: here });
    }
    expect(mail.sent).toHaveLength(10);
    // The eleventh and twelfth of the hour: the account still gets its sign-in link; the new address no sign-up mail.
    step();
    await ask(deps, a.email, { app: here });
    step();
    await ask(deps, "eleventh@n11.example", { app: here });
    expect(mail.sent.map((m) => m.to).slice(10)).toEqual([a.email]);
    expect(mail.sent.at(-1)!.text).toMatch(/\/signin\/link#c=dpl_/);
    expect(errors.mock.calls.filter((c) => c[0] === SIGNUP_LINES.network)).toHaveLength(1);
    // Another network is not held back.
    await ask(deps, "elsewhere@example.com", { app: from("198.51.100.4") });
    expect(mail.sent.at(-1)!.to).toBe("elsewhere@example.com");
    // Forty a day: twelve were counted in the first hour; ten an hour after that reach forty during the fourth.
    for (let h = 1; h <= 4; h++) {
      clock.now = NOW - (NOW % DAY) + h * 3_600_000;
      for (let i = 0; i < 10; i++) {
        step();
        await ask(deps, `new@h${h}-${i}.example`, { app: here });
      }
    }
    const signups = mail.sent.filter((m) => m.to.startsWith("new@h"));
    expect(signups).toHaveLength(LIMITS_SIGNUP.newNetworkDay.most - 12);
    // Past the day's forty the account still gets its sign-in link.
    step();
    await ask(deps, a.email, { app: here });
    expect(mail.sent.at(-1)!.to).toBe(a.email);
    // Two addresses in one IPv6 /48 share the count; another /48 does not.
    const v6 = await site();
    for (let i = 0; i < 10; i++) await ask(v6.deps, `v6-${i}@example.com`, { app: from(`2001:db8:1:${i.toString(16)}::1`) });
    await ask(v6.deps, "v6-over@example.com", { app: from("2001:db8:1:ffff::9") });
    await ask(v6.deps, "v6-other@example.com", { app: from("2001:db8:2::1") });
    expect(v6.mail.sent.map((m) => m.to)).toEqual([...Array.from({ length: 10 }, (_, i) => `v6-${i}@example.com`), "v6-other@example.com"]);
  });

  it("every request counts under its mail domain, whatever the address; over fifty a day only the sign-up mail is held back; the very large providers far more", async () => {
    const { deps, mail, clock, a } = await site();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    clock.now = NOW - (NOW % DAY);
    // An account and a new address of one domain move its one counter alike.
    const domainCounter = async () => (await counters(deps)).filter((c) => c.bucket === LIMITS_SIGNUP.domainDay.bucket);
    await ask(deps, a.email);
    const afterAccount = await domainCounter();
    await ask(deps, NEWCOMER);
    const afterNew = await domainCounter();
    expect(afterAccount).toHaveLength(1);
    expect(afterNew).toEqual([{ ...afterAccount[0], count: afterAccount[0].count + 1 }]);
    for (let i = 0; i < LIMITS_SIGNUP.domainDay.most + 2; i++) await ask(deps, `staff${i}@company.example`);
    expect(mail.sent.filter((m) => m.to.endsWith("@company.example"))).toHaveLength(LIMITS_SIGNUP.domainDay.most);
    expect(errors.mock.calls.filter((c) => c[0] === SIGNUP_LINES.domain)).toHaveLength(2);
    for (let i = 0; i < LIMITS_SIGNUP.domainDay.most + 2; i++) await ask(deps, `person${i}@gmail.com`);
    expect(mail.sent.filter((m) => m.to.endsWith("@gmail.com"))).toHaveLength(LIMITS_SIGNUP.domainDay.most + 2);
    expect(LIMITS_SIGNUP.bigDomainDay.most).toBeGreaterThan(LIMITS_SIGNUP.domainDay.most * 10);
    // An account of a domain over its count still gets its sign-in link.
    const staff = await seedAccount(deps, {});
    await deps.db.run("UPDATE user SET email = 'boss@company.example' WHERE id = ?", [staff.userId]);
    await ask(deps, "boss@company.example");
    expect(mail.sent.at(-1)!.to).toBe("boss@company.example");
  });

  it("one cap of link mails for the whole site, moved alike by a sign-in link and a sign-up mail; over it, neither goes", async () => {
    const { deps, mail, clock, a } = await site();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    clock.now = NOW - (NOW % 3_600_000);
    const cap = async () => (await counters(deps)).filter((c) => c.bucket === LIMITS_SIGNUP.linkMailSite.bucket && c.key === "site").map((c) => c.count);
    await ask(deps, NEWCOMER);
    expect(await cap()).toEqual([1]);
    await ask(deps, a.email);
    expect(await cap()).toEqual([2]);
    expect(LIMITS_SIGNUP.linkMailSite.most).toBe(300);
    await deps.db.run("UPDATE rate_counter SET count = ? WHERE bucket = ? AND key = 'site'", [LIMITS_SIGNUP.linkMailSite.most, LIMITS_SIGNUP.linkMailSite.bucket]);
    const before = mail.sent.length;
    expect((await ask(deps, "late@example.com")).text).toBe(OK);
    expect((await ask(deps, a.email)).text).toBe(OK);
    expect(mail.sent.length).toBe(before);
    expect(errors.mock.calls.filter((c) => c[0] === SIGNUP_LINES.hour)).toHaveLength(2);
  });

  it("the day's accounts used up: a new address is mailed that sign-up is paused, the answer stays the same, accounts still sign in, and an earlier link is paused at the look-up and the making", async () => {
    const { deps, mail, a } = await site({ ...OPEN, signup: { dailyLimit: 1 } });
    await ask(deps, NEWCOMER);
    await ask(deps, "second@example.com");
    const second = lastCode(mail, "second@example.com");
    expect((await complete(deps, lastCode(mail, NEWCOMER), "newcomer")).status).toBe(200);
    const kinds = recordKinds(deps);
    const net = "203.0.113.30";
    const paused = await ask(deps, "third@example.com", { app: answered(kinds, net) });
    const pausedCalls = split(kinds);
    const known = await ask(deps, a.email, { app: answered(kinds, net) });
    expect(seen(paused)).toEqual(seen(known));
    expect(split(kinds)).toEqual(pausedCalls);
    const notice = mail.sent.find((m) => m.to === "third@example.com")!;
    expect(notice.subject).toBe("Mythicshot sign-up is paused for today");
    expect(notice.text).not.toMatch(/https?:\/\//);
    expect(mail.sent.at(-1)!.text).toMatch(/\/signin\/link#c=/);
    for (const r of [await check(deps, second), await complete(deps, second, "second")]) expect([r.status, r.json.error, r.json.detail]).toEqual([409, "signup_paused", SIGNUP_SAYS.paused]);
    expect(await deps.db.first("SELECT 1 AS x FROM user WHERE email = 'second@example.com'")).toBeNull();
  });

  it("a limit of 0 closes sign-up: no mail at all to a new address, the same answer, and a link answers signup_closed with no today or tomorrow", async () => {
    const { deps, mail, a } = await site({ ...OPEN, signup: { dailyLimit: 0 } });
    expect(seen(await ask(deps, NEWCOMER))).toEqual(seen(await ask(deps, a.email)));
    expect(mail.sent.map((m) => m.to)).toEqual([a.email]);
    // A link mailed while the site still took accounts.
    await deps.db.run("INSERT INTO signup_code (hash, email, created_at, expires_at) VALUES (?, ?, ?, ?)", [await sha256("dpn_" + "1".repeat(40)), NEWCOMER, NOW, NOW + SIGNIN_CODE_MS]);
    for (const r of [await check(deps, "dpn_" + "1".repeat(40)), await complete(deps, "dpn_" + "1".repeat(40), "newcomer")]) expect([r.status, r.json.error]).toEqual([409, "signup_closed"]);
    expect(SIGNUP_SAYS.closed).not.toMatch(/today|tomorrow/i);
  });

  it("the page's two requests are counted per network", async () => {
    const { deps } = await site();
    const here = from("203.0.113.10");
    for (let i = 0; i < LIMITS_SIGNUP.codeNetwork.most; i++) expect((await check(deps, "dpn_" + "1".repeat(40), { app: here })).status).toBe(404);
    const over = await check(deps, "dpn_" + "1".repeat(40), { app: here });
    expect([over.status, over.json.error]).toEqual([429, "rate_limited"]);
    expect((await check(deps, "dpn_" + "1".repeat(40), { app: from("198.51.100.5") })).status).toBe(404);
  });
});

async function sha256(text: string): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))).map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("one trial per address", () => {
  async function billingSite(config: Partial<Config> = OPEN) {
    const s = await site({ ...config, billing: BILLING });
    s.deps.stripe = new FakeStripe();
    return s;
  }
  const standing = async (deps: Deps, email: string, now: number) => {
    const row = await deps.db.first<BillingRow>(`SELECT ${billingColumnsSql(deps.config)} FROM workspace JOIN membership m ON m.workspace_id = workspace.id JOIN user u ON u.id = m.user_id WHERE u.email = ?`, [email]);
    return standingOf(row!, now);
  };

  it("the fingerprint drops a +tag, and Gmail's dots and second domain; nothing else", () => {
    expect(trialFingerprint("Ma.Ra+work@GoogleMail.com")).toBe("mara@gmail.com");
    expect(trialFingerprint("ma.ra@gmail.com")).toBe("mara@gmail.com");
    expect(trialFingerprint("ma.ra+x@example.com")).toBe("ma.ra@example.com");
    // A "+tag" that is all there is before the @ stays: nothing would be left.
    expect(trialFingerprint("+tag@example.com")).toBe("+tag@example.com");
    expect(trialFingerprint("+@gmail.com")).toBe("+@gmail.com");
  });

  it("a removed address signs up again to an account whose trial is already over; only a keyed digest is kept, for 12 months", async () => {
    const { deps, mail, clock, admin } = await billingSite();
    const first = await signUp(deps, mail, "ma.ra+old@gmail.com", "newcomer");
    expect(await standing(deps, "ma.ra+old@gmail.com", clock.now)).toEqual({ kind: "trial", endsAt: NOW + 90 * DAY });
    clock.now += 10 * DAY;
    await removeAccount(deps, admin!.userId, first.userId, "newcomer");
    const kept = await deps.db.all<{ address_hash: string; trial_started_at: number; expires_at: number }>("SELECT address_hash, trial_started_at, expires_at FROM trial_used");
    expect(kept).toEqual([{ address_hash: (await trialAddressHash(deps.config, "mara@gmail.com"))!, trial_started_at: NOW, expires_at: clock.now + TRIAL_USED_KEPT_MS }]);
    expect(JSON.stringify(kept)).not.toMatch(/mara|gmail/);
    // Keyed by a key derived from the secret, not by the secret itself or by nothing.
    const plainMac = await (async () => {
      const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(BILLING.webhookSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      return Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("trial address\nmara@gmail.com")))).map((b) => b.toString(16).padStart(2, "0")).join("");
    })();
    expect(kept[0].address_hash).not.toBe(plainMac);
    expect(kept[0].address_hash).not.toBe(await sha256("mara@gmail.com"));
    // Another spelling of the same mailbox signs up: its trial is over at once.
    await signUp(deps, mail, "mara@googlemail.com", "newcomer-again");
    expect(await standing(deps, "mara@googlemail.com", clock.now)).toEqual({ kind: "trial_over", endedAt: clock.now });
    // A new address still gets its trial.
    await signUp(deps, mail, "fresh@example.com", "fresh");
    expect((await standing(deps, "fresh@example.com", clock.now)).kind).toBe("trial");
    // 12 months after the removal the sweep that rides on sign-in requests forgets it.
    clock.now += TRIAL_USED_KEPT_MS;
    await ask(deps, "someone@example.com");
    expect(await countOf(deps, "trial_used")).toBe(0);
  });

  it("an invite honours the record too, in both orders: removed after sign-up then invited, removed after an invite then signed up", async () => {
    const { deps, mail, clock, admin } = await billingSite();
    const first = await signUp(deps, mail, "one@example.com", "one");
    await removeAccount(deps, admin!.userId, first.userId, "one");
    expect((await invited(deps, mail, admin!.userId, "one@example.com", "one-again")).status).toBe(200);
    expect((await standing(deps, "one@example.com", clock.now)).kind).toBe("trial_over");

    expect((await invited(deps, mail, admin!.userId, "two@example.com", "two")).status).toBe(200);
    expect((await standing(deps, "two@example.com", clock.now)).kind).toBe("trial");
    const twoId = (await deps.db.first<{ id: string }>("SELECT id FROM user WHERE email = 'two@example.com'"))!.id;
    await removeAccount(deps, admin!.userId, twoId, "two");
    await signUp(deps, mail, "two@example.com", "two-again");
    expect((await standing(deps, "two@example.com", clock.now)).kind).toBe("trial_over");
  });

  it("the trial end is read whenever billing is on: open, then invite-only, then open again, the returning account's trial stays over", async () => {
    const { deps, mail, clock, admin } = await billingSite();
    const first = await signUp(deps, mail, NEWCOMER, "newcomer");
    await removeAccount(deps, admin!.userId, first.userId, "newcomer");
    const again = await signUp(deps, mail, NEWCOMER, "newcomer-again");
    const billing = async () => (await send(deps, "GET", "/api/v1/billing", { headers: { cookie: again.cookie } })).json.state;
    expect(await billing()).toBe("trial_over");
    deps.config = { ...deps.config, signup: undefined };
    delete (deps.config as { signup?: unknown }).signup;
    expect(await billing()).toBe("trial_over");
    expect((await standing(deps, NEWCOMER, clock.now)).kind).toBe("trial_over");
    deps.config = { ...deps.config, signup: { dailyLimit: SIGNUP_DAILY_DEFAULT } };
    expect(await billing()).toBe("trial_over");
  });

  it("a returning account is never told its trial ends: the billing sweep's first mail says it started without one", async () => {
    const { deps, mail, clock, admin } = await billingSite();
    const first = await signUp(deps, mail, NEWCOMER, "newcomer");
    await removeAccount(deps, admin!.userId, first.userId, "newcomer");
    await signUp(deps, mail, NEWCOMER, "newcomer-again");
    // A fresh trial for comparison, made 60 days before, so its 30-day mail is due too.
    const sent = mail.sent.length;
    clock.now += 60_000;
    await billingSweep(deps, { removal: false });
    const warnings = mail.sent.slice(sent).filter((m) => m.to === NEWCOMER);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].subject).toBe(TRIAL_USED_MAIL_WORDS.subject);
    expect(warnings[0].text).toContain("This address had a free trial before, so your account started without one.");
    expect(warnings[0].text).not.toMatch(/trial ends|ends in/i);
    // The dashboard agrees: the trial has ended.
    const session = await sessionOf(deps, (await deps.db.first<{ id: string }>("SELECT id FROM user WHERE email = ?", [NEWCOMER]))!.id);
    const state = (await send(deps, "GET", "/api/v1/billing", { headers: session.headers })).json;
    expect(state.state).toBe("trial_over");
  });

  it("a returning workspace is trial-over everywhere: its links are down from the first minute, and the storage mail treats it as read-only", async () => {
    const { deps, mail, clock, admin } = await billingSite();
    const first = await signUp(deps, mail, NEWCOMER, "newcomer");
    await removeAccount(deps, admin!.userId, first.userId, "newcomer");
    await signUp(deps, mail, NEWCOMER, "newcomer-again");
    const fresh = await signUp(deps, mail, "fresh@example.com", "fresh");
    void fresh;
    const wsOf = async (email: string) => (await deps.db.first<{ id: string }>("SELECT m.workspace_id AS id FROM membership m JOIN user u ON u.id = m.user_id WHERE u.email = ?", [email]))!.id;
    const up = async (email: string) => (await deps.db.first(`SELECT 1 AS x FROM workspace t WHERE t.id = ?${linksUpSql(deps.config, "t.id", clock.now)}`, [await wsOf(email)])) !== null;
    expect(await up(NEWCOMER)).toBe(false);
    expect(await up("fresh@example.com")).toBe(true);
    // Both over 80% of the trial's allowance: the fresh trial would be mailed, the returning one is read-only and is not.
    for (const email of [NEWCOMER, "fresh@example.com"]) {
      const ws = await wsOf(email);
      const tour = "tour_" + (email === NEWCOMER ? "1" : "2").repeat(24);
      await deps.db.run("INSERT INTO tour (id, workspace_id, title, slug, status, created_at, updated_at) VALUES (?, ?, 'T', ?, 'draft', ?, ?)", [tour, ws, (email === NEWCOMER ? "a" : "b").repeat(10), clock.now, clock.now]);
      await deps.db.run("INSERT INTO chapter (id, tour_id, title, position) VALUES (?, ?, 'C', 0)", ["ch_" + tour.slice(5), tour]);
      await deps.db.run("INSERT INTO step (id, tour_id, chapter_id, position, image_key, image_type, width, height, bytes, click_x, click_y, notes) VALUES (?, ?, ?, 0, 'u/s.png', 'png', 10, 10, ?, 1, 1, '[]')", ["st_" + tour.slice(5), tour, "ch_" + tour.slice(5), 95 * 1024 * 1024]);
    }
    expect((await checkStorage(deps, await wsOf(NEWCOMER), { dryRun: true })).did).toBe("skipped");
    expect((await checkStorage(deps, await wsOf("fresh@example.com"), { dryRun: true })).did).toBe("would_send");
  });

  it("without billing nothing is kept at a removal", async () => {
    const { deps, mail, admin } = await site();
    const first = await signUp(deps, mail, NEWCOMER, "newcomer");
    await removeAccount(deps, admin!.userId, first.userId, "newcomer");
    expect(await countOf(deps, "trial_used")).toBe(0);
  });
});

describe("a new account's workspace is its own", () => {
  it("sees nothing of any other workspace", async () => {
    const { deps, mail, a } = await site();
    const other = await seedWorkspace(deps, "Other");
    await deps.db.run("INSERT INTO tour (id, workspace_id, title, slug, status, created_at, updated_at) VALUES ('tour_00000000000000000000000a', ?, 'Theirs', 'theirsslug', 'draft', ?, ?)", [other.workspaceId, NOW, NOW]);
    const { cookie } = await signUp(deps, mail, NEWCOMER, "newcomer");
    const tours = await send(deps, "GET", "/api/v1/tours", { headers: { cookie } });
    expect([tours.status, tours.json.tours]).toEqual([200, []]);
    for (const kind of ["image", "clip"]) {
      const media = await send(deps, "GET", `/api/v1/media?kind=${kind}`, { headers: { cookie } });
      expect(media.status).toBe(200);
      expect(JSON.stringify(media.json)).not.toContain("med_");
    }
    expect((await send(deps, "GET", "/api/v1/tours/tour_00000000000000000000000a/chapters", { headers: { cookie } })).status).toBe(404);
    expect((await send(deps, "GET", "/api/v1/usage", { headers: { cookie } })).json.tours).toBe(0);
    const ownWs = (await send(deps, "GET", "/api/v1/session", { headers: { cookie } })).json.workspace.id;
    expect([other.workspaceId, a.workspaceId]).not.toContain(ownWs);
    expect(await deps.db.all("SELECT user_id FROM membership WHERE workspace_id = ?", [ownWs])).toHaveLength(1);
  });
});

describe("on a database before migration 0044, with billing on", () => {
  it("sign-in's sweep, an invite and an account's removal work as before: nothing of 0044 is needed, and the migration then finds it as it was", async () => {
    const before = await makeDepsBefore((n) => n < "0044", { ...INVITE, billing: BILLING });
    const { deps, mail } = before;
    deps.stripe = new FakeStripe();
    const admin = await seedAccount(deps, { admin: true, username: "boss" });
    const a = await seedAccount(deps, { username: "alice" });
    // The sweep rides on a link request, and the account still gets its link.
    expect((await ask(deps, a.email)).text).toBe(OK);
    expect(mail.sent.map((m) => m.to)).toEqual([a.email]);
    // An invite, then the account's removal: the last batch goes without the trial's record.
    expect((await invited(deps, mail, admin.userId, "invitee@example.com", "invitee")).status).toBe(200);
    const id = (await deps.db.first<{ id: string }>("SELECT id FROM user WHERE email = 'invitee@example.com'"))!.id;
    await removeAccount(deps, admin.userId, id, "invitee");
    // Billing's own reads take the text of before.
    const session = await sessionOf(deps, a.userId);
    expect((await send(deps, "GET", "/api/v1/billing", { headers: session.headers })).status).toBe(200);
    expect(await before.migrate()).toEqual([...AFTER_0043]);
    expect(await countOf(deps, "trial_used")).toBe(0);
  });
});

describe("usernames equal but for hyphens, when the guard of migration 0044 decides in a race", () => {
  /** Deps whose next batch first gives another account `name`, as a request landing between the read and the write would. */
  function racing(deps: Deps, otherId: string, name: string): void {
    const db = deps.db;
    let done = false;
    deps.db = {
      ...db,
      all: (sql, params) => db.all(sql, params),
      first: (sql, params) => db.first(sql, params),
      run: (sql, params) => db.run(sql, params),
      batch: async (stmts) => {
        if (!done && stmts.some((x) => /INSERT INTO user|UPDATE user SET email = \?, username = \?/.test(x.sql))) {
          done = true;
          await db.run("UPDATE user SET username = ? WHERE id = ?", [name, otherId]);
        }
        return db.batch(stmts);
      },
    };
  }

  it("accepting an invite answers username_taken, and nothing is made", async () => {
    const { deps, mail, admin } = await site();
    const headers = { ...(await sessionOf(deps, admin!.userId)).headers, "content-type": "application/json" };
    expect((await send(deps, "POST", "/api/v1/admin/invites", { headers, body: JSON.stringify({ email: "invitee@example.com" }) })).status).toBe(201);
    const code = (mail.sent.at(-1)!.text.match(/dpi_[0-9a-f]{40}/) ?? [""])[0];
    const other = await seedAccount(deps, {});
    racing(deps, other.userId, "new-comer");
    const r = await post(deps, "/api/v1/invite/accept", { code, username: "newcomer" });
    expect([r.status, r.json.error]).toEqual([409, "username_taken"]);
    expect(await deps.db.first("SELECT 1 AS x FROM user WHERE email = 'invitee@example.com'")).toBeNull();
  });

  it("making an account from a sign-up link answers username_taken, and gives the day's count back", async () => {
    const { deps, mail } = await site();
    await ask(deps, NEWCOMER);
    const code = lastCode(mail, NEWCOMER);
    const other = await seedAccount(deps, {});
    racing(deps, other.userId, "new-comer");
    const r = await complete(deps, code, "newcomer");
    expect([r.status, r.json.error]).toEqual([409, "username_taken"]);
    expect((await deps.db.first<{ n: number }>("SELECT coalesce(sum(count), 0) AS n FROM rate_counter WHERE bucket = 'signup_accounts_day'"))!.n).toBe(0);
  });

  it("the first admin's claim answers username_taken, for a name taken before the read and one taken in the race", async () => {
    const { deps } = await site(INVITE, { admin: false });
    const owner = await seedAccount(deps, {});
    await deps.db.run("INSERT INTO setup (id, workspace_id, completed_at) VALUES (1, ?, ?)", [owner.workspaceId, NOW]);
    const other = await seedAccount(deps, {});
    await deps.db.run("UPDATE user SET username = 'ma-ra' WHERE id = ?", [other.userId]);
    expect(await claimFirstAdmin(deps, { email: "owner@example.com", username: "mara" })).toEqual({ ok: false, problem: "username_taken" });
    racing(deps, other.userId, "rob-in");
    expect(await claimFirstAdmin(deps, { email: "owner@example.com", username: "robin" })).toEqual({ ok: false, problem: "username_taken" });
    expect(await deps.db.first("SELECT 1 AS x FROM user WHERE is_admin = 1")).toBeNull();
  });
});
