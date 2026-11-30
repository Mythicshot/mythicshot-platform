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
import { makeDeps, makeDepsBefore, seedAccount } from "#harness";
import { createApp } from "../src/app.ts";
import { SUBSCRIBE_PATH } from "../src/billing-rules.ts";
import { DASH_JS } from "../src/dash/script.ts";
import { BRAND_PICTURE_WORDS, CREDIT_LOCK_MORE_WORDS, CREDIT_LOCK_WORDS, SETTINGS_HTML, SETTINGS_JS } from "../src/dash/settings.ts";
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
  // Blob: the logo a person chose is one (src/dash/script.ts sends it as its own bytes).
  const context: Record<string, unknown> = { document: doc, location, fetch, Blob };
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

/** The brand card's answer (src/workspace-brand.ts): nothing stored, shown. */
const BRAND = "/api/v1/workspace/brand";
const LOGO = "/api/v1/workspace/brand/logo";
const brand = (over: Record<string, unknown> = {}): Answer => ({ status: 200, json: { logo: null, link: null, colour_mode: "own", colour: null, allowed: true, locked: null, stamp: false, corner: "br", shape: "pill", stamp_shown: false, ...over } });

function settings(more: Record<string, Answer | Answer[]> = {}): Tab {
  return openSettings(answers({ "GET /api/v1/session": SESSION, [`GET ${CREDIT}`]: MAY, [`GET ${BRAND}`]: brand(), ...more }));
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
    expect(tab.shows().slice(0, 7)).toEqual(["Mythicshot", "morgan", "Settings", "How your workspace's shared pages look to the people you send them to.", "Shared pages", LABEL, HELP]);
    expect(tab.shows()[7]).toBe("Your brand on shared pages");
    expect(cardOf(tab)).toEqual({ checked: true, disabled: false, lock: false, plans: false, text: "" });
    expect(tab.fetched.map((f) => `${f.method} ${f.path}`)).toEqual(["GET /api/v1/session", `GET ${CREDIT}`, `GET ${BRAND}`]);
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
      return answers({ "GET /api/v1/session": SESSION, [`GET ${CREDIT}`]: MAY, [`GET ${BRAND}`]: brand() })(req);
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
      ["lapsed", true, CREDIT_LOCK_MORE_WORDS.lapsed, true],
      // The site's line off: no line anywhere, so the box is unticked; no plan changes that, so no link.
      ["site_off", false, CREDIT_LOCK_MORE_WORDS.site_off, false],
    ];
    for (const [locked, checked, text, plans] of cases) {
      // The stored switch is off in every case: a plan's lock shows the line whatever it says.
      const tab = settings({ [`GET ${CREDIT}`]: credit(true, locked) });
      await tab.settle();
      expect(tab.$("settings").hidden, String(locked)).toBe(false);
      expect(cardOf(tab), String(locked)).toEqual({ checked, disabled: true, lock: true, plans, text });
      expect(tab.$("credit-plans").getAttribute("href"), String(locked)).toBe(SUBSCRIBE_PATH);
      // One lock line, under the hint, read with the box.
      const shown = tab.shows();
      expect(shown[shown.indexOf(HELP) + 1].startsWith(text), String(locked)).toBe(true);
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
      [credit(false, "site_off"), { checked: false, disabled: true, lock: true, plans: false, text: CREDIT_LOCK_MORE_WORDS.site_off }],
      [{ status: 500, json: {} }, { checked: true, disabled: true, lock: false, plans: false, text: "" }],
      ["network", { checked: true, disabled: true, lock: false, plans: false, text: "" }],
    ] as [Answer, ReturnType<typeof cardOf>][]) {
      const what = JSON.stringify(again);
      const tab = settings({ [`GET ${CREDIT}`]: [MAY, again], [`PUT ${CREDIT}`]: { status: 409, json: { error: "credit_line_required" } } });
      await tab.settle();
      tab.$("credit-line").click();
      await tab.settle();
      expect(tab.fetched.map((f) => `${f.method} ${f.path}`), what).toEqual(["GET /api/v1/session", `GET ${CREDIT}`, `GET ${BRAND}`, `PUT ${CREDIT}`, `GET ${CREDIT}`]);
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

// ---- The brand card (Plan 15) ----

const VERSION = "0123456789abcdef".repeat(2);
const STORED = { type: "png", width: 300, height: 60, bytes: 3000, version: VERSION };
const SAVED = "Saved.";

/** A file as a browser's file input hands it over: a Blob of the bytes. */
function choose(tab: Tab, bytes: Uint8Array): void {
  const input = tab.$("logo-file") as FakeElement & { files?: unknown[] };
  tab.$("logo-choose").click();
  input.files = [new Blob([bytes])];
  input.dispatch("change");
}

const inertOf = (tab: Tab) => (tab.$("brand-fields") as unknown as { inert?: boolean }).inert;
const srcOf = (tab: Tab, id: string) => (tab.$(id) as unknown as { src?: string }).src;

describe("the brand card", () => {
  it("shows the approved mockup's words, the stored brand and the preview; the colour row only for one colour", async () => {
    const tab = settings({ [`PUT ${CREDIT}`]: credit(true, null) });
    await tab.settle();
    const shown = tab.shows();
    const at = shown.indexOf("Your brand on shared pages");
    // The visible blocks (test/pages-dom.ts): "Logo" and "Colour" are a span and a legend, the preview's title and button spans, each checked in test/dash-settings.test.ts.
    expect(shown.slice(at)).toEqual([
      "Your brand on shared pages",
      "Your own logo, and one colour if you want it, on the pages your viewers see.",
      "Choose a picture",
      "Remove",
      "PNG or JPG, up to 200 KB. A PNG can have a transparent background; a JPG shows its own background colour. Check it on light and dark in the preview.",
      "Where the logo leads",
      "Your own website. It opens in a new tab.",
      "Leave each tour's colour as it isEach tour keeps the colour chosen for it in Mythicshot for Windows.",
      "One colour for every tourUsed for the hotspot, the buttons and the progress dots of all your tours, and the links on image and clip pages.",
      "Save",
      // The own stamp card (Plan 16): without a logo, "Your logo" says why it cannot be chosen.
      "Your own stamp",
      "Your logo in a corner of the picture on your tours, images and clips. The page draws it; your files and downloads stay clean.",
      "No stampNothing over the picture.",
      // The stand-in document reads a label's whole text, its hidden lines too (the kept line is hidden here).
      "Your logoThe logo above, on a small dark chip. It links where the logo leads.Add a logo above first.Your logo stays chosen, and the stamp comes back when you add a logo.",
      "Top left",
      "Top right",
      "Bottom left",
      "Bottom right",
      "The stamp moves aside when a step points at that corner.",
      "Pill",
      "Rectangle",
      "Preview",
      "Dark tour",
      "Light tour",
      "Made with Mythicshot",
      "A sketch of a tour page as a viewer sees it.",
    ]);
    expect([tab.$("logo-remove").disabled, tab.$("logo-img").hidden, tab.$("logo-box").className, tab.$("pv-logo").hidden, tab.$("colour-row").hidden]).toEqual([true, true, "logo-box empty", true, true]);
    expect(inertOf(tab)).toBe(false);
    expect(tab.$("pv").style["--pv-accent"]).toBe("#7b5cff");
    tab.$("pv-light").click();
    expect([tab.$("pv").className, tab.$("pv-light").getAttribute("aria-pressed"), tab.$("pv-dark").getAttribute("aria-pressed")]).toEqual(["pv light", "true", "false"]);
    // The credit line's box: its line in the preview while it is ticked.
    tab.$("credit-line").click();
    expect(tab.$("pv-made").hidden).toBe(true);
    // A stored brand: the logo by its version, the link, one colour; the preview follows.
    const full = settings({ [`GET ${BRAND}`]: brand({ logo: STORED, link: "https://www.example.com/", colour_mode: "one", colour: "#0f766e" }) });
    await full.settle();
    expect([srcOf(full, "logo-img"), srcOf(full, "pv-logo-img")]).toEqual([`${LOGO}?v=${VERSION}`, `${LOGO}?v=${VERSION}`]);
    expect([full.$("logo-remove").disabled, full.$("logo-img").hidden, full.$("pv-logo").hidden, full.$("colour-row").hidden, full.$("brand-link").value, full.$("brand-hex").value, full.$("brand-colour").value]).toEqual([false, false, false, false, "https://www.example.com/", "#0f766e", "#0f766e"]);
    expect(full.$("pv").style["--pv-accent"]).toBe("#0f766e");
    // A version that is not 32 hex digits is no logo, and no address is made of it.
    const odd = settings({ [`GET ${BRAND}`]: brand({ logo: { ...STORED, version: "../x" } }) });
    await odd.settle();
    expect([odd.$("logo-img").hidden, srcOf(odd, "logo-img")]).toEqual([true, ""]);
  });

  it("a plan without a brand: the fields inert, the stored brand shown, one lock line, the link to the plans for a trial and a lapsed subscription", async () => {
    for (const [locked, plans] of [["trial", true], ["lapsed", true], ["personal", false]] as [string, boolean][]) {
      const tab = settings({ [`GET ${BRAND}`]: brand({ allowed: false, locked, logo: STORED, colour_mode: "one", colour: "#0f766e" }) });
      await tab.settle();
      expect(inertOf(tab), locked).toBe(true);
      expect([tab.$("brand-lock").shown, tab.$("brand-lock-text").textContent, tab.$("brand-plans").shown, tab.$("brand-plans").getAttribute("href")], locked).toEqual([true, "Your own logo and colour come with Mythicshot Essentials.", plans, SUBSCRIBE_PATH]);
      // The preview shows what the viewers see: no logo, the tours' own colour.
      expect([tab.$("pv-logo").hidden, tab.$("pv").style["--pv-accent"]], locked).toEqual([true, "#7b5cff"]);
      tab.$("brand-save").click();
      choose(tab, new Uint8Array(10));
      await tab.settle();
      expect(tab.fetched.filter((f) => f.method !== "GET"), locked).toEqual([]);
    }
    // A lock the page does not know: inert, with no sentence.
    const odd = settings({ [`GET ${BRAND}`]: brand({ allowed: true, locked: "constructor" }) });
    await odd.settle();
    expect([inertOf(odd), odd.$("brand-lock").shown]).toEqual([true, false]);
  });

  it("Save sends the link and the colour choice; the picker and the code follow each other; Saved. or the failure sentence", async () => {
    const tab = settings({ [`PUT ${BRAND}`]: [brand({ link: "https://www.example.com/", colour_mode: "one", colour: "#123456" }), { status: 400, json: { error: "bad_link" } }, { status: 429, json: { error: "rate_limited" } }] });
    await tab.settle();
    tab.$("colour-one").click();
    expect(tab.$("colour-row").hidden).toBe(false);
    tab.$("brand-hex").value = "#12345";
    tab.$("brand-hex").dispatch("input");
    expect(tab.$("brand-colour").value).toBe("#0f766e");
    tab.$("brand-hex").value = "#123456";
    tab.$("brand-hex").dispatch("input");
    expect([tab.$("brand-colour").value, tab.$("pv").style["--pv-accent"]]).toEqual(["#123456", "#123456"]);
    tab.$("brand-colour").value = "#abcdef";
    tab.$("brand-colour").dispatch("input");
    expect(tab.$("brand-hex").value).toBe("#abcdef");
    tab.$("brand-hex").value = " #123456 ";
    tab.$("brand-hex").dispatch("input");
    tab.$("brand-link").value = "  https://www.example.com/  ";
    tab.$("brand-save").click();
    await tab.settle();
    const put = tab.fetched.filter((f) => f.method === "PUT");
    expect(put.map((f) => [f.path, f.headers, f.body])).toEqual([[BRAND, { "content-type": "application/json", "X-Csrf-Token": CSRF }, '{"link":"https://www.example.com/","colour_mode":"one","colour":"#123456"}']]);
    expect([tab.$("brand-message").shown, tab.$("brand-message").textContent]).toEqual([true, SAVED]);
    tab.$("brand-save").click();
    await tab.settle();
    expect([tab.$("brand-message").textContent, tab.$("brand-link").getAttribute("aria-invalid")]).toEqual([FAILED, "true"]);
    tab.$("brand-save").click();
    await tab.settle();
    expect(tab.$("brand-message").textContent).toBe(TOO_MANY);
    // One colour with no colour code: nothing sent.
    tab.$("brand-hex").value = "teal";
    tab.$("brand-hex").dispatch("input");
    tab.$("brand-save").click();
    await tab.settle();
    expect(tab.fetched.filter((f) => f.method === "PUT")).toHaveLength(3);
    expect(tab.$("brand-message").textContent).toBe(FAILED);
    // Each tour's own colour: the code is sent as kept, and no link is null.
    const own = settings({ [`PUT ${BRAND}`]: brand() });
    await own.settle();
    own.$("brand-save").click();
    await own.settle();
    expect(own.fetched.find((f) => f.method === "PUT")!.body).toBe('{"link":null,"colour_mode":"own","colour":"#0f766e"}');
  });

  it("a chosen picture is sent at once as its own bytes; a refused one says the failure sentence and why; one over 200 KB is not sent", async () => {
    const tab = settings({
      [`PUT ${LOGO}`]: [brand({ logo: STORED }), { status: 400, json: { error: "bad_image" } }, { status: 413, json: { error: "too_large" } }, { status: 413, json: { error: "storage_full" } }, { status: 402, json: { error: "subscription_ended" } }],
    });
    await tab.settle();
    choose(tab, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    expect([tab.$("logo-choose").disabled, tab.$("brand-save").disabled]).toEqual([true, true]);
    await tab.settle();
    const sent = tab.fetched.filter((f) => f.method === "PUT")[0];
    expect([sent.path, sent.headers, (sent.body as unknown) instanceof Blob]).toEqual([LOGO, { "content-type": "application/octet-stream", "X-Csrf-Token": CSRF }, true]);
    expect(new Uint8Array(await (sent.body as unknown as Blob).arrayBuffer())).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    expect([tab.$("brand-message").textContent, tab.$("logo-img").hidden, tab.$("logo-remove").disabled, tab.$("pv-logo").hidden, tab.$("logo-file").value]).toEqual([SAVED, false, false, false, ""]);
    for (const why of [BRAND_PICTURE_WORDS.bad_image, BRAND_PICTURE_WORDS.too_large, BRAND_PICTURE_WORDS.storage_full, null]) {
      choose(tab, new Uint8Array(10));
      await tab.settle();
      expect(tab.$("brand-message").textContent, String(why)).toBe(why === null ? FAILED : `${FAILED} ${why}`);
    }
    // Over 200,000 bytes: said at once, nothing sent.
    const before = tab.fetched.length;
    choose(tab, new Uint8Array(200_001));
    await tab.settle();
    expect([tab.fetched.length, tab.$("brand-message").textContent]).toEqual([before, `${FAILED} ${BRAND_PICTURE_WORDS.too_large}`]);
    // A 409 for the plan asks the brand again and shows its lock.
    const locked = settings({ [`GET ${BRAND}`]: [brand(), brand({ allowed: false, locked: "trial" })], [`PUT ${LOGO}`]: { status: 409, json: { error: "brand_not_in_plan" } } });
    await locked.settle();
    choose(locked, new Uint8Array(10));
    await locked.settle();
    expect([locked.$("brand-lock").shown, inertOf(locked)]).toEqual([true, true]);
  });

  it("Remove removes the logo at once; when the brand cannot be read the page says the failure sentence and shows no card", async () => {
    const tab = settings({ [`GET ${BRAND}`]: brand({ logo: STORED }), [`DELETE ${LOGO}`]: brand() });
    await tab.settle();
    expect(srcOf(tab, "logo-img")).toBe(`${LOGO}?v=${VERSION}`);
    tab.$("logo-remove").click();
    await tab.settle();
    expect(tab.fetched.filter((f) => f.method === "DELETE").map((f) => [f.path, f.headers])).toEqual([[LOGO, { "X-Csrf-Token": CSRF }]]);
    // Neither picture keeps the removed logo's address.
    expect([srcOf(tab, "logo-img"), srcOf(tab, "pv-logo-img")]).toEqual(["", ""]);
    expect([tab.$("logo-img").hidden, tab.$("logo-remove").disabled, tab.$("brand-message").textContent]).toEqual([true, true, SAVED]);
    for (const answer of [{ status: 500, json: {} }, "network"] as Answer[]) {
      const t = settings({ [`GET ${BRAND}`]: answer });
      await t.settle();
      expect([t.$("settings").hidden, t.$("dash-load").textContent.length > 10], JSON.stringify(answer)).toEqual([true, true]);
    }
    const gone = settings({ [`GET ${BRAND}`]: SIGNED_OUT });
    await gone.settle();
    expect(gone.left()).toBe("/signin");
  });
});

describe("the own stamp card", () => {
  const STAMP = "/api/v1/workspace/brand/stamp";
  const stampOf = (tab: Tab) => ({
    none: tab.$("stamp-none").checked,
    logo: tab.$("stamp-logo").checked,
    logoDisabled: tab.$("stamp-logo").disabled,
    needLogo: tab.$("need-logo").shown,
    corners: (tab.$("corners") as unknown as { inert?: boolean }).inert === true,
    corner: ["tl", "tr", "bl", "br"].filter((c) => tab.$(`corner-${c}`).checked),
  });
  const preview = (tab: Tab) => ({ shown: tab.$("pv-stamp").shown, className: tab.$("pv-stamp").className, own: tab.$("pv-own").shown ? srcOf(tab, "pv-own") : null, ours: tab.$("pv-ms").shown });

  it("without a logo: \"Your logo\" disabled with the line that says why, the corners inert, no stamp in the preview; a choice kept from before shows as chosen with one line more, and \"No stamp\" switches it off", async () => {
    const plain = settings({ [`GET ${BRAND}`]: brand() });
    await plain.settle();
    expect(stampOf(plain)).toEqual({ none: true, logo: false, logoDisabled: true, needLogo: true, corners: true, corner: ["br"] });
    expect(plain.$("stamp-kept").shown).toBe(false);
    const tab = settings({ [`GET ${BRAND}`]: brand({ stamp: true, corner: "tl" }), [`PUT ${STAMP}`]: brand({ stamp: false, corner: "tl" }) });
    await tab.settle();
    // The stored choice is shown as it is, and nothing shows without a logo.
    expect(stampOf(tab)).toEqual({ none: false, logo: true, logoDisabled: true, needLogo: true, corners: true, corner: ["tl"] });
    expect([tab.$("stamp-kept").shown, tab.$("stamp-kept").textContent]).toEqual([true, "Your logo stays chosen, and the stamp comes back when you add a logo."]);
    expect(preview(tab)).toEqual({ shown: false, className: "pv-stamp br", own: null, ours: false });
    expect(tab.$("stamp-lock").shown).toBe(false);
    tab.$("stamp-none").click();
    await tab.settle();
    expect(tab.fetched.filter((f) => f.method === "PUT").map((f) => f.body)).toEqual(['{"stamp":false,"corner":"tl","shape":"pill"}']);
    expect([stampOf(tab).none, tab.$("stamp-kept").shown, tab.$("stamp-message").textContent]).toEqual([true, false, SAVED]);
  });

  it("with a logo: choosing it and a corner saves each at once with the anti-forgery header, says Saved., and the preview follows; a failure puts the card back", async () => {
    const tab = settings({
      [`GET ${BRAND}`]: brand({ logo: STORED }),
      [`PUT ${STAMP}`]: [brand({ logo: STORED, stamp: true, corner: "br", stamp_shown: true }), brand({ logo: STORED, stamp: true, corner: "tl", stamp_shown: true }), { status: 500, json: {} }],
    });
    await tab.settle();
    expect(stampOf(tab)).toEqual({ none: true, logo: false, logoDisabled: false, needLogo: false, corners: true, corner: ["br"] });
    tab.$("stamp-logo").click();
    await tab.settle();
    expect([tab.$("stamp-message").shown, tab.$("stamp-message").textContent]).toEqual([true, SAVED]);
    expect(stampOf(tab)).toMatchObject({ logo: true, corners: false, corner: ["br"] });
    expect(preview(tab)).toEqual({ shown: true, className: "pv-stamp br", own: `${LOGO}?v=${VERSION}`, ours: false });
    tab.$("corner-tl").click();
    await tab.settle();
    expect(preview(tab).className).toBe("pv-stamp tl");
    const put = tab.fetched.filter((f) => f.method === "PUT");
    expect(put.map((f) => [f.path, f.headers, f.body])).toEqual([
      [STAMP, { "content-type": "application/json", "X-Csrf-Token": CSRF }, '{"stamp":true,"corner":"br","shape":"pill"}'],
      [STAMP, { "content-type": "application/json", "X-Csrf-Token": CSRF }, '{"stamp":true,"corner":"tl","shape":"pill"}'],
    ]);
    // A failure: back to the last answer, and the failure sentence.
    tab.$("corner-bl").click();
    await tab.settle();
    expect([stampOf(tab).corner, tab.$("stamp-message").textContent, preview(tab).className]).toEqual([["tl"], FAILED, "pv-stamp tl"]);
  });

  it("follows the brand card at once: a logo sent enables \"Your logo\", a logo removed disables it again and the preview's stamp goes", async () => {
    const tab = settings({
      [`GET ${BRAND}`]: brand({ stamp: true, corner: "bl" }),
      [`PUT ${LOGO}`]: brand({ logo: STORED, stamp: true, corner: "bl", stamp_shown: true }),
      [`DELETE ${LOGO}`]: brand({ stamp: true, corner: "bl" }),
    });
    await tab.settle();
    expect(stampOf(tab).logoDisabled).toBe(true);
    const input = tab.$("logo-file") as unknown as { files: unknown[] };
    input.files = [{ size: 3000, name: "logo.png" }];
    tab.$("logo-file").dispatch("change");
    await tab.settle();
    expect(stampOf(tab)).toMatchObject({ logo: true, logoDisabled: false, needLogo: false, corner: ["bl"] });
    expect(preview(tab)).toEqual({ shown: true, className: "pv-stamp bl", own: `${LOGO}?v=${VERSION}`, ours: false });
    tab.$("logo-remove").click();
    await tab.settle();
    expect(stampOf(tab)).toMatchObject({ logo: true, logoDisabled: true, needLogo: true });
    expect(tab.$("stamp-kept").shown).toBe(true);
    expect(preview(tab)).toMatchObject({ shown: false, own: null });
  });

  it("a plan without it: the fields inert and one lock line, a trial's saying it shows the Mythicshot stamp, with the plans for a trial and a lapsed subscription; the preview shows our stamp for a trial", async () => {
    const want = {
      trial: ["A trial shows the Mythicshot stamp. Your own stamp comes with Mythicshot Essentials.", true],
      personal: ["Your own stamp comes with Mythicshot Essentials.", false],
      lapsed: ["Your own stamp comes with Mythicshot Essentials.", true],
    } as const;
    for (const [locked, [text, plans]] of Object.entries(want)) {
      const tab = settings({ [`GET ${BRAND}`]: brand({ logo: STORED, stamp: false, allowed: false, locked }) });
      await tab.settle();
      expect([(tab.$("stamp-fields") as unknown as { inert?: boolean }).inert, tab.$("stamp-lock").shown, tab.$("stamp-lock-text").textContent, tab.$("stamp-plans").shown], locked).toEqual([true, true, text, plans]);
      expect(preview(tab), locked).toEqual(locked === "trial" ? { shown: true, className: "pv-stamp br", own: null, ours: true } : { shown: false, className: "pv-stamp br", own: null, ours: false });
    }
  });

  it("a plan without it and a stamp stored as on: the stored state, \"Your logo\" disabled, the corners inert, and \"No stamp\" the one choice that works", async () => {
    const tab = settings({ [`GET ${BRAND}`]: brand({ logo: STORED, stamp: true, corner: "tr", allowed: false, locked: "personal" }), [`PUT ${STAMP}`]: brand({ logo: STORED, stamp: false, corner: "tr", allowed: false, locked: "personal" }) });
    await tab.settle();
    expect([(tab.$("stamp-fields") as unknown as { inert?: boolean }).inert, tab.$("stamp-lock").shown, tab.$("stamp-none").disabled]).toEqual([false, true, false]);
    expect(stampOf(tab)).toEqual({ none: false, logo: true, logoDisabled: true, needLogo: false, corners: true, corner: ["tr"] });
    tab.$("stamp-none").click();
    await tab.settle();
    expect(tab.fetched.filter((f) => f.method === "PUT").map((f) => [f.path, f.body])).toEqual([[STAMP, '{"stamp":false,"corner":"tr","shape":"pill"}']]);
    // Off now: the card is locked as for any plan without it.
    expect([(tab.$("stamp-fields") as unknown as { inert?: boolean }).inert, stampOf(tab).none, tab.$("stamp-message").textContent]).toEqual([true, true, SAVED]);
  });

  // The shape (migration 0035): the same control as the corners, locked exactly when they are.
  const shapeOf = (tab: Tab) => ({
    corners: (tab.$("corners") as unknown as { inert?: boolean }).inert === true,
    shapes: (tab.$("shapes") as unknown as { inert?: boolean }).inert === true,
    shape: ["pill", "rectangle"].filter((s) => tab.$(`shape-${s}`).checked),
  });

  it("the shape: shown as stored, inert exactly when the corners are; Rectangle saves at once with the choice and the corner, says Saved., and the preview takes its corners; a failure puts the card back", async () => {
    const plain = settings();
    await plain.settle();
    expect(shapeOf(plain)).toEqual({ corners: true, shapes: true, shape: ["pill"] });
    const tab = settings({
      [`GET ${BRAND}`]: brand({ logo: STORED, stamp: true, corner: "tl", shape: "pill", stamp_shown: true }),
      [`PUT ${STAMP}`]: [brand({ logo: STORED, stamp: true, corner: "tl", shape: "rectangle", stamp_shown: true }), brand({ logo: STORED, stamp: true, corner: "bl", shape: "rectangle", stamp_shown: true }), { status: 500, json: {} }],
    });
    await tab.settle();
    expect(shapeOf(tab)).toEqual({ corners: false, shapes: false, shape: ["pill"] });
    expect(preview(tab)).toEqual({ shown: true, className: "pv-stamp tl", own: `${LOGO}?v=${VERSION}`, ours: false });
    tab.$("shape-rectangle").click();
    // The preview follows at once, before the answer.
    expect(preview(tab).className).toBe("pv-stamp tl rect");
    await tab.settle();
    expect([tab.$("stamp-message").shown, tab.$("stamp-message").textContent, preview(tab).className]).toEqual([true, SAVED, "pv-stamp tl rect"]);
    expect(shapeOf(tab)).toEqual({ corners: false, shapes: false, shape: ["rectangle"] });
    // A corner keeps the shape, and the shape is sent with it.
    tab.$("corner-bl").click();
    await tab.settle();
    expect(preview(tab).className).toBe("pv-stamp bl rect");
    expect(tab.fetched.filter((f) => f.method === "PUT").map((f) => [f.path, f.headers, f.body])).toEqual([
      [STAMP, { "content-type": "application/json", "X-Csrf-Token": CSRF }, '{"stamp":true,"corner":"tl","shape":"rectangle"}'],
      [STAMP, { "content-type": "application/json", "X-Csrf-Token": CSRF }, '{"stamp":true,"corner":"bl","shape":"rectangle"}'],
    ]);
    // A failure: back to the last answer and the failure sentence.
    tab.$("shape-pill").click();
    expect(preview(tab).className).toBe("pv-stamp bl");
    await tab.settle();
    expect([shapeOf(tab).shape, tab.$("stamp-message").textContent, preview(tab).className]).toEqual([["rectangle"], FAILED, "pv-stamp bl rect"]);
    // "No stamp": the shapes go inert with the corners, the stored shape kept and sent.
    const off = settings({ [`GET ${BRAND}`]: brand({ logo: STORED, stamp: true, corner: "br", shape: "rectangle", stamp_shown: true }), [`PUT ${STAMP}`]: brand({ logo: STORED, stamp: false, corner: "br", shape: "rectangle" }) });
    await off.settle();
    off.$("stamp-none").click();
    expect(shapeOf(off)).toEqual({ corners: true, shapes: true, shape: ["rectangle"] });
    await off.settle();
    expect(off.fetched.filter((f) => f.method === "PUT").map((f) => f.body)).toEqual(['{"stamp":false,"corner":"br","shape":"rectangle"}']);
    expect([shapeOf(off), preview(off).shown]).toEqual([{ corners: true, shapes: true, shape: ["rectangle"] }, false]);
  });

  it("the shape is locked as the corners are for a trial, Personal and a lapsed subscription, and a trial's preview keeps the Mythicshot stamp a pill whatever shape is stored", async () => {
    for (const locked of ["trial", "personal", "lapsed"]) {
      for (const stamp of [false, true]) {
        const tab = settings({ [`GET ${BRAND}`]: brand({ logo: STORED, stamp, corner: "tr", shape: "rectangle", allowed: false, locked }) });
        await tab.settle();
        const what = `${locked} ${stamp}`;
        expect(shapeOf(tab), what).toEqual({ corners: true, shapes: true, shape: ["rectangle"] });
        expect(preview(tab), what).toEqual(locked === "trial" ? { shown: true, className: "pv-stamp br", own: null, ours: true } : { shown: false, className: "pv-stamp br", own: null, ours: false });
      }
    }
    // A shape the answer does not know is a pill.
    const odd = settings({ [`GET ${BRAND}`]: brand({ logo: STORED, stamp: true, corner: "tr", shape: "round", stamp_shown: true }) });
    await odd.settle();
    expect([shapeOf(odd).shape, preview(odd).className]).toEqual([["pill"], "pv-stamp tr"]);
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

  it("sends the session's own workspace's logo, link and colour, shows its logo by its own address, and shows B its trial's lock", async () => {
    const { deps } = await makeDeps();
    withBilling(deps, BILLING_ALL);
    await seedAccount(deps, { admin: true });
    const a = await seedAccount(deps, { username: "brandreal-a" });
    const b = await seedAccount(deps, { username: "brandreal-b" });
    await deps.db.run("UPDATE workspace SET billing_trial = 0 WHERE id = ?", [a.workspaceId]);
    await deps.db.run("UPDATE workspace SET billing_trial = 1 WHERE id = ?", [b.workspaceId]);
    const tab = openSettings(realApp(deps, await signedInCookie(deps, a.userId)));
    await tab.settle();
    const logo = new Uint8Array(3000);
    logo.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 1, 44, 0, 0, 0, 60, 8, 6, 0, 0, 0]);
    choose(tab, logo);
    await tab.settle();
    expect(tab.$("brand-message").textContent).toBe(SAVED);
    const row = (await deps.db.first<{ hash: string; key: string }>("SELECT brand_logo_hash AS hash, brand_logo_key AS key FROM workspace WHERE id = ?", [a.workspaceId]))!;
    expect(srcOf(tab, "logo-img")).toBe(`${LOGO}?v=${row.hash}`);
    expect((await deps.drafts.get(row.key))?.size).toBe(3000);
    tab.$("brand-link").value = "https://WWW.Example.com";
    tab.$("colour-one").click();
    tab.$("brand-save").click();
    await tab.settle();
    expect([tab.$("brand-message").textContent, tab.$("brand-link").value]).toEqual([SAVED, "https://www.example.com/"]);
    const brandOf = async (ws: string) => deps.db.first<Record<string, unknown>>("SELECT brand_link AS link, brand_color_mode AS mode, brand_color AS colour, brand_logo_hash AS hash FROM workspace WHERE id = ?", [ws]);
    expect(await brandOf(a.workspaceId)).toEqual({ link: "https://www.example.com/", mode: "one", colour: "#0f766e", hash: row.hash });
    expect(await brandOf(b.workspaceId)).toEqual({ link: null, mode: null, colour: null, hash: null });
    const tabB = openSettings(realApp(deps, await signedInCookie(deps, b.userId)));
    await tabB.settle();
    expect([inertOf(tabB), tabB.$("brand-lock").shown, tabB.$("brand-plans").shown, tabB.$("logo-img").hidden]).toEqual([true, true, true, true]);
    tab.$("logo-remove").click();
    await tab.settle();
    expect([tab.$("logo-img").hidden, await deps.drafts.get(row.key)]).toEqual([true, null]);
  });

  it("sets the session's own workspace's stamp shape only, and shows each workspace its own", async () => {
    const { deps } = await makeDeps();
    await seedAccount(deps, { admin: true });
    const a = await seedAccount(deps, { username: "shapereal-a" });
    const b = await seedAccount(deps, { username: "shapereal-b" });
    const tab = openSettings(realApp(deps, await signedInCookie(deps, a.userId)));
    await tab.settle();
    const logo = new Uint8Array(3000);
    logo.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 1, 44, 0, 0, 0, 60, 8, 6, 0, 0, 0]);
    choose(tab, logo);
    await tab.settle();
    tab.$("stamp-logo").click();
    await tab.settle();
    tab.$("shape-rectangle").click();
    await tab.settle();
    expect([tab.$("stamp-message").textContent, tab.$("pv-stamp").className]).toEqual([SAVED, "pv-stamp br rect"]);
    const stored = async (ws: string) => deps.db.first<Record<string, unknown>>("SELECT brand_stamp AS stamp, brand_stamp_corner AS corner, brand_stamp_shape AS shape FROM workspace WHERE id = ?", [ws]);
    expect(await stored(a.workspaceId)).toEqual({ stamp: 1, corner: null, shape: "rectangle" });
    expect(await stored(b.workspaceId)).toEqual({ stamp: null, corner: null, shape: "pill" });
    const tabB = openSettings(realApp(deps, await signedInCookie(deps, b.userId)));
    await tabB.settle();
    expect([tabB.$("shape-pill").checked, tabB.$("shape-rectangle").checked]).toEqual([true, false]);
    // A reload of A's page shows A's own shape as it was left.
    const again = openSettings(realApp(deps, await signedInCookie(deps, a.userId)));
    await again.settle();
    expect([again.$("shape-pill").checked, again.$("shape-rectangle").checked, again.$("pv-stamp").className]).toEqual([false, true, "pv-stamp br rect"]);
  });

  it("on a database migration 0035 has not reached: the page loads, the shape shows as Pill, and the stamp and its corner still save", async () => {
    const before = await makeDepsBefore((n) => n < "0035");
    const { deps } = before;
    await seedAccount(deps, { admin: true });
    const a = await seedAccount(deps, { username: "shapeold-a" });
    await deps.db.run("UPDATE workspace SET brand_logo_key = ?, brand_logo_type = 'png', brand_logo_bytes = 3000, brand_logo_width = 300, brand_logo_height = 60, brand_logo_hash = ?, brand_stamp = 1, brand_stamp_corner = 'tl' WHERE id = ?", [`brand/${a.workspaceId.toLowerCase()}/${VERSION}.png`, VERSION, a.workspaceId]);
    const tab = openSettings(realApp(deps, await signedInCookie(deps, a.userId)));
    await tab.settle();
    expect([tab.$("settings").hidden, tab.$("dash-load").textContent]).toEqual([false, ""]);
    expect([tab.$("stamp-logo").checked, tab.$("corner-tl").checked, tab.$("shape-pill").checked, tab.$("shape-rectangle").checked, tab.$("pv-stamp").className]).toEqual([true, true, true, false, "pv-stamp tl"]);
    tab.$("corner-bl").click();
    await tab.settle();
    expect(tab.$("stamp-message").textContent).toBe(SAVED);
    expect(await deps.db.first("SELECT brand_stamp, brand_stamp_corner FROM workspace WHERE id = ?", [a.workspaceId])).toEqual({ brand_stamp: 1, brand_stamp_corner: "bl" });
  });
});
