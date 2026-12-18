// The appearance chosen in the account menu (src/dash/theme.ts): /dash/theme.js, the one blocking
// script in the head of every page of the signed-in area, run here in a fresh Node `vm` context
// against a stand-in root element, localStorage and the system's scheme. It reads the choice kept in
// this browser's localStorage and sets the root element's data-theme before anything is painted
// ("light" or "dark"; none for System), and it is how the account menu and the Subscribe page read
// and change it (the global DashTheme). Storage that fails in any way is System. Also here: every
// page of the signed-in area loads it that way, and the policies that list their scripts one by one
// name it. Node only: the Workers runtime runs no code from a string.
//
// What this leaves unproven: a real browser's first paint (the script blocks the parser before the
// body exists, and the stylesheet's own rules do the rest), which docs/dashboard-browser-check.md asks.
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { ACCOUNT_PAGE_HEADERS } from "../src/pages.ts";
import { THEME_JS, THEME_KEY, THEME_SCRIPT_PATH } from "../src/dash/theme.ts";
import { DASH_LINK_PAGES, DASH_PAGES, SUBSCRIBE_CSP, TERMS_PAGE, TOURS_PAGE_NO_EMBED } from "../src/dash/routes.ts";
import { EDITOR_HTML, editorCsp } from "../src/dash/editor.ts";
import { clipCsp, clipHtml } from "../src/dash/clip.ts";
import { imageEditorCsp, imageEditorHtml } from "../src/dash/image-editor.ts";
import { RETURN_HTML, subscribeHtml } from "../src/dash/billing.ts";
import { dashHtml } from "../src/dash/shell.ts";
import { OFFER_PERSONAL } from "./fake-stripe.ts";
import { FakeDocument } from "./pages-dom.ts";

type Listener = (e: { matches?: boolean; key?: string | null }) => void;

/** One browser tab: the root element, the system's scheme, and localStorage (or one that fails). */
function tab(opts: { stored?: string | null; storage?: "ok" | "throws" | "missing" | "getter-throws" | "set-throws"; systemDark?: boolean; noMatchMedia?: boolean } = {}) {
  const attrs = new Map<string, string>();
  const root = {
    setAttribute: (k: string, v: string) => void attrs.set(k, String(v)),
    removeAttribute: (k: string) => void attrs.delete(k),
    getAttribute: (k: string) => (attrs.has(k) ? attrs.get(k)! : null),
  };
  const items = new Map<string, string>();
  if (opts.stored !== undefined && opts.stored !== null) items.set(THEME_KEY, opts.stored);
  const how = opts.storage ?? "ok";
  const storage = {
    getItem: (k: string) => {
      if (how === "throws") throw new Error("SecurityError");
      return items.has(k) ? items.get(k)! : null;
    },
    setItem: (k: string, v: string) => {
      if (how === "throws" || how === "set-throws") throw new Error("QuotaExceededError");
      items.set(k, String(v));
    },
    removeItem: (k: string) => {
      if (how === "throws" || how === "set-throws") throw new Error("SecurityError");
      items.delete(k);
    },
  };
  let dark = opts.systemDark === true;
  const mediaListeners: Listener[] = [];
  const windowListeners = new Map<string, Listener[]>();
  const window: Record<string, unknown> = {
    addEventListener: (t: string, f: Listener) => void windowListeners.set(t, [...(windowListeners.get(t) ?? []), f]),
  };
  if (how === "getter-throws") Object.defineProperty(window, "localStorage", { get() { throw new Error("SecurityError"); } });
  else if (how !== "missing") window.localStorage = storage;
  if (opts.noMatchMedia !== true) {
    window.matchMedia = (q: string) => {
      expect(q).toBe("(prefers-color-scheme: dark)");
      return {
        get matches() { return dark; },
        addEventListener: (t: string, f: Listener) => { if (t === "change") mediaListeners.push(f); },
      };
    };
  }
  const document = { documentElement: root };
  const context: Record<string, unknown> = { window, document };
  // The script reaches nothing else: no request, no timer, no cookie.
  for (const name of ["fetch", "XMLHttpRequest", "setTimeout", "setInterval", "navigator", "location", "history", "sessionStorage", "indexedDB"]) {
    Object.defineProperty(context, name, { get() { throw new Error(`${name} is not for the theme script`); } });
  }
  const ctx = vm.createContext(context);
  vm.runInContext(THEME_JS, ctx, { filename: "theme.js" });
  const theme = vm.runInContext("DashTheme", ctx) as { choice(): string; scheme(): string; set(v: unknown): void; onChange(fn: (s: string, cause: string) => void): void };
  return {
    theme,
    attr: () => root.getAttribute("data-theme"),
    items,
    systemTo(v: boolean) {
      dark = v;
      for (const f of mediaListeners) f({ matches: v });
    },
    otherTab(v: string | null) {
      if (v === null) items.delete(THEME_KEY);
      else items.set(THEME_KEY, v);
      for (const f of windowListeners.get("storage") ?? []) f({ key: THEME_KEY });
    },
    /** Another tab cleared this browser's storage (localStorage.clear()): the event's key is null. */
    otherTabCleared() {
      items.clear();
      for (const f of windowListeners.get("storage") ?? []) f({ key: null });
    },
    /** Another tab changed another key of storage. */
    otherKey(k: string) {
      for (const f of windowListeners.get("storage") ?? []) f({ key: k });
    },
  };
}

describe("the theme script", () => {
  it("System by default: no attribute, the scheme the system's", () => {
    for (const systemDark of [false, true]) {
      const t = tab({ systemDark });
      expect([t.attr(), t.theme.choice(), t.theme.scheme()]).toEqual([null, "system", systemDark ? "dark" : "light"]);
    }
  });

  it("a stored Light or Dark is on the root element at once, whatever the system's scheme", () => {
    for (const systemDark of [false, true]) {
      for (const v of ["light", "dark"]) {
        const t = tab({ stored: v, systemDark });
        expect([t.attr(), t.theme.choice(), t.theme.scheme()], `${v} ${systemDark}`).toEqual([v, v, v]);
      }
    }
  });

  it("anything else stored is System", () => {
    for (const v of ["system", "Dark", " dark", "blue", "", "null", '{"a":1}']) {
      const t = tab({ stored: v, systemDark: true });
      expect([t.attr(), t.theme.choice(), t.theme.scheme()], v).toEqual([null, "system", "dark"]);
    }
  });

  it("storage that fails, or none at all, is System, and nothing is thrown", () => {
    for (const storage of ["throws", "missing", "getter-throws"] as const) {
      const t = tab({ stored: "dark", storage });
      expect([t.attr(), t.theme.choice(), t.theme.scheme()], storage).toEqual([null, "system", "light"]);
      // Choosing still changes this page, and throws nothing; it is only not remembered.
      expect(() => t.theme.set("dark"), storage).not.toThrow();
      expect([t.attr(), t.theme.choice()], storage).toEqual(["dark", "dark"]);
    }
    const t = tab({ storage: "set-throws" });
    expect(() => t.theme.set("light")).not.toThrow();
    expect([t.attr(), t.theme.choice()]).toEqual(["light", "light"]);
    expect(() => t.theme.set("system")).not.toThrow();
    expect(t.attr()).toBe(null);
  });

  it("without matchMedia, System is light", () => {
    const t = tab({ noMatchMedia: true });
    expect([t.attr(), t.theme.scheme()]).toEqual([null, "light"]);
  });

  it("set keeps Light and Dark in storage under its one key and takes the key away for System; nothing else is taken", () => {
    const t = tab();
    t.theme.set("dark");
    expect([t.attr(), [...t.items]]).toEqual(["dark", [[THEME_KEY, "dark"]]]);
    t.theme.set("light");
    expect([t.attr(), [...t.items]]).toEqual(["light", [[THEME_KEY, "light"]]]);
    t.theme.set("system");
    expect([t.attr(), [...t.items]]).toEqual([null, []]);
    for (const junk of ["blue", "", null, undefined, 1, {}, "Dark"]) {
      t.theme.set(junk);
      expect([t.attr(), t.theme.choice(), [...t.items]], String(junk)).toEqual([null, "system", []]);
    }
  });

  it("tells who listens: every use of this page's switch (even one that leaves the scheme as it is), and otherwise once per change of the scheme (the system's under System only)", () => {
    const t = tab({ systemDark: false });
    const heard: string[] = [];
    t.theme.onChange((s) => heard.push(s));
    // A choice that leaves the scheme light is still told, as a choice (the Subscribe page may need to fix its form).
    t.theme.set("light");
    expect(heard).toEqual(["light"]);
    t.theme.set("dark");
    expect(heard).toEqual(["light", "dark"]);
    t.systemTo(true);
    t.systemTo(false);
    expect(heard).toEqual(["light", "dark"]);
    t.theme.set("system");
    expect(heard).toEqual(["light", "dark", "light"]);
    t.systemTo(true);
    expect(heard).toEqual(["light", "dark", "light", "dark"]);
    // A listener that throws stops nobody.
    t.theme.onChange(() => { throw new Error("x"); });
    t.theme.onChange((s) => heard.push(`second ${s}`));
    t.systemTo(false);
    expect(heard.slice(4)).toEqual(["light", "second light"]);
  });

  it("tells each listener why the scheme changed: \"choice\" for a set here, \"system\" for the system's scheme under System, \"storage\" for another tab", () => {
    const t = tab({ systemDark: false });
    const heard: string[] = [];
    t.theme.onChange((s, cause) => heard.push(`${s} ${cause}`));
    t.theme.set("dark");
    t.theme.set("system");
    t.systemTo(true);
    t.otherTab("light");
    t.otherTab(null);
    expect(heard).toEqual(["dark choice", "light choice", "dark system", "light storage", "dark storage"]);
  });

  it("a choice that leaves the scheme as it is reaches listeners as a choice; a system or storage change that leaves it as it is reaches nobody", () => {
    const t = tab({ systemDark: true });
    const heard: string[] = [];
    t.theme.onChange((s, cause) => heard.push(`${s} ${cause}`));
    // System, dark: picking Dark keeps the page dark, and is told.
    t.theme.set("dark");
    expect([t.attr(), heard]).toEqual(["dark", ["dark choice"]]);
    t.theme.set("dark");
    expect(heard).toEqual(["dark choice", "dark choice"]);
    // Under Dark the system's scheme changes nothing, and another tab storing the same Dark tells nobody.
    t.systemTo(false);
    t.otherTab("dark");
    expect(heard).toEqual(["dark choice", "dark choice"]);
  });

  it("storage cleared in another tab (key null) returns this tab to System; another key changes nothing", () => {
    const t = tab({ stored: "dark", systemDark: false });
    const heard: string[] = [];
    t.theme.onChange((s, cause) => heard.push(`${s} ${cause}`));
    t.otherKey("something-else");
    expect([t.attr(), t.theme.choice(), heard]).toEqual(["dark", "dark", []]);
    t.otherTabCleared();
    expect([t.attr(), t.theme.choice(), t.theme.scheme(), heard]).toEqual([null, "system", "light", ["light storage"]]);
  });

  it("follows a choice made in another tab of the same browser", () => {
    const t = tab();
    const heard: string[] = [];
    t.theme.onChange((s) => heard.push(s));
    t.otherTab("dark");
    expect([t.attr(), t.theme.choice(), heard]).toEqual(["dark", "dark", ["dark"]]);
    t.otherTab(null);
    expect([t.attr(), t.theme.choice(), heard]).toEqual([null, "system", ["dark", "light"]]);
  });

  it("is plain text with no request, no cookie, no other storage and no address", () => {
    for (const api of ["fetch(", "XMLHttpRequest", "sessionStorage", "indexedDB", "cookie", "location", "history", "eval(", "Function(", "import(", "innerHTML", "setTimeout", "postMessage"]) expect(THEME_JS, api).not.toContain(api);
    expect(THEME_JS.match(/localStorage/g)).toHaveLength(1);
    expect(THEME_KEY).toMatch(/^[a-z-]+$/);
  });
});

/** Every page of the signed-in area, as served (the editor's, the clip editor's and the image editor's included). */
function signedInPages(): [string, string][] {
  return [
    ...DASH_PAGES.map((p) => [p.path, p.html] as [string, string]),
    ["/tours (no embed)", TOURS_PAGE_NO_EMBED.html],
    ...DASH_LINK_PAGES.map((p) => [p.path, p.html] as [string, string]),
    ["/tours/:id/edit", EDITOR_HTML],
    ["/gifs/:id/edit", clipHtml({ maxBytes: 1, restrictedMaxBytes: 1 })],
    ["/images/:id/edit", imageEditorHtml({ maxBytes: 1, restrictedMaxBytes: 1 })],
    ["/billing/subscribe", subscribeHtml(OFFER_PERSONAL)],
    ["/billing/subscribe (prices not known)", subscribeHtml(null)],
    ["/billing/return", RETURN_HTML],
  ];
}

describe("no flash: every page of the signed-in area sets the choice before the first paint", () => {
  it("dashHtml puts the theme script in the head, blocking (no defer, no async), before the stylesheet and every other script", () => {
    const page = dashHtml({ title: "x", active: "storage", main: "<p>x</p>", script: "/dash/storage.js" });
    expect(page).toContain(`<meta name="referrer" content="no-referrer">\n<script src="${THEME_SCRIPT_PATH}"></script>\n<title>`);
    expect(THEME_SCRIPT_PATH).toBe("/dash/theme.js");
  });

  it("every page of the signed-in area: the theme script first of its scripts, the only one without defer, in the head before any stylesheet", () => {
    for (const [path, html] of signedInPages()) {
      const doc = new FakeDocument(html);
      const scripts = doc.root.all().filter((e) => e.tagName === "script");
      expect(scripts[0].getAttribute("src"), path).toBe(THEME_SCRIPT_PATH);
      expect([scripts[0].hasAttribute("defer"), scripts[0].hasAttribute("async"), scripts[0].textContent], path).toEqual([false, false, ""]);
      for (const s of scripts.slice(1)) expect(s.hasAttribute("defer"), `${path} ${s.getAttribute("src")}`).toBe(true);
      expect(doc.head.contains(scripts[0]), path).toBe(true);
      expect(html.indexOf(THEME_SCRIPT_PATH), path).toBeLessThan(html.indexOf('rel="stylesheet"'));
      expect(html.split(THEME_SCRIPT_PATH), path).toHaveLength(2);
    }
  });

  it("the terms screen, outside the bar, follows the system as before: no theme script", () => {
    expect(TERMS_PAGE.html).not.toContain(THEME_SCRIPT_PATH);
  });
});

describe("the policies", () => {
  const hosts = { app: "app.example.com" } as never;
  it("'self' already allows the theme script: the pages' own policy and the Subscribe page's are as before", () => {
    expect(ACCOUNT_PAGE_HEADERS["content-security-policy"]).toBe("default-src 'none'; img-src 'self'; style-src 'self'; font-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    expect(SUBSCRIBE_CSP).toBe("default-src 'none'; img-src 'self' https://*.stripe.com; style-src 'self'; font-src 'self'; script-src 'self' https://js.stripe.com https://checkout.stripe.com; frame-src https://js.stripe.com https://checkout.stripe.com; connect-src 'self' https://api.stripe.com https://checkout.stripe.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  });

  it("the three editors' policies, which list their scripts one by one, name the theme script first and nothing else new", () => {
    for (const [what, csp] of [["editor", editorCsp({ hosts })], ["clip", clipCsp({ hosts })], ["image", imageEditorCsp({ hosts })]] as const) {
      const script = /script-src ([^;]+);/.exec(csp)![1].split(" ");
      expect(script[0], what).toBe("https://app.example.com/dash/theme.js");
      expect(script.slice(1, 2), what).toEqual(["https://app.example.com/dash/dash.js"]);
      expect(script.at(-1), what).toBe("https://app.example.com/dash/billing.js");
      expect(script, what).toHaveLength(4);
    }
  });
});
