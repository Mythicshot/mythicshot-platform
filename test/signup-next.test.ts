// Where a new account made by open sign-up lands first (SIGNUP_NEXT_URL, src/signup.ts): the setting,
// the landing right after the account is made on a site without terms, or right after the terms are
// agreed to, only once, never for an invited account, never from anything a request carries, and
// nothing of it when the setting is unset. Runs on both targets.
import { describe, expect, it } from "vitest";
import { makeDeps, makeDepsBefore, seedAccount } from "#harness";
import { createApp } from "../src/app.ts";
import { setClientAddress } from "../src/client.ts";
import { TERMS_JS, TERMS_JS_NEXT } from "../src/dash/terms.ts";
import type { Config, Deps } from "../src/ports.ts";
import { SESSION_COOKIE, csrfFor } from "../src/sessions.ts";
import { SIGNUP_JS, SIGNUP_JS_NEXT } from "../src/signin/signup-page.ts";
import { SIGNUP_NEXT_UNUSABLE, isBeforeFirstLanding, signupNextUrlSetting } from "../src/signup.ts";
import { ORIGIN, send, type Call, type SendOptions } from "./bundle.ts";
import { sessionOf } from "./fake-stripe.ts";

const NOW = 1_800_000_000_000;
const NEXT = "https://www.example.com/download/windows";
const OPEN: Partial<Config> = { siteHost: "tours.example.com", signup: { dailyLimit: 200 } };
const WITH_NEXT: Partial<Config> = { ...OPEN, signupNextUrl: NEXT };

let n = 0;
const fresh = () => {
  n += 1;
  const address = `12.0.${n >> 8}.${n & 255}`;
  return (deps: Deps) => ({ fetch: (req: Request) => (setClientAddress(req, address), createApp(deps).fetch(req)) });
};

async function site(config: Partial<Config>, terms = false) {
  const made = await makeDeps(config);
  made.deps.now = () => NOW;
  const admin = await seedAccount(made.deps, { admin: true, username: "boss" });
  if (terms) await made.deps.db.run("INSERT INTO terms_version (id, seq, title, version_label, points, links, body, sha256, published_at) VALUES (?, 1, 'Terms', 'v1', '[]', '[]', 'Terms.', ?, ?)", [TERMS_ID, "a".repeat(64), NOW]);
  return { ...made, admin };
}
const TERMS_ID = "trm_" + "0".repeat(24);

function post(deps: Deps, path: string, body: unknown, more: SendOptions = {}): Promise<Call> {
  return send(deps, "POST", path, { app: fresh(), ...more, body: JSON.stringify(body), headers: { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin", ...more.headers } });
}

/** Asks for a link for `email`, follows it with `username`, and answers the making's answer and the session cookie. */
async function signUp(deps: Deps, mail: { sent: { to: string; text: string }[] }, email: string, username: string, extra: Record<string, unknown> = {}) {
  await post(deps, "/api/v1/signin/request", { email });
  const code = (mail.sent.filter((m) => m.to === email).at(-1)!.text.match(/dpn_[0-9a-f]{40}/) ?? [""])[0];
  const made = await post(deps, "/api/v1/signup/complete", { code, username, ...extra });
  const secret = /^__Host-dp_session=(dps_[0-9a-f]{64});/.exec(made.headers.getSetCookie()[0] ?? "")?.[1] ?? "";
  return { made, secret, headers: { cookie: `${SESSION_COOKIE}=${secret}`, origin: ORIGIN, "x-csrf-token": await csrfFor(secret), "sec-fetch-site": "same-origin" } };
}

const agree = (deps: Deps, headers: Record<string, string>, path = "/api/v1/terms/agree") => send(deps, "POST", path, { body: JSON.stringify({ terms: TERMS_ID }), headers: { ...headers, "content-type": "application/json" } });

describe("the SIGNUP_NEXT_URL setting", () => {
  it("takes an https address of at most 300 characters, or http on localhost; anything else is unset, with one line that never holds the value", () => {
    expect(signupNextUrlSetting(undefined)).toEqual({ url: null, problem: null });
    expect(signupNextUrlSetting("  ")).toEqual({ url: null, problem: null });
    expect(signupNextUrlSetting(NEXT)).toEqual({ url: NEXT, problem: null });
    expect(signupNextUrlSetting(` ${NEXT} `)).toEqual({ url: NEXT, problem: null });
    expect(signupNextUrlSetting("http://localhost:4000/download")).toEqual({ url: "http://localhost:4000/download", problem: null });
    for (const bad of ["http://www.example.com/download", "https://user:pw@www.example.com/", "javascript:alert(1)", "/download", "https://www.example.com/a#b", `https://www.example.com/${"a".repeat(300)}`, "https://www.example.com/a b", 7, true]) {
      expect(signupNextUrlSetting(bad), String(bad)).toEqual({ url: null, problem: SIGNUP_NEXT_UNUSABLE });
    }
    expect(SIGNUP_NEXT_UNUSABLE).toContain("SIGNUP_NEXT_URL");
    expect(SIGNUP_NEXT_UNUSABLE).not.toContain("example");
  });
});

describe("unset: exactly as before", () => {
  it("the making answers ok alone, the terms answer 204, and the pages' scripts are the ones of before", async () => {
    const { deps, mail } = await site(OPEN, true);
    const { made, headers } = await signUp(deps, mail, "new@example.com", "newcomer");
    expect([made.status, made.text]).toEqual([200, '{"ok":true}']);
    expect(await deps.db.all("SELECT first_landing FROM session WHERE first_landing IS NOT NULL")).toEqual([]);
    const r = await agree(deps, headers);
    expect([r.status, r.text]).toEqual([204, ""]);
    expect((await send(deps, "GET", "/signup/signup.js")).text).toBe(SIGNUP_JS);
    expect((await send(deps, "GET", "/dash/terms.js")).text).toBe(TERMS_JS);
  });
});

describe("set", () => {
  it("on a site without terms, the making answers where to go, once the session is made", async () => {
    const { deps, mail } = await site(WITH_NEXT);
    const { made, headers } = await signUp(deps, mail, "new@example.com", "newcomer");
    expect([made.status, made.json]).toEqual([200, { ok: true, next: NEXT }]);
    // Signed in for when the person comes back, and nothing left to land on later.
    expect((await send(deps, "GET", "/api/v1/session", { headers: { cookie: headers.cookie } })).status).toBe(200);
    expect(await deps.db.all("SELECT first_landing FROM session WHERE first_landing IS NOT NULL")).toEqual([]);
  });

  it("on a site with terms, the making answers ok, and agreeing answers where to go, once: the agreement is recorded first", async () => {
    const { deps, mail } = await site(WITH_NEXT, true);
    const { made, headers } = await signUp(deps, mail, "new@example.com", "newcomer");
    expect([made.status, made.text]).toEqual([200, '{"ok":true}']);
    expect(await deps.db.all("SELECT first_landing FROM session WHERE first_landing IS NOT NULL")).toEqual([{ first_landing: 1 }]);
    const first = await agree(deps, headers);
    expect([first.status, first.json]).toEqual([200, { next: NEXT }]);
    expect(await deps.db.first("SELECT 1 AS x FROM terms_agreement WHERE terms_id = ?", [TERMS_ID])).not.toBeNull();
    expect((await send(deps, "GET", "/api/v1/tours", { headers: { cookie: headers.cookie } })).status).toBe(200);
    // Only once: agreeing again, and a later sign-in, land where they always did.
    expect([(await agree(deps, headers)).status]).toEqual([204]);
    const user = (await deps.db.first<{ id: string }>("SELECT id FROM user WHERE email = 'new@example.com'"))!;
    const later = await sessionOf(deps, user.id);
    expect([(await agree(deps, later.headers)).status]).toEqual([204]);
  });

  it("an account made by an invite lands as before", async () => {
    const { deps, mail, admin } = await site(WITH_NEXT, true);
    const adminHeaders = { ...(await sessionOf(deps, admin.userId)).headers, "content-type": "application/json" };
    await agree(deps, adminHeaders);
    expect((await send(deps, "POST", "/api/v1/admin/invites", { headers: adminHeaders, body: JSON.stringify({ email: "invitee@example.com" }) })).status).toBe(201);
    const code = (mail.sent.at(-1)!.text.match(/dpi_[0-9a-f]{40}/) ?? [""])[0];
    const accepted = await post(deps, "/api/v1/invite/accept", { code, username: "invitee" });
    expect([accepted.status, accepted.text]).toEqual([200, '{"ok":true}']);
    const secret = /^__Host-dp_session=(dps_[0-9a-f]{64});/.exec(accepted.headers.getSetCookie()[0])![1];
    const r = await agree(deps, { cookie: `${SESSION_COOKIE}=${secret}`, origin: ORIGIN, "x-csrf-token": await csrfFor(secret), "sec-fetch-site": "same-origin" });
    expect([r.status, r.text]).toEqual([204, ""]);
  });

  it("nothing a request carries changes where to go: a field in the body, a query, a Referer or a forwarded host", async () => {
    const { deps, mail } = await site(WITH_NEXT);
    const { made } = await signUp(deps, mail, "new@example.com", "newcomer", { next: "https://evil.example.net/" });
    expect([made.status, made.json]).toEqual([200, { ok: true, next: NEXT }]);
    const withTerms = await site(WITH_NEXT, true);
    const s = await signUp(withTerms.deps, withTerms.mail, "three@example.com", "three");
    const r = await agree(withTerms.deps, { ...s.headers, referer: "https://evil.example.net/", "x-forwarded-host": "evil.example.net" }, "/api/v1/terms/agree?next=https%3A%2F%2Fevil.example.net%2F");
    expect([r.status, r.json]).toEqual([200, { next: NEXT }]);
  });

  it("the pages' scripts follow the answer's address with a plain navigation", async () => {
    const { deps } = await site(WITH_NEXT);
    const signup = (await send(deps, "GET", "/signup/signup.js")).text;
    const terms = (await send(deps, "GET", "/dash/terms.js")).text;
    // A navigation that takes the place of the page in the history, to the answer's address only when it has the setting's shape.
    for (const js of [signup, terms]) {
      expect(js).toMatch(/location\.replace\((?:next|typeof away)/);
      expect(js).not.toContain(NEXT);
    }
    expect(signup).not.toBe(SIGNUP_JS);
    expect(terms).not.toBe(TERMS_JS);
  });
});

describe("the first landing fires only for its own session's first agreement", () => {
  it("two devices: an agreement made on the other device clears the mark, so the marked session later gets 204", async () => {
    const { deps, mail } = await site(WITH_NEXT, true);
    const a = await signUp(deps, mail, "new@example.com", "newcomer");
    const user = (await deps.db.first<{ id: string }>("SELECT id FROM user WHERE email = 'new@example.com'"))!;
    const b = await sessionOf(deps, user.id);
    expect([(await agree(deps, b.headers)).status]).toEqual([204]);
    expect(await deps.db.all("SELECT first_landing FROM session WHERE first_landing IS NOT NULL")).toEqual([]);
    expect([(await agree(deps, a.headers)).status]).toEqual([204]);
  });

  it("two agreements at once on the marked session: exactly one answers where to go", async () => {
    const { deps, mail } = await site(WITH_NEXT, true);
    const a = await signUp(deps, mail, "new@example.com", "newcomer");
    const both = await Promise.all([agree(deps, a.headers), agree(deps, a.headers)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 204]);
    expect(both.find((r) => r.status === 200)!.json).toEqual({ next: NEXT });
  });

  it("a later version of the terms, and an existing account agreeing to a new version, answer 204", async () => {
    const { deps, mail, admin } = await site(WITH_NEXT, true);
    const a = await signUp(deps, mail, "new@example.com", "newcomer");
    expect((await agree(deps, a.headers)).status).toBe(200);
    const v2 = "trm_" + "2".repeat(24);
    await deps.db.run("INSERT INTO terms_version (id, seq, title, version_label, points, links, body, sha256, published_at) VALUES (?, 2, 'Terms', 'v2', '[]', '[]', 'Terms two.', ?, ?)", [v2, "b".repeat(64), NOW]);
    const again = await send(deps, "POST", "/api/v1/terms/agree", { body: JSON.stringify({ terms: v2 }), headers: { ...a.headers, "content-type": "application/json" } });
    expect([again.status, again.text]).toEqual([204, ""]);
    const old = { ...(await sessionOf(deps, admin.userId)).headers, "content-type": "application/json" };
    const r = await send(deps, "POST", "/api/v1/terms/agree", { body: JSON.stringify({ terms: v2 }), headers: old });
    expect([r.status, r.text]).toEqual([204, ""]);
  });
});

describe("on a database before migration 0046", () => {
  it("set: the making uses the plain insert and names where to go in its own answer; agreeing answers 204", async () => {
    const before = await makeDepsBefore((name) => name < "0046", WITH_NEXT);
    before.deps.now = () => NOW;
    await seedAccount(before.deps, { admin: true, username: "boss" });
    await before.deps.db.run("INSERT INTO terms_version (id, seq, title, version_label, points, links, body, sha256, published_at) VALUES (?, 1, 'Terms', 'v1', '[]', '[]', 'Terms.', ?, ?)", [TERMS_ID, "a".repeat(64), NOW]);
    const s1 = await signUp(before.deps, before.mail, "new@example.com", "newcomer");
    expect([s1.made.status, s1.made.json]).toEqual([200, { ok: true, next: NEXT }]);
    expect([(await agree(before.deps, s1.headers)).status]).toEqual([204]);
  });

  it("unset: as before", async () => {
    const before = await makeDepsBefore((name) => name < "0046", OPEN);
    before.deps.now = () => NOW;
    await seedAccount(before.deps, { admin: true, username: "boss" });
    const s1 = await signUp(before.deps, before.mail, "new@example.com", "newcomer");
    expect([s1.made.status, s1.made.text]).toEqual([200, '{"ok":true}']);
  });
});

describe("the variants are the scripts of before, apart from their inserted lines", () => {
  it("TERMS_JS_NEXT is TERMS_JS with one line more, and SIGNUP_JS_NEXT is SIGNUP_JS with its landing's lines changed", () => {
    const inserted = /\n      if \(res\.status === 200\) \{ var away[^\n]*/;
    expect(TERMS_JS_NEXT.match(new RegExp(inserted.source, "g"))).toHaveLength(1);
    expect(TERMS_JS_NEXT.replace(inserted, "")).toBe(TERMS_JS);
    const back = SIGNUP_JS_NEXT.replace(/\n        var next = [^\n]*\n        if \(typeof next === "string"[^\n]*\n        else location\.replace\("\/connections"\);/, '\n        location.replace("/connections");');
    expect(back).toBe(SIGNUP_JS);
    // No new navigation that keeps the page in the history.
    expect(TERMS_JS_NEXT.split("location.assign(").length).toBe(TERMS_JS.split("location.assign(").length);
    expect(SIGNUP_JS_NEXT.split("location.assign(").length).toBe(SIGNUP_JS.split("location.assign(").length);
  });
});

describe("on the Workers runtime's settings", () => {
  it("the var reaches the config; one that cannot be used is left out, and the entry says it once per instance", async () => {
    const load = import.meta.glob("../src/cloudflare/entry.ts");
    const entry = (await load["../src/cloudflare/entry.ts"]()) as { depsFromEnv(env: Record<string, unknown>, hosts: null): { config: Record<string, unknown> } };
    const config = (env: Record<string, unknown>) => entry.depsFromEnv({ DB: {}, DRAFTS: {}, PUB: {}, ...env }, null).config;
    expect(config({ SIGNUP_NEXT_URL: NEXT }).signupNextUrl).toBe(NEXT);
    expect("signupNextUrl" in config({})).toBe(false);
    expect("signupNextUrl" in config({ SIGNUP_NEXT_URL: "javascript:alert(1)" })).toBe(false);
    expect("signupNextUrl" in config({ SIGNUP_NEXT_URL: 7 })).toBe(false);
    const source = (import.meta.glob("../src/cloudflare/entry.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>)["../src/cloudflare/entry.ts"];
    expect(source).toContain("    if (!signupSaid) {\n      signupSaid = true;\n      for (const line of signupSetting(env.SIGNUP, env.SIGNUP_DAILY_LIMIT).problems) console.error(line);\n      const signupNext = signupNextUrlSetting(env.SIGNUP_NEXT_URL);\n      if (signupNext.problem !== null) console.error(signupNext.problem);\n    }");
  });
});

describe("isBeforeFirstLanding", () => {
  it("is true only for the session's first_landing column missing, never for a column of a longer name, a unique violation or a NOT NULL violation", () => {
    for (const message of ["no such column: first_landing", "no such column: s.first_landing", "table session has no column named first_landing"]) expect(isBeforeFirstLanding(new Error(message)), message).toBe(true);
    expect(isBeforeFirstLanding(new Error("D1_ERROR", { cause: new Error("no such column: first_landing: SQLITE_ERROR") }))).toBe(true);
    for (const message of ["no such column: first_landing2", "no such column: first_landing_at", "UNIQUE constraint failed: session.first_landing", "NOT NULL constraint failed: session.first_landing", "UNIQUE constraint failed: user.username", "NOT NULL constraint failed: audit_event.user_id"]) {
      expect(isBeforeFirstLanding(new Error(message)), message).toBe(false);
    }
    expect(isBeforeFirstLanding("no such column: first_landing")).toBe(false);
  });
});
