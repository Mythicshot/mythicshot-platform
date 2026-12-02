// The account menu in the dashboard's bar (src/dash/shell.ts, src/dash/script.ts): the name at the
// top right is a menu button with Account, Help (only with HELP_URL) and Sign out. Run in a fresh
// Node `vm` context against the stand-in document (test/pages-dom.ts), with a fetch that answers
// from the test. What this leaves unproven, for docs/dashboard-browser-check.md: real focus rings,
// the menu's place on a real screen, and a screen reader. Node only.
import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { dashHtml } from "../src/dash/shell.ts";
import { DASH_JS } from "../src/dash/script.ts";
import { FakeDocument, FakeElement } from "./pages-dom.ts";

const APP = "https://app.example.com";
const HELP = "https://www.example.com/help/faq";

type Answer = { status: number; json?: unknown } | "network";
type Fetched = { method: string; path: string; headers: Record<string, string> };

const violations: string[][] = [];
afterEach(() => {
  for (const v of violations.splice(0)) expect(v, "the script used something it must not").toEqual([]);
});

const PAGE = dashHtml({ title: "Storage", active: "storage", main: "<p id=\"x\">Page</p>", script: "/dash/storage.js" });

function session(more: Record<string, unknown> = {}): Answer {
  return { status: 200, json: { account: { id: "usr_" + "1".repeat(24), username: "mara", email: "mara@example.com", admin: false }, workspace: { id: "ws_" + "1".repeat(24), name: "Mara" }, session: { id: "ses_" + "1".repeat(24), created_at: 1, expires_at: 2 }, csrf: "c".repeat(64), email_change: true, download_url: null, limits: {}, ...more } };
}

function openPage(table: Record<string, Answer | Answer[]>) {
  const doc = new FakeDocument(PAGE);
  let left: string | null = null;
  const fetched: Fetched[] = [];
  const pending: Promise<unknown>[] = [];
  const used: string[] = [];
  violations.push(used);
  const queues = new Map(Object.entries(table).map(([k, v]) => [k, Array.isArray(v) ? [...v] : [v]]));
  const location = {
    get pathname() { return "/storage"; },
    get search() { return ""; },
    replace(path: string) { left = path; },
    reload() { left = "reload"; },
  };
  const fetch = (path: string, init: Record<string, unknown> = {}) => {
    const req: Fetched = { method: String(init.method ?? "GET"), path, headers: { ...(init.headers as Record<string, string>) } };
    fetched.push(req);
    const q = queues.get(`${req.method} ${path}`);
    if (!q || q.length === 0) throw new Error(`unexpected request ${req.method} ${path}`);
    const a = q.length > 1 ? q.shift()! : q[0];
    const p = Promise.resolve(a).then((x) => {
      if (x === "network") throw new TypeError("Failed to fetch");
      return new Response(x.status === 204 || x.json === undefined ? null : JSON.stringify(x.json), { status: x.status, headers: { "content-type": "application/json" } });
    });
    pending.push(p.catch(() => {}));
    return p;
  };
  const context: Record<string, unknown> = { document: doc, location, fetch, addEventListener: () => {} };
  for (const name of ["localStorage", "sessionStorage", "indexedDB", "XMLHttpRequest", "WebSocket", "navigator", "window", "setTimeout", "setInterval", "console", "alert", "open", "history"]) {
    Object.defineProperty(context, name, { get() { used.push(name); throw new Error(`${name} is not for these scripts`); } });
  }
  const ctx = vm.createContext(context);
  vm.runInContext(DASH_JS, ctx, { filename: "dash.js" });
  vm.runInContext("Dash.start(function () {});", ctx, { filename: "storage.js" });
  const $ = (id: string): FakeElement => {
    const el = doc.root.all().find((e) => e.id === id);
    if (!el) throw new Error(`no #${id}`);
    return el;
  };
  return {
    doc,
    $,
    fetched,
    left: () => left,
    open: () => $("dash-user-button").getAttribute("aria-expanded") === "true" && $("dash-menu").shown,
    items: () => $("dash-menu").all().filter((e) => e.getAttribute("role") === "menuitem" && e.shown),
    async settle() {
      for (let i = 0; i < 30; i++) {
        await Promise.race([Promise.all(pending), new Promise((r) => globalThis.setTimeout(r, 1))]);
        await new Promise((r) => setImmediate(r));
      }
    },
  };
}

describe("the account menu in the bar", () => {
  it("the name is a menu button, closed, with the menu's roles; Account, Help and Sign out in that order", async () => {
    const t = openPage({ "GET /api/v1/session": session({ help_url: HELP }) });
    await t.settle();
    const button = t.$("dash-user-button");
    expect(button.tagName).toBe("button");
    expect(button.shown).toBe(true);
    expect(t.$("dash-user").textContent).toBe("mara");
    expect([button.getAttribute("aria-haspopup"), button.getAttribute("aria-expanded"), button.getAttribute("aria-controls")]).toEqual(["menu", "false", "dash-menu"]);
    expect(t.$("dash-menu").getAttribute("role")).toBe("menu");
    expect(t.open()).toBe(false);
    button.click();
    expect(t.open()).toBe(true);
    expect(t.items().map((e) => e.textContent)).toEqual(["Account", "Help", "Sign out"]);
    const [account, help] = t.items();
    expect(account.getAttribute("href")).toBe("/account");
    expect([help.getAttribute("href"), help.getAttribute("target"), help.getAttribute("rel")]).toEqual([HELP, "_blank", "noopener noreferrer"]);
    expect(t.doc.activeElement).toBe(account);
  });

  it("without a help address, or with one not of the strict https shape, there is no Help item", async () => {
    for (const help of [undefined, null, "javascript:alert(1)", "http://www.example.com/help", "//evil.example.net/", 7, `https://www.example.com/${"a".repeat(300)}`]) {
      const t = openPage({ "GET /api/v1/session": session(help === undefined ? {} : { help_url: help }) });
      await t.settle();
      t.$("dash-user-button").click();
      expect(t.items().map((e) => e.textContent), String(help)).toEqual(["Account", "Sign out"]);
    }
  });

  it("ArrowDown opens on the first item and ArrowUp on the last; Enter and Space are left to the button's own click, which opens on the first; the arrows, Home and End move round", async () => {
    for (const [key, first] of [["ArrowDown", "Account"], ["ArrowUp", "Sign out"]] as const) {
      const t = openPage({ "GET /api/v1/session": session({ help_url: HELP }) });
      await t.settle();
      const ev = t.$("dash-user-button").dispatch("keydown", { key });
      expect(ev.defaultPrevented, key).toBe(true);
      expect(t.open(), key).toBe(true);
      expect(t.doc.activeElement?.textContent, key).toBe(first);
    }
    // Enter and Space on the button do nothing of their own (no browser can open and then close the
    // menu on one press): the browser turns them into the button's click, which opens on the first item.
    for (const key of ["Enter", " "]) {
      const t = openPage({ "GET /api/v1/session": session({ help_url: HELP }) });
      await t.settle();
      const button = t.$("dash-user-button");
      const ev = button.dispatch("keydown", { key });
      expect([ev.defaultPrevented, t.open()], key).toEqual([false, false]);
      button.click();
      expect([t.open(), t.doc.activeElement?.textContent], key).toEqual([true, "Account"]);
    }
    const t = openPage({ "GET /api/v1/session": session({ help_url: HELP }) });
    await t.settle();
    t.$("dash-user-button").dispatch("keydown", { key: "ArrowDown" });
    const at = () => t.doc.activeElement?.textContent;
    t.doc.activeElement!.dispatch("keydown", { key: "ArrowDown" });
    expect(at()).toBe("Help");
    t.doc.activeElement!.dispatch("keydown", { key: "ArrowDown" });
    expect(at()).toBe("Sign out");
    t.doc.activeElement!.dispatch("keydown", { key: "ArrowDown" });
    expect(at()).toBe("Account");
    t.doc.activeElement!.dispatch("keydown", { key: "ArrowUp" });
    expect(at()).toBe("Sign out");
    t.doc.activeElement!.dispatch("keydown", { key: "Home" });
    expect(at()).toBe("Account");
    t.doc.activeElement!.dispatch("keydown", { key: "End" });
    expect(at()).toBe("Sign out");
  });

  it("Escape closes and gives the focus back to the button; Tab closes; a click outside closes; a second click on the button closes", async () => {
    const t = openPage({ "GET /api/v1/session": session() });
    await t.settle();
    const button = t.$("dash-user-button");
    button.dispatch("keydown", { key: "ArrowDown" });
    t.doc.activeElement!.dispatch("keydown", { key: "Escape" });
    expect([t.open(), t.doc.activeElement]).toEqual([false, button]);
    button.dispatch("keydown", { key: "ArrowDown" });
    const tab = t.doc.activeElement!.dispatch("keydown", { key: "Tab" });
    expect([t.open(), tab.defaultPrevented]).toEqual([false, false]);
    button.click();
    t.$("x").click();
    expect(t.open()).toBe(false);
    button.click();
    button.click();
    expect(t.open()).toBe(false);
  });

  it("Sign out sends today's request with the anti-forgery header and goes to the sign-in page", async () => {
    const t = openPage({ "GET /api/v1/session": session(), "POST /api/v1/signout": { status: 204 } });
    await t.settle();
    t.$("dash-user-button").click();
    t.items().at(-1)!.click();
    await t.settle();
    const sent = t.fetched.at(-1)!;
    expect([sent.method, sent.path, sent.headers["X-Csrf-Token"]]).toEqual(["POST", "/api/v1/signout", "c".repeat(64)]);
    expect(t.left()).toBe("/signin");
  });

  it("a sign-out that fails says so in the page's line and keeps the person here", async () => {
    const t = openPage({ "GET /api/v1/session": session(), "POST /api/v1/signout": { status: 500, json: { error: "internal" } } });
    await t.settle();
    t.$("dash-user-button").click();
    t.items().at(-1)!.click();
    await t.settle();
    expect(t.left()).toBe(null);
    expect(t.$("dash-load").textContent).toBe("Something went wrong. Try again in a moment.");
  });
});

describe("the account menu's markup", () => {
  it("is exactly this block in every dashboard page, between the tabs and the end of the bar", () => {
    const BLOCK = `  <div class="who" id="dash-who">
    <button type="button" class="who-button" id="dash-user-button" aria-haspopup="menu" aria-expanded="false" aria-controls="dash-menu" hidden><span class="who-name" id="dash-user"></span><span class="who-chevron" aria-hidden="true"></span></button>
    <ul class="who-menu" id="dash-menu" role="menu" aria-labelledby="dash-user-button" hidden>
      <li role="none"><a role="menuitem" tabindex="-1" id="dash-menu-account" href="/account">Account</a></li>
      <li role="none" id="dash-menu-help-item" hidden><a role="menuitem" tabindex="-1" id="dash-menu-help" target="_blank" rel="noopener noreferrer">Help</a></li>
      <li role="none"><button type="button" role="menuitem" tabindex="-1" id="dash-menu-signout">Sign out</button></li>
    </ul>
  </div>
</header>`;
    expect(PAGE.split(BLOCK)).toHaveLength(2);
    expect(PAGE.indexOf("</nav>")).toBeLessThan(PAGE.indexOf(BLOCK));
  });
});
