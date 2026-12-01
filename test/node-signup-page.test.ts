// What the sign-up page's script does when it runs (src/signin/signup-page.ts): /signup/signup.js run in
// a fresh Node `vm` context against a stand-in document built from the page's own HTML
// (test/pages-dom.ts), with a stand-in address bar, history and fetch that answers from the test, as
// test/node-invite-page.test.ts runs the invite page. It walks the page through every state: no code,
// the username step, made, a dead link (every 404), an address with an account, paused, closed, a
// browser signed in, a network the site cannot tell, and too many tries. Node only: the Workers runtime
// runs no code from a string.
import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { SIGNUP_HTML, SIGNUP_JS, SIGNUP_JS_NEXT } from "../src/signin/signup-page.ts";
import { SIGNUP_PAGE_WORDS as W, SIGNUP_SAYS } from "../src/signup-words.ts";
import { FakeDocument, type FakeElement, visibleText } from "./pages-dom.ts";

const APP = "https://app.example.com";
const CODE = "dpn_" + "0123456789abcdef0123456789abcdef01234567";
const NOW = Date.UTC(2026, 10, 20, 12);

type Answer = { status: number; json?: unknown; headers?: Record<string, string> } | "network";
type Fetched = { method: string; path: string; body: string | undefined };

const violations: string[][] = [];
afterEach(() => {
  for (const v of violations.splice(0)) expect(v, "the script used something it must not").toEqual([]);
});

function openPage(url: string, table: Record<string, Answer | Answer[]>, script: string = SIGNUP_JS) {
  const doc = new FakeDocument(SIGNUP_HTML);
  let current = new URL(url);
  let left: string | null = null;
  const fetched: Fetched[] = [];
  const pending: Promise<unknown>[] = [];
  const used: string[] = [];
  violations.push(used);
  const queues = new Map(Object.entries(table).map(([k, v]) => [k, Array.isArray(v) ? [...v] : [v]]));
  const location = {
    get hash() {
      return current.hash;
    },
    get pathname() {
      return current.pathname;
    },
    get search() {
      return current.search;
    },
    replace(path: string) {
      left = path;
    },
    assign(path: string) {
      left = path;
    },
  };
  const history = {
    replaceState(_s: unknown, _t: string, next: string) {
      current = new URL(next, current);
    },
  };
  const fetch = (path: string, init: Record<string, unknown> = {}) => {
    const req: Fetched = { method: String(init.method ?? "GET"), path, body: init.body as string | undefined };
    fetched.push(req);
    const q = queues.get(`${req.method} ${path}`);
    if (!q || q.length === 0) throw new Error(`unexpected request ${req.method} ${path}`);
    const a = q.length > 1 ? q.shift()! : q[0];
    const p = Promise.resolve(a).then((x) => {
      if (x === "network") throw new TypeError("Failed to fetch");
      return new Response(x.json === undefined ? null : JSON.stringify(x.json), { status: x.status, headers: { "content-type": "application/json", ...x.headers } });
    });
    pending.push(p.catch(() => {}));
    return p;
  };
  const context: Record<string, unknown> = { document: doc, location, history, fetch };
  for (const name of ["localStorage", "sessionStorage", "indexedDB", "XMLHttpRequest", "WebSocket", "navigator", "window", "setTimeout", "setInterval", "console", "alert"]) {
    Object.defineProperty(context, name, {
      get() {
        used.push(name);
        throw new Error(`${name} is not for this page's script`);
      },
    });
  }
  const ctx = vm.createContext(context);
  vm.runInContext(`(function () { var Real = Date; Date = function (v) { return arguments.length === 0 ? new Real(${NOW}) : new Real(v); }; Date.now = function () { return ${NOW}; }; Date.prototype = Real.prototype; })();`, ctx);
  vm.runInContext(script, ctx, { filename: "signup.js" });
  const $ = (id: string): FakeElement => {
    const el = doc.root.all().find((e) => e.id === id);
    if (!el) throw new Error(`no #${id}`);
    return el;
  };
  return {
    $,
    fetched,
    url: () => current.href,
    left: () => left,
    shows: () => visibleText(doc),
    async settle() {
      for (let i = 0; i < 30; i++) {
        await Promise.race([Promise.all(pending), new Promise((r) => setTimeout(r, 1))]);
        await new Promise((r) => setImmediate(r));
      }
    },
  };
}

const CHECK = "POST /api/v1/signup/check";
const COMPLETE = "POST /api/v1/signup/complete";
const FOUND: Answer = { status: 200, json: { email: "mara@example.com", expires_at: NOW + 900_000 } };
const refusal = (status: number, error: string, detail = "x"): Answer => ({ status, json: { error, detail } });

/** The state shown, by its section's id. */
const shown = (t: ReturnType<typeof openPage>) => ["opening", "choose", "dead", "taken", "paused", "closed", "here"].filter((id) => !t.$(id).hidden);

describe("the sign-up page's script", () => {
  it("takes the code out of the address first; with no code it is the dead-link state and asks nothing", async () => {
    const t = openPage(`${APP}/signup`, {});
    await t.settle();
    expect(shown(t)).toEqual(["dead"]);
    expect(t.fetched).toEqual([]);
    expect(t.shows()).toContain(W.deadHeading);
    const withCode = openPage(`${APP}/signup#${CODE}`, { [CHECK]: FOUND });
    expect(withCode.url()).toBe(`${APP}/signup`);
  });

  it("the username step says whose account it will be, and a press makes it and goes to the Connections page", async () => {
    const t = openPage(`${APP}/signup#${CODE}`, { [CHECK]: FOUND, [COMPLETE]: { status: 200, json: { ok: true } } });
    await t.settle();
    expect(shown(t)).toEqual(["choose"]);
    expect(t.shows().join(" ")).toContain(`${W.chooseBefore}mara@example.com${W.chooseAfter}`);
    expect(JSON.parse(t.fetched[0].body!)).toEqual({ code: CODE });
    t.$("username").value = "Mara";
    t.$("choose-button").dispatch("click");
    await t.settle();
    expect(t.shows()).toContain(SIGNUP_SAYS.badUsername);
    expect(t.fetched).toHaveLength(1);
    t.$("username").value = " mara ";
    t.$("choose-button").dispatch("click");
    await t.settle();
    expect(JSON.parse(t.fetched[1].body!)).toEqual({ code: CODE, username: "mara" });
    expect(t.left()).toBe("/connections");
  });

  it("every 404 of either request is the dead-link state", async () => {
    for (const answer of [refusal(404, "signup_invalid"), refusal(404, "not_found")]) {
      const looked = openPage(`${APP}/signup#${CODE}`, { [CHECK]: answer });
      await looked.settle();
      expect(shown(looked)).toEqual(["dead"]);
      const made = openPage(`${APP}/signup#${CODE}`, { [CHECK]: FOUND, [COMPLETE]: answer });
      await made.settle();
      made.$("username").value = "mara";
      made.$("choose-button").dispatch("click");
      await made.settle();
      expect(shown(made)).toEqual(["dead"]);
    }
  });

  it("an address with an account, paused, closed and signed in each have their state, the first three with a way back to sign in", async () => {
    const cases: [Answer, string, string[]][] = [
      [refusal(409, "has_account"), "taken", [W.takenHeading, W.takenLink]],
      [refusal(409, "signup_paused"), "paused", [W.pausedHeading, W.pausedLead, W.backToSignin]],
      [refusal(409, "signup_closed"), "closed", [W.closedHeading, W.closedLead, W.backToSignin]],
      [refusal(409, "signed_in"), "here", [W.hereHeading]],
    ];
    for (const [answer, state, words] of cases) {
      for (const at of ["check", "complete"]) {
        const t = openPage(`${APP}/signup#${CODE}`, at === "check" ? { [CHECK]: answer } : { [CHECK]: FOUND, [COMPLETE]: answer });
        await t.settle();
        if (at === "complete") {
          t.$("username").value = "mara";
          t.$("choose-button").dispatch("click");
          await t.settle();
        }
        expect(shown(t), `${state} at ${at}`).toEqual([state]);
        for (const w of words) expect(t.shows(), `${state} at ${at}`).toContain(w);
      }
    }
    expect(W.closedLead + W.closedHeading).not.toMatch(/today|tomorrow/i);
    // The links lead to the sign-in page.
    const t = openPage(`${APP}/signup#${CODE}`, { [CHECK]: refusal(409, "signup_paused") });
    await t.settle();
    expect(t.$("paused").all().filter((e) => e.tagName.toLowerCase() === "a").map((e) => e.getAttribute("href"))).toEqual(["/signin"]);
  });

  it("a network the site cannot tell, and too many tries, are said where the person is, with Try again", async () => {
    const t = openPage(`${APP}/signup#${CODE}`, { [CHECK]: [refusal(403, "network_unknown"), refusal(429, "rate_limited")] });
    await t.settle();
    expect(shown(t)).toEqual(["opening"]);
    expect(t.shows()).toContain(W.networkUnknown);
    t.$("opening-button").dispatch("click");
    await t.settle();
    expect(t.shows().join(" ")).toMatch(/Too many tries\. Wait \d+ minutes and try again\./);
  });

  it("with SIGNUP_NEXT_URL, the made account goes where the answer says, and without that field to the Connections page", async () => {
    const away = openPage(`${APP}/signup#${CODE}`, { [CHECK]: FOUND, [COMPLETE]: { status: 200, json: { ok: true, next: "https://www.example.com/download/windows" } } }, SIGNUP_JS_NEXT);
    await away.settle();
    away.$("username").value = "mara";
    away.$("choose-button").dispatch("click");
    await away.settle();
    expect(away.left()).toBe("https://www.example.com/download/windows");
    const home = openPage(`${APP}/signup#${CODE}`, { [CHECK]: FOUND, [COMPLETE]: { status: 200, json: { ok: true } } }, SIGNUP_JS_NEXT);
    await home.settle();
    home.$("username").value = "mara";
    home.$("choose-button").dispatch("click");
    await home.settle();
    expect(home.left()).toBe("/connections");
  });

  it("with SIGNUP_NEXT_URL, an answer whose next is not an address of the setting's shape goes to the Connections page", async () => {
    for (const bad of ["javascript:alert(1)", "//evil.example.net/", 7, "", "http://evil.example.net/x", `https://www.example.com/${"a".repeat(300)}`]) {
      const t = openPage(`${APP}/signup#${CODE}`, { [CHECK]: FOUND, [COMPLETE]: { status: 200, json: { ok: true, next: bad } } }, SIGNUP_JS_NEXT);
      await t.settle();
      t.$("username").value = "mara";
      t.$("choose-button").dispatch("click");
      await t.settle();
      expect(t.left(), String(bad)).toBe("/connections");
    }
    const local = openPage(`${APP}/signup#${CODE}`, { [CHECK]: FOUND, [COMPLETE]: { status: 200, json: { ok: true, next: "http://localhost:4000/download" } } }, SIGNUP_JS_NEXT);
    await local.settle();
    local.$("username").value = "mara";
    local.$("choose-button").dispatch("click");
    await local.settle();
    expect(local.left()).toBe("http://localhost:4000/download");
  });
});
