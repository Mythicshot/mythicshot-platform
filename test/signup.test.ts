// Open sign-up (src/signup.ts, the SIGNUP setting): the setting, the sign-in page and its answers on
// both settings, the sign-up link and its page's two requests, the limits, the paused day, one trial
// per address across a removal, a disabled address, two links followed at once, and a new account
// seeing nothing of any other workspace. Runs on both targets. No mail is sent: every mailer here is
// the fake one.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, seedAccount, seedWorkspace } from "#harness";
import { createApp } from "../src/app.ts";
import { standingOf, type BillingRow } from "../src/billing-rules.ts";
import { billingColumnsSql } from "../src/billing-rules.ts";
import { setClientAddress } from "../src/client.ts";
import type { Config, Db, Deps } from "../src/ports.ts";
import { LIMITS_SIGNIN, LIMITS_SIGNUP } from "../src/rate.ts";
import { SESSION_COOKIE, SIGNIN_CODE_MS } from "../src/sessions.ts";
import { SIGNIN_HTML } from "../src/signin/page.ts";
import { OPEN_SIGNIN_HTML } from "../src/signin/signup-page.ts";
import { SIGNUP_DAILY_DEFAULT, signupSetting, trialAddressHash } from "../src/signup.ts";
import { OPEN_SIGNIN_WORDS, SIGNUP_LIMIT_UNUSABLE, SIGNUP_LINES, SIGNUP_UNUSABLE } from "../src/signup-words.ts";
import { ORIGIN, send, type Call, type SendOptions } from "./bundle.ts";
import { BILLING, FakeStripe, sessionOf } from "./fake-stripe.ts";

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

/** The app with the client address an entry would have set. */
const from = (address: string) => (deps: Deps) => ({
  fetch: (req: Request) => {
    setClientAddress(req, address);
    return createApp(deps).fetch(req);
  },
});

/** A POST of JSON as the site's own page sends it. */
function post(deps: Deps, path: string, body: unknown, more: SendOptions = {}): Promise<Call> {
  return send(deps, "POST", path, { ...more, body: JSON.stringify(body), headers: { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin", ...more.headers } });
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

/** Records the kind of every database call (and with `statements`, its SQL) from now on. */
function recordKinds(deps: Deps, statements?: string[]): string[] {
  const kinds: string[] = [];
  const db = deps.db;
  const note = (kind: string, sql: string) => (kinds.push(kind), statements?.push(`${kind} ${sql.replace(/\s+/g, " ").trim()}`));
  const wrapped: Db = {
    all: (sql, params) => (note("all", sql), db.all(sql, params)),
    first: (sql, params) => (note("first", sql), db.first(sql, params)),
    run: (sql, params) => (note("run", sql), db.run(sql, params)),
    batch: (stmts) => (note("batch", stmts.map((x) => x.sql).join("; ")), db.batch(stmts)),
  };
  deps.db = wrapped;
  return kinds;
}

const ANSWER = "| answer";
/** The app that marks the moment it handed its answer back, with the client address given. */
const answered = (list: string[], address?: string) => (deps: Deps) => ({
  fetch: async (req: Request) => {
    if (address !== undefined) setClientAddress(req, address);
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

describe("the SIGNUP setting", () => {
  it("only open opens sign-up; anything else is invite-only, with one line that never holds the value", () => {
    expect(signupSetting("open", undefined)).toEqual({ signup: { dailyLimit: 200 }, problems: [] });
    for (const quiet of [undefined, null, "", "invite"]) expect(signupSetting(quiet, "5")).toEqual({ signup: null, problems: [] });
    for (const odd of ["Open", " open", "yes", "on", 1, true]) {
      const read = signupSetting(odd, undefined);
      expect(read).toEqual({ signup: null, problems: [SIGNUP_UNUSABLE] });
    }
    expect(SIGNUP_UNUSABLE).toContain("SIGNUP");
    expect(SIGNUP_UNUSABLE).not.toMatch(/yes|Open/);
  });

  it("SIGNUP_DAILY_LIMIT is a whole number from 0 to 100000, else 200 with its line; on an invite-only site it is not read", () => {
    expect(signupSetting("open", "0")).toEqual({ signup: { dailyLimit: 0 }, problems: [] });
    expect(signupSetting("open", "100000")).toEqual({ signup: { dailyLimit: 100000 }, problems: [] });
    expect(signupSetting("open", "")).toEqual({ signup: { dailyLimit: 200 }, problems: [] });
    for (const bad of ["100001", "-1", "5.5", " 5", "lots", 7]) expect(signupSetting("open", bad)).toEqual({ signup: { dailyLimit: 200 }, problems: [SIGNUP_LIMIT_UNUSABLE] });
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
  it("never says invite-only, words sign-up, and keeps the same form and script", async () => {
    const { deps } = await site(OPEN);
    const page = await send(deps, "GET", "/signin");
    expect(page.status).toBe(200);
    expect(page.text).not.toMatch(/invite/i);
    expect(page.text).toContain(OPEN_SIGNIN_WORDS.heading);
    expect(page.text).toContain(OPEN_SIGNIN_WORDS.lead);
    expect(page.text).toContain(OPEN_SIGNIN_WORDS.button);
    expect(page.text).toContain(OPEN_SIGNIN_WORDS.sentAfter);
    expect(page.text).not.toContain("has an account, a sign-in link");
    // The same ids the script needs, and the same script.
    for (const id of ['id="ask-form"', 'id="email"', 'id="ask-button"', 'id="ask-message"', 'id="sent-to"', 'id="again"', 'src="/signin/signin.js"']) expect(OPEN_SIGNIN_HTML, id).toContain(id);
    // An INVITE_CONTACT is not shown either.
    const withContact = await site({ ...OPEN, inviteContact: "hello@example.com" });
    expect((await send(withContact.deps, "GET", "/signin")).text).not.toContain("hello@example.com");
  });
});

describe("asking for a link with open sign-up", () => {
  it("answers the same for an account and for an address with none: status, body, headers, and the database calls before and after the answer", async () => {
    const { deps, mail, a } = await site();
    const kinds = recordKinds(deps);
    const known = await ask(deps, a.email, { app: answered(kinds) });
    const knownCalls = split(kinds);
    const stranger = await ask(deps, NEWCOMER, { app: answered(kinds) });
    const strangerCalls = split(kinds);
    expect(seen(stranger)).toEqual(seen(known));
    expect(seen(known)).toEqual({ status: 200, headers: [["cache-control", "no-store"], ["content-type", "application/json"], ["x-content-type-options", "nosniff"]], body: OK });
    expect(strangerCalls.before).toEqual(knownCalls.before);
    expect(strangerCalls.after).toEqual(knownCalls.after);
    // Two counts per recipient, the read, the day's accounts, the mail cap, the two sweeps; then one write and one batch.
    expect(knownCalls.before).toEqual(["first", "first", "first", "first", "first", "batch", "run"]);
    expect(knownCalls.after).toEqual(["run", "batch"]);
    // A disabled account's address, which gets nothing, answers the same too.
    const b = await seedAccount(deps, { username: "bert" });
    await deps.db.run("UPDATE user SET status = 'disabled' WHERE id = ?", [b.userId]);
    kinds.length = 0;
    const disabled = await ask(deps, b.email, { app: answered(kinds) });
    const disabledCalls = split(kinds);
    expect(seen(disabled)).toEqual(seen(known));
    expect(disabledCalls).toEqual(knownCalls);
    // With a known network each makes the same three calls more: the link limit first, then the two counts of new addresses.
    const knownThere = await ask(deps, a.email, { app: answered(kinds, "203.0.113.7") });
    const knownThereCalls = split(kinds);
    const strangerThere = await ask(deps, "other-new@example.com", { app: answered(kinds, "203.0.113.7") });
    expect(seen(strangerThere)).toEqual(seen(knownThere));
    expect(split(kinds)).toEqual(knownThereCalls);
    expect(knownThereCalls.before).toEqual(["first", "first", "first", "first", "first", "first", "first", "first", "batch", "run"]);
    // And they really were different: a sign-in mail to the account, a sign-up mail to each new address, nothing to the disabled one.
    expect(mail.sent.map((m) => m.to)).toEqual([a.email, NEWCOMER, a.email, "other-new@example.com"]);
    expect(mail.sent.map((m) => (signupCodeIn(m.text) === null ? "signin" : "signup"))).toEqual(["signin", "signup", "signin", "signup"]);
  });

  it("before the link is followed nothing exists but one pending-link row: no account, workspace, session or count of accounts", async () => {
    const { deps, mail } = await site();
    const tables = ["user", "workspace", "membership", "session", "signin_method", "api_token", "audit", "signin_code"];
    const before = await Promise.all(tables.map((t) => countOf(deps, t)));
    await ask(deps, NEWCOMER);
    expect(await Promise.all(tables.map((t) => countOf(deps, t)))).toEqual(before);
    const rows = await deps.db.all<{ email: string; expires_at: number; created_at: number; used_at: number | null }>("SELECT email, created_at, expires_at, used_at FROM signup_code");
    expect(rows).toEqual([{ email: NEWCOMER, created_at: NOW, expires_at: NOW + SIGNIN_CODE_MS, used_at: null }]);
    // Only the digest of the code is stored.
    const code = lastCode(mail, NEWCOMER);
    expect(JSON.stringify(await deps.db.all("SELECT * FROM signup_code"))).not.toContain(code);
    expect(await countOf(deps, "rate_counter")).toBeGreaterThan(0);
    expect(await deps.db.first("SELECT 1 AS x FROM rate_counter WHERE bucket = 'signup_accounts_day'")).toBeNull();
    // Looking the code up changes nothing either.
    const looked = await check(deps, code);
    expect([looked.status, looked.json]).toEqual([200, { email: NEWCOMER, expires_at: NOW + SIGNIN_CODE_MS }]);
    expect(await Promise.all(tables.map((t) => countOf(deps, t)))).toEqual(before);
    expect((await deps.db.first<{ used_at: number | null }>("SELECT used_at FROM signup_code"))!.used_at).toBeNull();
  });

  it("the mail holds the sign-up link on the configured address once, and no address of anyone else", async () => {
    const { deps, mail } = await site();
    await ask(deps, `  ${NEWCOMER.toUpperCase()} `);
    expect(mail.sent).toHaveLength(1);
    const m = mail.sent[0];
    expect(m.to).toBe(NEWCOMER);
    expect(m.subject).toBe("Finish making your Mythicshot account");
    expect(m.text.split("\n").filter((l) => l.includes("://"))).toEqual([expect.stringMatching(/^https:\/\/tours\.example\.com\/signup#dpn_[0-9a-f]{40}$/)]);
  });

  it("an obviously invalid address is refused as before, and nothing is counted or stored", async () => {
    const { deps, mail } = await site();
    for (const bad of ["", "nobody", "a@b", "x@localhost", "two@@example.com"]) {
      const r = await ask(deps, bad);
      expect([r.status, r.text], bad).toEqual([400, '{"error":"bad_email"}']);
    }
    expect(mail.sent).toEqual([]);
    expect(await countOf(deps, "signup_code")).toBe(0);
  });

  it("a site without an admin (before setup) makes no account and sends no sign-up link", async () => {
    const { deps, mail } = await site(OPEN, { admin: false });
    const r = await ask(deps, NEWCOMER);
    expect([r.status, r.text]).toEqual([200, OK]);
    expect(mail.sent).toEqual([]);
    expect(await countOf(deps, "signup_code")).toBe(0);
  });
});

describe("following the link", () => {
  it("makes the account, its workspace and a session exactly as accepting an invite does, and the terms screen comes first", async () => {
    const { deps, mail, admin } = await site();
    await ask(deps, NEWCOMER);
    const code = lastCode(mail, NEWCOMER);
    const made = await complete(deps, code, "newcomer", { headers: { "user-agent": "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0" } });
    expect([made.status, made.text]).toEqual([200, OK]);
    const cookie = made.headers.getSetCookie();
    expect(cookie).toHaveLength(1);
    expect(cookie[0]).toMatch(new RegExp(`^${SESSION_COOKIE}=dps_[0-9a-f]{64}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=34560000$`));
    const user = await deps.db.first<{ id: string; email: string; username: string; status: string; is_admin: number }>("SELECT id, email, username, status, is_admin FROM user WHERE email = ?", [NEWCOMER]);
    expect(user).toMatchObject({ email: NEWCOMER, username: "newcomer", status: "active", is_admin: 0 });
    const ws = await deps.db.first<{ id: string; name: string; storage_allowance_bytes: number | null; billing_trial: number; trial_ends_at: number | null }>(
      "SELECT w.id, w.name, w.storage_allowance_bytes, w.billing_trial, w.trial_ends_at FROM workspace w JOIN membership m ON m.workspace_id = w.id WHERE m.user_id = ? AND m.role = 'owner'",
      [user!.id],
    );
    // No billing here: exempt, as an invited account's workspace on such a site.
    expect(ws).toMatchObject({ name: "newcomer", storage_allowance_bytes: null, billing_trial: 0, trial_ends_at: null });
    expect(await deps.db.first("SELECT 1 AS x FROM signin_method WHERE user_id = ? AND kind = 'email_link'", [user!.id])).not.toBeNull();
    const events = await deps.db.all<{ event: string; user_id: string; workspace_id: string }>("SELECT event, user_id, workspace_id FROM audit WHERE user_id = ? ORDER BY event", [user!.id]);
    expect(events).toEqual([{ event: "signin", user_id: user!.id, workspace_id: ws!.id }, { event: "signup_completed", user_id: user!.id, workspace_id: ws!.id }]);
    // The session works.
    const secret = cookie[0].split(";")[0].split("=")[1];
    const session = await send(deps, "GET", "/api/v1/session", { headers: { cookie: `${SESSION_COOKIE}=${secret}` } });
    expect(session.status).toBe(200);
    expect(session.json.account).toMatchObject({ email: NEWCOMER, username: "newcomer", admin: false });
    // With terms published, the new account meets the terms screen first, as an invited one does.
    await deps.db.run("INSERT INTO terms_version (id, seq, title, version_label, points, links, body, sha256, published_at) VALUES (?, 1, 'Terms', 'v1', '[]', '[]', 'Terms.', ?, ?)", ["trm_" + "0".repeat(24), "a".repeat(64), NOW]);
    const held = await send(deps, "GET", "/api/v1/tours", { headers: { cookie: `${SESSION_COOKIE}=${secret}` } });
    expect([held.status, held.json?.error]).toEqual([403, "terms_required"]);
    void admin;
  });

  it("a link works once and for 15 minutes; a code that cannot be used gets the one answer, whatever the username", async () => {
    const { deps, mail, clock } = await site();
    await ask(deps, NEWCOMER);
    const code = lastCode(mail, NEWCOMER);
    expect((await complete(deps, code, "newcomer")).status).toBe(200);
    const again = await complete(deps, code, "another");
    expect([again.status, again.json.error]).toEqual([404, "signup_invalid"]);
    expect([(await check(deps, code)).status]).toEqual([404]);
    // Expired: a new address's link 15 minutes on.
    await ask(deps, "late@example.com");
    const late = lastCode(mail, "late@example.com");
    clock.now += SIGNIN_CODE_MS;
    for (const r of [await check(deps, late), await complete(deps, late, "late"), await complete(deps, late, "BAD NAME"), await complete(deps, "dpn_" + "0".repeat(40), "late"), await complete(deps, "dpl_" + "0".repeat(40), "late")]) {
      expect([r.status, r.json.error]).toEqual([404, "signup_invalid"]);
    }
    expect(await deps.db.first("SELECT 1 AS x FROM user WHERE email = 'late@example.com'")).toBeNull();
    // A day after it expired, the sweep that rides on link requests removes its row.
    clock.now += DAY;
    await ask(deps, "someone@example.com");
    expect(await deps.db.all("SELECT email FROM signup_code WHERE email IN ('late@example.com', ?)", [NEWCOMER])).toEqual([]);
  });

  it("the username is checked as an invite's; a refused one uses nothing up", async () => {
    const { deps, mail } = await site();
    await ask(deps, NEWCOMER);
    const code = lastCode(mail, NEWCOMER);
    expect((await complete(deps, code, "Bad Name")).json.error).toBe("bad_username");
    expect((await complete(deps, code, "admin")).json.error).toBe("reserved_username");
    expect((await complete(deps, code, "alice")).json.error).toBe("username_taken");
    expect(await countOf(deps, "user")).toBe(2);
    expect((await complete(deps, code, "newcomer")).status).toBe(200);
  });

  it("refuses a token and a signed-in browser, as an invite's requests do", async () => {
    const { deps, mail, a } = await site();
    await ask(deps, NEWCOMER);
    const code = lastCode(mail, NEWCOMER);
    const withToken = await complete(deps, code, "newcomer", { token: a.token });
    expect([withToken.status, withToken.json.error]).toEqual([400, "credentials_not_allowed"]);
    const signed = await sessionOf(deps, a.userId);
    const inBrowser = await complete(deps, code, "newcomer", { headers: { cookie: signed.headers.cookie } });
    expect([inBrowser.status, inBrowser.json.error]).toEqual([409, "signed_in"]);
    // From another origin: refused before anything.
    const elsewhere = await send(deps, "POST", "/api/v1/signup/complete", { body: JSON.stringify({ code, username: "newcomer" }), headers: { "content-type": "application/json", origin: "https://evil.example.net" } });
    expect([elsewhere.status, elsewhere.json.error]).toEqual([403, "bad_origin"]);
    expect(await countOf(deps, "user")).toBe(2);
  });

  it("two links for one new address followed at once make one account", async () => {
    const { deps, mail } = await site();
    await ask(deps, NEWCOMER);
    await ask(deps, NEWCOMER);
    const codes = mail.sent.map((m) => signupCodeIn(m.text)!);
    expect(new Set(codes).size).toBe(2);
    const [one, two] = await Promise.all([complete(deps, codes[0], "first-name"), complete(deps, codes[1], "second-name")]);
    expect([one.status, two.status].sort()).toEqual([200, 409]);
    expect([one, two].find((r) => r.status === 409)!.json.error).toBe("has_account");
    expect(await deps.db.all("SELECT email FROM user WHERE email = ?", [NEWCOMER])).toHaveLength(1);
    expect(await countOf(deps, "workspace")).toBe(3);
    // The day's count holds one account, the one made.
    expect((await deps.db.first<{ n: number }>("SELECT coalesce(sum(count), 0) AS n FROM rate_counter WHERE bucket = 'signup_accounts_day'"))!.n).toBe(1);
    // One link followed twice at once: one account too.
    await ask(deps, "twice@example.com");
    const code = lastCode(mail, "twice@example.com");
    const both = await Promise.all([complete(deps, code, "twice-a"), complete(deps, code, "twice-b")]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 404]);
    expect(await deps.db.all("SELECT email FROM user WHERE email = 'twice@example.com'")).toHaveLength(1);
  });

  it("an address that got an account (an invite accepted) after its link was mailed answers has_account", async () => {
    const { deps, mail } = await site();
    await ask(deps, NEWCOMER);
    const code = lastCode(mail, NEWCOMER);
    await seedAccountWith(deps, NEWCOMER);
    for (const r of [await check(deps, code), await complete(deps, code, "newcomer")]) expect([r.status, r.json.error]).toEqual([409, "has_account"]);
  });
});

/** An account with this exact address, as another way of making one would leave it. */
async function seedAccountWith(deps: Deps, email: string): Promise<{ userId: string }> {
  const made = await seedAccount(deps, {});
  await deps.db.run("UPDATE user SET email = ? WHERE id = ?", [email, made.userId]);
  return made;
}

describe("a disabled or existing address", () => {
  it("an address the admin disabled never gets a sign-up link, and cannot make a second account", async () => {
    const { deps, mail, a } = await site();
    await deps.db.run("UPDATE user SET status = 'disabled' WHERE id = ?", [a.userId]);
    const r = await ask(deps, a.email);
    expect([r.status, r.text]).toEqual([200, OK]);
    expect(mail.sent).toEqual([]);
    expect(await countOf(deps, "signup_code")).toBe(0);
    // Even a code stored for it by hand cannot make one.
    const { createSignupCode } = await import("../src/signup.ts");
    expect(await createSignupCode(deps, a.email)).toBeNull();
  });

  it("an account, the admin included, gets its sign-in link as before, never a sign-up link", async () => {
    const { deps, mail, admin, a } = await site();
    await ask(deps, admin!.email);
    await ask(deps, a.email);
    expect(mail.sent.map((m) => m.to)).toEqual([admin!.email, a.email]);
    for (const m of mail.sent) {
      expect(m.text).toMatch(/\/signin\/link#c=dpl_[0-9a-f]{40}/);
      expect(signupCodeIn(m.text)).toBeNull();
    }
  });
});

describe("the limits", () => {
  it("one address gets no more links than a sign-in would send it: three a quarter hour, ten a day", async () => {
    const { deps, mail, clock } = await site();
    vi.spyOn(console, "error").mockImplementation(() => {});
    clock.now = NOW - (NOW % DAY);
    for (let i = 0; i < 3; i++) expect((await ask(deps, NEWCOMER)).text).toBe(OK);
    expect(mail.sent).toHaveLength(LIMITS_SIGNIN.linkRecipient.most);
    // The fourth in the quarter hour sends nothing (and counts towards the day, as every request does).
    clock.now += 900_000;
    for (let i = 0; i < 4; i++) expect((await ask(deps, NEWCOMER)).text).toBe(OK);
    expect(mail.sent).toHaveLength(6);
    for (let q = 2; q < 12; q++) {
      clock.now += 900_000;
      for (let i = 0; i < 3; i++) await ask(deps, NEWCOMER);
    }
    // Ten requests counted in the day, one of them over its quarter hour: nine mails, and no more that day.
    expect(mail.sent).toHaveLength(9);
    expect(mail.sent.length).toBeLessThanOrEqual(LIMITS_SIGNIN.linkRecipientDay.most);
  });

  it("one network asks for at most five new addresses an hour and twenty a day; accounts it asks for are not counted; it answers as always", async () => {
    const { deps, mail, clock, a } = await site();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const here = from("203.0.113.9");
    clock.now = NOW - (NOW % 3_600_000);
    for (let i = 0; i < 7; i++) expect((await ask(deps, `new-${i}@example.com`, { app: here })).text).toBe(OK);
    expect(mail.sent).toHaveLength(LIMITS_SIGNUP.newNetwork.most);
    expect(errors.mock.calls.filter((c) => c[0] === SIGNUP_LINES.network)).toHaveLength(2);
    // An account asked for from that network still gets its link.
    await ask(deps, a.email, { app: here });
    expect(mail.sent.at(-1)!.to).toBe(a.email);
    // Another network is not held back.
    await ask(deps, "elsewhere@example.com", { app: from("198.51.100.4") });
    expect(mail.sent.at(-1)!.to).toBe("elsewhere@example.com");
    // Hour after hour, twenty a day from the first network.
    for (let h = 1; h < 6; h++) {
      clock.now += 3_600_000;
      for (let i = 0; i < 5; i++) await ask(deps, `new-${h}-${i}@example.com`, { app: here });
    }
    // Every request for a new address counts towards the day, the two over the first hour's limit too:
    // twenty requests counted, eighteen mails, and none after that day's twentieth.
    const fromHere = mail.sent.filter((m) => m.to.startsWith("new-"));
    expect(fromHere).toHaveLength(LIMITS_SIGNUP.newNetworkDay.most - 2);
  });

  it("the sign-up mails have an hourly cap of their own, apart from sign-in's", async () => {
    const { deps, mail, clock, a } = await site();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    clock.now = NOW - (NOW % 3_600_000);
    await deps.db.run("INSERT INTO rate_counter (bucket, key, window_start, count) VALUES (?, 'site', ?, ?)", [LIMITS_SIGNUP.mailSite.bucket, clock.now, LIMITS_SIGNUP.mailSite.most]);
    expect((await ask(deps, NEWCOMER)).text).toBe(OK);
    expect(mail.sent).toEqual([]);
    expect(errors.mock.calls).toEqual([[SIGNUP_LINES.hour]]);
    // Sign-in mails still go.
    await ask(deps, a.email);
    expect(mail.sent.map((m) => m.to)).toEqual([a.email]);
  });

  it("the day's new accounts used up: a new address is mailed that sign-up is paused, the answer stays the same, accounts still sign in, and an earlier link is refused", async () => {
    const { deps, mail, a } = await site({ ...OPEN, signup: { dailyLimit: 1 } });
    await ask(deps, NEWCOMER);
    await ask(deps, "second@example.com");
    const second = lastCode(mail, "second@example.com");
    expect((await complete(deps, lastCode(mail, NEWCOMER), "newcomer")).status).toBe(200);
    // The ceiling is reached.
    const kinds = recordKinds(deps);
    const paused = await ask(deps, "third@example.com", { app: answered(kinds) });
    const pausedCalls = split(kinds);
    const known = await ask(deps, a.email, { app: answered(kinds) });
    const knownCalls = split(kinds);
    expect(seen(paused)).toEqual(seen(known));
    expect(pausedCalls).toEqual(knownCalls);
    const notice = mail.sent.find((m) => m.to === "third@example.com")!;
    expect(notice.subject).toBe("Mythicshot sign-up is paused for today");
    expect(notice.text).not.toMatch(/https?:\/\//);
    expect(signupCodeIn(notice.text)).toBeNull();
    expect(await deps.db.first("SELECT 1 AS x FROM signup_code WHERE email = 'third@example.com'")).toBeNull();
    expect(mail.sent.at(-1)!.to).toBe(a.email);
    expect(mail.sent.at(-1)!.text).toMatch(/\/signin\/link#c=/);
    // The link mailed before the ceiling was reached: paused, and nothing made.
    const refused = await complete(deps, second, "second");
    expect([refused.status, refused.json.error]).toEqual([409, "signup_paused"]);
    expect(await deps.db.first("SELECT 1 AS x FROM user WHERE email = 'second@example.com'")).toBeNull();
  });

  it("a ceiling of 0 pauses sign-up from the start; the next day opens it again", async () => {
    const { deps, mail, clock } = await site({ ...OPEN, signup: { dailyLimit: 0 } });
    await ask(deps, NEWCOMER);
    expect(mail.sent[0].subject).toBe("Mythicshot sign-up is paused for today");
    const limited = await site({ ...OPEN, signup: { dailyLimit: 1 } });
    limited.clock.now = NOW - (NOW % DAY);
    await ask(limited.deps, "one@example.com");
    expect((await complete(limited.deps, lastCode(limited.mail, "one@example.com"), "one")).status).toBe(200);
    await ask(limited.deps, "two@example.com");
    expect(limited.mail.sent.at(-1)!.subject).toBe("Mythicshot sign-up is paused for today");
    limited.clock.now += DAY;
    await ask(limited.deps, "two@example.com");
    expect((await complete(limited.deps, lastCode(limited.mail, "two@example.com"), "two")).status).toBe(200);
    void clock;
  });

  it("the page's two requests are counted per network, and all unknown networks together", async () => {
    const { deps } = await site();
    const here = from("203.0.113.10");
    for (let i = 0; i < LIMITS_SIGNUP.codeNetwork.most; i++) expect((await check(deps, "dpn_" + "1".repeat(40), { app: here })).status).toBe(404);
    const over = await check(deps, "dpn_" + "1".repeat(40), { app: here });
    expect([over.status, over.json.error]).toEqual([429, "rate_limited"]);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    // Another network is not held back.
    expect((await check(deps, "dpn_" + "1".repeat(40), { app: from("198.51.100.5") })).status).toBe(404);
  });
});

describe("one trial per address", () => {
  async function billingSite() {
    const s = await site({ ...OPEN, billing: BILLING });
    s.deps.stripe = new FakeStripe();
    return s;
  }
  const standing = async (deps: Deps, email: string, now: number) => {
    const row = await deps.db.first<BillingRow>(`SELECT ${billingColumnsSql(deps.config)} FROM workspace JOIN membership m ON m.workspace_id = workspace.id JOIN user u ON u.id = m.user_id WHERE u.email = ?`, [email]);
    return standingOf(row!, now);
  };

  it("an address whose account was removed signs up again to an account whose trial is already over; only a keyed digest is kept", async () => {
    const { deps, mail, clock, admin } = await billingSite();
    await ask(deps, NEWCOMER);
    expect((await complete(deps, lastCode(mail, NEWCOMER), "newcomer")).status).toBe(200);
    expect(await standing(deps, NEWCOMER, clock.now)).toEqual({ kind: "trial", endsAt: NOW + 90 * DAY });
    const user = (await deps.db.first<{ id: string }>("SELECT id FROM user WHERE email = ?", [NEWCOMER]))!;
    // The admin disables and deletes it, 10 days on.
    clock.now += 10 * DAY;
    const adminHeaders = { ...(await sessionOf(deps, admin!.userId)).headers, "content-type": "application/json" };
    expect((await send(deps, "POST", `/api/v1/admin/accounts/${user.id}/disable`, { headers: adminHeaders })).status).toBe(204);
    const del = await send(deps, "DELETE", `/api/v1/admin/accounts/${user.id}`, { headers: adminHeaders, body: JSON.stringify({ username: "newcomer" }) });
    expect([del.status, del.json]).toEqual([200, { deleted: true }]);
    expect(await deps.db.first("SELECT 1 AS x FROM user WHERE email = ?", [NEWCOMER])).toBeNull();
    // What is kept: the digest and the trial's start, never the address.
    const kept = await deps.db.all<{ address_hash: string; trial_started_at: number }>("SELECT address_hash, trial_started_at FROM trial_used");
    expect(kept).toEqual([{ address_hash: (await trialAddressHash(deps.config, NEWCOMER))!, trial_started_at: NOW }]);
    expect(kept[0].address_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(kept)).not.toContain("newcomer");
    // Keyed: the plain digest of the address is not it.
    const plain = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(NEWCOMER)))).map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(kept[0].address_hash).not.toBe(plain);
    // Signing up again: the trial is over at once, so it can subscribe straight away.
    await ask(deps, NEWCOMER);
    expect((await complete(deps, lastCode(mail, NEWCOMER), "newcomer-again")).status).toBe(200);
    expect(await standing(deps, NEWCOMER, clock.now)).toEqual({ kind: "trial_over", endedAt: clock.now });
    const ws = await deps.db.first<{ billing_trial: number; trial_ends_at: number }>("SELECT w.billing_trial, w.trial_ends_at FROM workspace w JOIN user u ON u.workspace_id = w.id WHERE u.email = ?", [NEWCOMER]);
    expect(ws).toEqual({ billing_trial: 1, trial_ends_at: clock.now });
    // Another new address still gets its trial.
    await ask(deps, "fresh@example.com");
    expect((await complete(deps, lastCode(mail, "fresh@example.com"), "fresh")).status).toBe(200);
    expect((await standing(deps, "fresh@example.com", clock.now)).kind).toBe("trial");
  });

  it("without billing nothing is kept at a removal", async () => {
    const { deps, mail, admin } = await site();
    await ask(deps, NEWCOMER);
    await complete(deps, lastCode(mail, NEWCOMER), "newcomer");
    const user = (await deps.db.first<{ id: string }>("SELECT id FROM user WHERE email = ?", [NEWCOMER]))!;
    const adminHeaders = { ...(await sessionOf(deps, admin!.userId)).headers, "content-type": "application/json" };
    await send(deps, "POST", `/api/v1/admin/accounts/${user.id}/disable`, { headers: adminHeaders });
    expect((await send(deps, "DELETE", `/api/v1/admin/accounts/${user.id}`, { headers: adminHeaders, body: JSON.stringify({ username: "newcomer" }) })).status).toBe(200);
    expect(await countOf(deps, "trial_used")).toBe(0);
  });
});

describe("a new account's workspace is its own", () => {
  it("sees nothing of any other workspace", async () => {
    const { deps, mail, a } = await site();
    const other = await seedWorkspace(deps, "Other");
    const tour = await deps.db.run("INSERT INTO tour (id, workspace_id, title, slug, status, created_at, updated_at) VALUES ('tour_00000000000000000000000a', ?, 'Theirs', 'theirsslug', 'draft', ?, ?)", [other.workspaceId, NOW, NOW]);
    expect(tour.changes).toBe(1);
    await ask(deps, NEWCOMER);
    const made = await complete(deps, lastCode(mail, NEWCOMER), "newcomer");
    const cookie = made.headers.getSetCookie()[0].split(";")[0];
    const tours = await send(deps, "GET", "/api/v1/tours", { headers: { cookie } });
    expect([tours.status, tours.json.tours]).toEqual([200, []]);
    for (const kind of ["image", "clip"]) {
      const media = await send(deps, "GET", `/api/v1/media?kind=${kind}`, { headers: { cookie } });
      expect(media.status).toBe(200);
      expect(JSON.stringify(media.json)).not.toContain("med_");
    }
    const theirs = await send(deps, "GET", "/api/v1/tours/tour_00000000000000000000000a/chapters", { headers: { cookie } });
    expect(theirs.status).toBe(404);
    const usage = await send(deps, "GET", "/api/v1/usage", { headers: { cookie } });
    expect(usage.json.tours).toBe(0);
    const session = await send(deps, "GET", "/api/v1/session", { headers: { cookie } });
    const ownWs = session.json.workspace.id;
    expect([other.workspaceId, a.workspaceId]).not.toContain(ownWs);
    expect(await deps.db.all("SELECT user_id FROM membership WHERE workspace_id = ?", [ownWs])).toHaveLength(1);
  });
});
