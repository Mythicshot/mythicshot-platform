// What the Settings page's script does when it runs: the page's document, the shared
// /dash/dash.js and the page's /dash/settings.js are run in one fresh Node `vm` context against a
// stand-in document built from the page's own HTML (test/pages-dom.ts), with a stand-in fetch
// that either answers from the test or hands the request to the real app, as a browser on the
// app address would send it. Node only: the Workers runtime runs no code from a string.
//
// The credit line's switch moved here from the Account page; its change, its failure and a lost
// session are checked as they were there, and the lock line is new: the box ticked or unticked
// and disabled, with the sentence the answer's `locked` names and, for a plan's lock, the link to
// the plans. Against the real app, the answer is the session's own workspace's only.
//
// What this leaves unproven, for docs/dashboard-browser-check.md: real layout, focus rings and a
// screen reader.
import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { createApp } from "../src/app.ts";
import { SUBSCRIBE_PATH } from "../src/billing-rules.ts";
import { DASH_JS } from "../src/dash/script.ts";
import { CREDIT_LOCK_UNAPPROVED, CREDIT_LOCK_WORDS, SETTINGS_HTML, SETTINGS_JS } from "../src/dash/settings.ts";
import type { Deps } from "../src/ports.ts";
import { SESSION_COOKIE, createSignInCode, redeemSignInCode } from "../src/sessions.ts";
import { BILLING_ALL, withBilling } from "./fake-stripe.ts";
import { FakeDocument, FakeElement, visibleText } from "./pages-dom.ts";

const APP = "https://app.example.com";
const CSRF = "c".repeat(64);
const FIREFOX = "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0";
const FAILED = "Something went wrong. Try again in a moment.";
const TOO_MANY = "Too many requests. Wait a few minutes and try again.";
const CREDIT = "/api/v1/workspace/credit-line";
const LABEL = 'Show "Made with Mythicshot" on shared pages';
const HELP = "A small line under your tours, images and clips that links to Mythicshot.";

type Answer = { status: number; json?: unknown } | "network";
type Fetched = { method: string; path: string; headers: Record<string, string>; body: string | undefined; init: Record<string, unknown> };
type Responder = (req: Fetched) => Answer | Promise<Answer>;

type Tab = {
  doc: FakeDocument;
  fetched: Fetched[];
  left: () => string | null;
  $: (id: string) => FakeElement;
  shows: () => string[];
  settle: () => Promise<void>;
  violations: string[];
};

const open: Tab[] = [];
afterEach(() => {
  for (const tab of open.splice(0)) expect(tab.violations, "the script used something it must not").toEqual([]);
});

/** Opens the Settings page and runs its two scripts in order, as a browser does with two deferred scripts. */
function openSettings(respond: Responder): Tab {
  const doc = new FakeDocument(SETTINGS_HTML);
  let left: string | null = null;
  const fetched: Fetched[] = [];
  const pending: Promise<unknown>[] = [];
  const violations: string[] = [];
  const location = {
    get origin() {
      return APP;
    },
    pathname: "/settings",
    replace(path: string) {
      left = path;
    },
  };
  const fetch = (path: string, init: Record<string, unknown> = {}) => {
    const req: Fetched = { method: String(init.method ?? "GET"), path, headers: { ...(init.headers as Record<string, string>) }, body: init.body as string | undefined, init };
    fetched.push(req);
    const p = Promise.resolve(respond(req)).then((a) => {
      if (a === "network") throw new TypeError("Failed to fetch");
      const body = a.json === undefined ? null : JSON.stringify(a.json);
      return new Response(a.status === 204 ? null : body, { status: a.status, headers: { "content-type": "application/json" } });
    });
    pending.push(p.catch(() => {}));
    return p;
  };
  const context: Record<string, unknown> = { document: doc, location, fetch };
  for (const name of ["localStorage", "sessionStorage", "indexedDB", "caches", "cookieStore", "XMLHttpRequest", "WebSocket", "EventSource", "window", "self", "top", "parent", "opener", "open", "postMessage", "setInterval", "setTimeout", "console", "alert", "confirm", "prompt", "history", "navigator"]) {
    Object.defineProperty(context, name, {
      get() {
        violations.push(name);
        throw new Error(`${name} is not for the dashboard's scripts`);
      },
    });
  }
  const ctx = vm.createContext(context);
  vm.runInContext(DASH_JS, ctx, { filename: "dash.js" });
  vm.runInContext(SETTINGS_JS, ctx, { filename: "settings.js" });
  const tab: Tab = {
    doc,
    fetched,
    left: () => left,
    $: (id) => {
      const el = doc.root.all().find((e) => e.id === id);
      if (!el) throw new Error(`no #${id}`);
      return el;
    },
    shows: () => visibleText(doc),
    async settle() {
      for (let i = 0; i < 30; i++) {
        await Promise.race([Promise.all(pending), new Promise((r) => globalThis.setTimeout(r, 1))]);
        await new Promise((r) => setImmediate(r));
      }
    },
    violations,
  };
  open.push(tab);
  return tab;
}

/** A responder from a table of "<METHOD> <path>" to answers (a list is answered in order, its last one repeated); anything else fails the test. */
function answers(table: Record<string, Answer | Answer[]>): Responder {
  const queues = new Map(Object.entries(table).map(([k, v]) => [k, Array.isArray(v) ? [...v] : [v]]));
  return (req) => {
    const q = queues.get(`${req.method} ${req.path}`);
    if (!q || q.length === 0) throw new Error(`unexpected request ${req.method} ${req.path}`);
    return q.length > 1 ? q.shift()! : q[0];
  };
}

const SIGNED_OUT: Answer = { status: 401, json: { error: "unauthorized" } };
const SESSION: Answer = {
  status: 200,
  json: { account: { id: "usr_1", username: "morgan", email: "", admin: false }, workspace: { id: "ws_1", name: "Cowfee Raid Tools" }, session: { id: "ses_1", created_at: 0, expires_at: 0 }, csrf: CSRF },
};
type Locked = "trial" | "personal" | "lapsed" | "site_off" | null;
const credit = (hidden: boolean, locked: Locked): Answer => ({
  status: 200,
  json: { hidden, may_hide: locked === null, shown: locked !== "site_off" && !(hidden && locked === null), site_off: locked === "site_off", locked },
});
const MAY = credit(false, null);

function settings(more: Record<string, Answer | Answer[]> = {}): Tab {
  return openSettings(answers({ "GET /api/v1/session": SESSION, [`GET ${CREDIT}`]: MAY, ...more }));
}

/** What the card shows: the box's state, whether the lock line and its link show, and the lock line's text. */
const cardOf = (tab: Tab) => ({
  checked: tab.$("credit-line").checked,
  disabled: tab.$("credit-line").disabled,
  lock: tab.$("credit-lock").shown,
  plans: tab.$("credit-plans").shown,
  text: tab.$("credit-lock-text").textContent,
});

describe("the Settings page", () => {
  it("sends a visitor who is not signed in to the sign-in page and shows nothing", async () => {
    const tab = openSettings(answers({ "GET /api/v1/session": SIGNED_OUT }));
    await tab.settle();
    expect(tab.left()).toBe("/signin");
    expect(tab.$("settings").hidden).toBe(true);
    expect(tab.fetched.map((f) => f.path)).toEqual(["/api/v1/session"]);
  });

  it("shows the mockup's card in its words: the switch, on while the line shows, that can be changed", async () => {
    const tab = settings();
    expect(tab.$("settings").hidden).toBe(true);
    await tab.settle();
    expect(tab.left()).toBeNull();
    expect(tab.shows()).toEqual(["Mythicshot", "morgan", "Settings", "How your workspace's shared pages look to the people you send them to.", "Shared pages", LABEL, HELP]);
    expect(cardOf(tab)).toEqual({ checked: true, disabled: false, lock: false, plans: false, text: "" });
    expect(tab.fetched.map((f) => `${f.method} ${f.path}`)).toEqual(["GET /api/v1/session", `GET ${CREDIT}`]);
    for (const f of tab.fetched) expect([f.init.credentials, f.headers], f.path).toEqual(["same-origin", {}]);
    const off = settings({ [`GET ${CREDIT}`]: credit(true, null) });
    await off.settle();
    expect(cardOf(off)).toEqual({ checked: false, disabled: false, lock: false, plans: false, text: "" });
  });

  it("a change asks PUT at once with the anti-forgery header; while it runs the box is disabled; a failure puts it back and says so; a lost session signs out", async () => {
    let release: (a: Answer) => void = () => {};
    const later = new Promise<Answer>((r) => (release = r));
    const tab = openSettings((req) => {
      if (req.method === "PUT") return later;
      return answers({ "GET /api/v1/session": SESSION, [`GET ${CREDIT}`]: MAY })(req);
    });
    await tab.settle();
    const box = tab.$("credit-line");
    box.click();
    expect([box.checked, box.disabled, box.getAttribute("aria-busy")]).toEqual([false, true, "true"]);
    // A second click while it runs does nothing: the box is disabled.
    box.click();
    expect(tab.fetched.filter((f) => f.method === "PUT")).toHaveLength(1);
    release(credit(true, null));
    await tab.settle();
    const put = tab.fetched.find((f) => f.method === "PUT")!;
    expect([put.path, put.headers, put.body, put.init.credentials]).toEqual([CREDIT, { "content-type": "application/json", "X-Csrf-Token": CSRF }, '{"hidden":true}', "same-origin"]);
    expect([box.checked, box.disabled, box.hasAttribute("aria-busy"), tab.$("credit-message").hidden]).toEqual([false, false, false, true]);

    for (const [answer, says] of [
      [{ status: 403, json: { error: "bad_csrf" } }, null],
      [{ status: 429, json: { error: "rate_limited" } }, TOO_MANY],
      [{ status: 500, json: {} }, FAILED],
      [{ status: 200, json: null }, FAILED],
      ["network", null],
    ] as [Answer, string | null][]) {
      const t = settings({ [`PUT ${CREDIT}`]: answer });
      await t.settle();
      t.$("credit-line").click();
      await t.settle();
      expect([t.$("credit-line").checked, t.$("credit-line").disabled], JSON.stringify(answer)).toEqual([true, false]);
      expect(t.$("credit-message").hidden, JSON.stringify(answer)).toBe(false);
      if (says !== null) expect(t.$("credit-message").textContent, JSON.stringify(answer)).toBe(says);
      else expect(t.$("credit-message").textContent.length, JSON.stringify(answer)).toBeGreaterThan(10);
      expect(t.doc.activeElement, JSON.stringify(answer)).toBe(t.$("credit-line"));
      // The next change that works clears the sentence.
    }
    const gone = settings({ [`PUT ${CREDIT}`]: SIGNED_OUT });
    await gone.settle();
    gone.$("credit-line").click();
    await gone.settle();
    expect(gone.left()).toBe("/signin");
  });

  it("a workspace that may not switch it: the card still shows, the box ticked and disabled, with the one lock line that says why, and the link to the plans for a plan's lock", async () => {
    const cases: [Locked, boolean, string, boolean][] = [
      // Personal: no link, the Subscribe page refuses a live subscription (409 already_subscribed; test/credit.test.ts).
      ["personal", true, CREDIT_LOCK_WORDS.personal, false],
      ["trial", true, CREDIT_LOCK_WORDS.trial, true],
      ["lapsed", true, CREDIT_LOCK_UNAPPROVED.lapsed, true],
      // The site's line off: no line anywhere, so the box is unticked; no plan changes that, so no link.
      ["site_off", false, CREDIT_LOCK_UNAPPROVED.site_off, false],
    ];
    for (const [locked, checked, text, plans] of cases) {
      // The stored switch is off in every case: a plan's lock shows the line whatever it says.
      const tab = settings({ [`GET ${CREDIT}`]: credit(true, locked) });
      await tab.settle();
      expect(tab.$("settings").hidden, String(locked)).toBe(false);
      expect(cardOf(tab), String(locked)).toEqual({ checked, disabled: true, lock: true, plans, text });
      expect(tab.$("credit-plans").getAttribute("href"), String(locked)).toBe(SUBSCRIBE_PATH);
      // One lock line, under the hint, read with the box.
      expect(tab.shows().at(-2), String(locked)).toBe(HELP);
      expect(tab.shows().at(-1)!.startsWith(text), String(locked)).toBe(true);
      expect(tab.$("credit-line").getAttribute("aria-describedby")).toBe("credit-hint credit-lock credit-message");
      // A disabled box cannot be changed, so nothing is sent.
      tab.$("credit-line").click();
      await tab.settle();
      expect(tab.fetched.filter((f) => f.method === "PUT"), String(locked)).toEqual([]);
    }
  });

  it("a PUT answered 409 (the plan changed meanwhile) puts the box back, asks the switch again and shows the lock; it stays locked when that ask fails", async () => {
    for (const [again, card] of [
      [credit(false, "personal"), { checked: true, disabled: true, lock: true, plans: false, text: CREDIT_LOCK_WORDS.personal }],
      [credit(false, "trial"), { checked: true, disabled: true, lock: true, plans: true, text: CREDIT_LOCK_WORDS.trial }],
      [credit(false, "site_off"), { checked: false, disabled: true, lock: true, plans: false, text: CREDIT_LOCK_UNAPPROVED.site_off }],
      [{ status: 500, json: {} }, { checked: true, disabled: true, lock: false, plans: false, text: "" }],
      ["network", { checked: true, disabled: true, lock: false, plans: false, text: "" }],
    ] as [Answer, ReturnType<typeof cardOf>][]) {
      const what = JSON.stringify(again);
      const tab = settings({ [`GET ${CREDIT}`]: [MAY, again], [`PUT ${CREDIT}`]: { status: 409, json: { error: "credit_line_required" } } });
      await tab.settle();
      tab.$("credit-line").click();
      await tab.settle();
      expect(tab.fetched.map((f) => `${f.method} ${f.path}`), what).toEqual(["GET /api/v1/session", `GET ${CREDIT}`, `PUT ${CREDIT}`, `GET ${CREDIT}`]);
      expect(cardOf(tab), what).toEqual(card);
      expect(tab.$("credit-message").textContent, what).toBe(FAILED);
      expect(tab.doc.activeElement, what).toBe(tab.$("h-shared"));
      // Locked: another click sends nothing.
      tab.$("credit-line").click();
      await tab.settle();
      expect(tab.fetched.filter((f) => f.method === "PUT"), what).toHaveLength(1);
    }
    const gone = settings({ [`GET ${CREDIT}`]: [MAY, SIGNED_OUT], [`PUT ${CREDIT}`]: { status: 409, json: { error: "credit_line_site_off" } } });
    await gone.settle();
    gone.$("credit-line").click();
    await gone.settle();
    expect(gone.left()).toBe("/signin");
  });

  it("an answer it cannot read keeps the box locked and says nothing it does not know; a lock it does not know has no sentence", async () => {
    for (const json of [
      { hidden: false, may_hide: false, shown: true, site_off: false },
      { hidden: false, may_hide: false, shown: true, site_off: false, locked: "<b>x</b>" },
      { hidden: false, may_hide: false, shown: true, site_off: false, locked: "constructor" },
      { hidden: false, may_hide: false, shown: true, site_off: false, locked: "__proto__" },
      // may_hide with a lock: the lock wins.
      { hidden: false, may_hide: true, shown: true, site_off: false, locked: "constructor" },
    ]) {
      const tab = settings({ [`GET ${CREDIT}`]: { status: 200, json } });
      await tab.settle();
      expect(cardOf(tab), JSON.stringify(json)).toEqual({ checked: true, disabled: true, lock: false, plans: false, text: "" });
    }
    const both = settings({ [`GET ${CREDIT}`]: { status: 200, json: { hidden: false, may_hide: true, shown: true, site_off: false, locked: "trial" } } });
    await both.settle();
    expect(cardOf(both)).toEqual({ checked: true, disabled: true, lock: true, plans: true, text: CREDIT_LOCK_WORDS.trial });
  });

  it("when the switch cannot be read: the failure sentence where the page loads, and no card; a lost session signs out", async () => {
    for (const [answer, says] of [
      [{ status: 500, json: {} }, FAILED],
      [{ status: 429, json: { error: "rate_limited" } }, TOO_MANY],
      [{ status: 200, json: null }, FAILED],
      ["network", null],
    ] as [Answer, string | null][]) {
      const tab = settings({ [`GET ${CREDIT}`]: answer });
      await tab.settle();
      expect(tab.$("settings").hidden, JSON.stringify(answer)).toBe(true);
      const load = tab.$("dash-load").textContent;
      if (says !== null) expect(load, JSON.stringify(answer)).toBe(says);
      else expect(load.length, JSON.stringify(answer)).toBeGreaterThan(10);
    }
    const gone = settings({ [`GET ${CREDIT}`]: SIGNED_OUT });
    await gone.settle();
    expect(gone.left()).toBe("/signin");
  });
});

// ---- Against the real app ----

/** A browser on the app address: the session cookie in a jar, Origin and Sec-Fetch-Site on changes. */
function realApp(deps: Deps, cookie: string): Responder {
  const app = createApp(deps);
  return async (req) => {
    const headers: Record<string, string> = { ...req.headers, cookie, "user-agent": FIREFOX };
    if (req.method !== "GET") Object.assign(headers, { origin: APP, "sec-fetch-site": "same-origin" });
    const res = await app.fetch(new Request(APP + req.path, { method: req.method, headers, body: req.body }));
    const text = await res.text();
    const json = text === "" ? undefined : JSON.parse(text);
    // The shared script adds the billing script to the head when the session says billing; the
    // stand-in document cannot load a script, and that script is not this page's (test/dash-billing.test.ts).
    if (req.path === "/api/v1/session" && json !== null && typeof json === "object") delete (json as Record<string, unknown>).billing;
    return { status: res.status, json };
  };
}

async function signedInCookie(deps: Deps, userId: string): Promise<string> {
  const made = await redeemSignInCode(deps, await createSignInCode(deps, userId), FIREFOX, null);
  return `${SESSION_COOKIE}=${made!.secret}`;
}

describe("the Settings page against the real app", () => {
  it("switches the session's own workspace's line only, and shows another workspace's trial lock to that workspace alone", async () => {
    const { deps } = await makeDeps();
    withBilling(deps, BILLING_ALL);
    await seedAccount(deps, { admin: true });
    const a = await seedAccount(deps, { username: "setreal-a" });
    const b = await seedAccount(deps, { username: "setreal-b" });
    // A is exempt (may switch), B on its trial (locked).
    await deps.db.run("UPDATE workspace SET billing_trial = 0 WHERE id = ?", [a.workspaceId]);
    await deps.db.run("UPDATE workspace SET billing_trial = 1 WHERE id = ?", [b.workspaceId]);
    const tabA = openSettings(realApp(deps, await signedInCookie(deps, a.userId)));
    await tabA.settle();
    expect(cardOf(tabA)).toEqual({ checked: true, disabled: false, lock: false, plans: false, text: "" });
    tabA.$("credit-line").click();
    await tabA.settle();
    expect([tabA.$("credit-line").checked, tabA.$("credit-line").disabled, tabA.$("credit-message").hidden]).toEqual([false, false, true]);
    const off = async (ws: string) => (await deps.db.first<{ off: number | null }>("SELECT credit_line_off AS off FROM workspace WHERE id = ?", [ws]))!.off;
    expect([await off(a.workspaceId), await off(b.workspaceId)]).toEqual([1, null]);
    const tabB = openSettings(realApp(deps, await signedInCookie(deps, b.userId)));
    await tabB.settle();
    expect(cardOf(tabB)).toEqual({ checked: true, disabled: true, lock: true, plans: true, text: CREDIT_LOCK_WORDS.trial });
    // A reload of A's page shows A's own switch as it was left.
    const again = openSettings(realApp(deps, await signedInCookie(deps, a.userId)));
    await again.settle();
    expect(cardOf(again)).toEqual({ checked: false, disabled: false, lock: false, plans: false, text: "" });
  });
});
