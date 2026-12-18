// The dashboard's Settings page: GET /settings and its own script /dash/settings.js. What their
// answers are (headers, where they answer, that they cost no database or storage call and hold
// nothing about anyone), the wording of the approved Settings mockup with the credit line's
// switch moved there from the Account page, the lock line's sentences (two approved, two not yet),
// and what the script's text may and may not do. What the script does when it runs is tested
// under Node in test/node-dash-settings.test.ts.
import { describe, expect, it } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { SUBSCRIBE_PATH } from "../src/billing-rules.ts";
import { ACCOUNT_HTML, ACCOUNT_JS } from "../src/dash/account.ts";
import { DASH_PAGES } from "../src/dash/routes.ts";
import { BRAND_PICTURE_WORDS, BRAND_WORDS, CREDIT_LOCK_MORE_WORDS, CREDIT_LOCK_WORDS, CREDIT_SWITCH_WORDS, SETTINGS_HTML, SETTINGS_JS, SETTINGS_WORDS, STAMP_WORDS } from "../src/dash/settings.ts";
import { DASH_TABS } from "../src/dash/shell.ts";
import { DASH_CSS, SETTINGS_SKETCH_CSS } from "../src/dash/style.ts";
import { UNDOCUMENTED_ROUTES } from "../src/docs/openapi.ts";
import { HOST_RULES } from "../src/host-gate.ts";
import type { Hosts } from "../src/hosts.ts";
import { SESSION_COOKIE, createSignInCode, csrfFor, redeemSignInCode } from "../src/sessions.ts";
import { send, type Call } from "./bundle.ts";
import { isBrandMarkAlt, withoutSourceLine } from "./dash-checks.ts";
import { FakeDocument, inSourceLine, textNodes } from "./pages-dom.ts";

const HOSTS: Hosts = { tours: "tours.example.com", app: "app.example.com" };
const TOURS = "https://tours.example.com";
const APP = "https://app.example.com";
const UNKNOWN = "https://evil.example.net";
const NOT_FOUND = '{"error":"not_found"}';
const BROWSER = "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0";
const POLICY = "default-src 'none'; img-src 'self'; style-src 'self'; font-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const SECURITY: Record<string, string> = {
  "content-security-policy": POLICY,
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "cross-origin-opener-policy": "same-origin",
};

type Served = { path: string; body: string; type: string };
const PAGE: Served = { path: "/settings", body: SETTINGS_HTML, type: "text/html; charset=utf-8" };
const SCRIPT: Served = { path: "/dash/settings.js", body: SETTINGS_JS, type: "text/javascript; charset=utf-8" };
const ALL = [PAGE, SCRIPT];

const seen = (c: Call) => ({ status: c.status, headers: [...c.headers.entries()].sort(), body: c.text });

function expectServed(r: Call, s: Served, what: string): void {
  expect(r.status, what).toBe(200);
  expect(r.text, what).toBe(s.body);
  expect(Object.fromEntries(r.headers.entries()), what).toEqual({ ...SECURITY, "content-type": s.type });
  expect(r.calls, `${what}: database and storage calls`).toBe(0);
}

async function signedIn(deps: Parameters<typeof seedAccount>[0], opts: { admin?: boolean; username?: string } = {}) {
  const account = await seedAccount(deps, opts);
  const made = await redeemSignInCode(deps, await createSignInCode(deps, account.userId), BROWSER, null);
  expect(made).not.toBeNull();
  return { ...account, cookie: `${SESSION_COOKIE}=${made!.secret}`, secret: made!.secret, sessionId: made!.sessionId, csrf: await csrfFor(made!.secret) };
}

// ---- The wording ----

const SWITCH_LABEL = 'Show "Made with Mythicshot" on shared pages';
const SWITCH_HELP = "A small line under your tours, images and clips that links to Mythicshot.";
const PERSONAL = "Mythicshot Personal always shows this line. Mythicshot Essentials can switch it off.";
const TRIAL = "A trial always shows this line and a small Mythicshot stamp on the picture. Both rules end when you subscribe to Mythicshot Essentials.";

/** Every text of the Settings page's body, in order, hidden parts included. Nothing else may be in it. */
const SETTINGS_WORDING = [
  "Mythicshot",
  "Images",
  "GIFs",
  "Tours",
  "Storage",
  "Connections",
  "Settings",
  "Account",
  "Admin",
  // The account menu under the username (Help is there, hidden, without HELP_URL).
  "Account",
  "Help",
  "Appearance",
  "System",
  "Light",
  "Dark",
  "Sign out",
  "This page needs JavaScript.",
  "Settings",
  "How your workspace's shared pages look to the people you send them to.",
  "Shared pages",
  SWITCH_LABEL,
  SWITCH_HELP,
  // The lock line's link, hidden unless a plan locks the switch; its sentence is filled by the script.
  "See the plans",
  // The brand card (Plan 15), the approved mockup's words, its lock line's link, and the preview beside the cards.
  "Your brand on shared pages",
  "Your own logo, and one colour if you want it, on the pages your viewers see.",
  "Logo",
  "Choose a picture",
  "Remove",
  "PNG or JPG, up to 200 KB. A PNG can have a transparent background; a JPG shows its own background colour. Check it on light and dark in the preview.",
  "Where the logo leads",
  "Your own website. It opens in a new tab.",
  "Colour",
  "Leave each tour's colour as it is",
  "Each tour keeps the colour chosen for it in Mythicshot for Windows.",
  "One colour for every tour",
  "Used for the hotspot, the buttons and the progress dots of all your tours, and the links on image and clip pages.",
  "Save",
  "See the plans",
  // The own stamp card (Plan 16), the approved mockup's words, and its lock line's link.
  "Your own stamp",
  "Your logo in a corner of the picture on your tours, images and clips. The page draws it; your files and downloads stay clean.",
  "Stamp",
  "No stamp",
  "Nothing over the picture.",
  "Your logo",
  "The logo above, on a small dark chip. It links where the logo leads.",
  "Add a logo above first.",
  // Approved wording (STAMP_KEPT_WORDS, 2026-11-30), shown only while "Your logo" stays chosen with no logo.
  "Your logo stays chosen, and the stamp comes back when you add a logo.",
  "Corner",
  "Top left",
  "Top right",
  "Bottom left",
  "Bottom right",
  "The stamp moves aside when a step points at that corner.",
  // The shape of the stamp (0035), words approved by the owner: the legend and its two choices.
  "Shape",
  "Pill",
  "Rectangle",
  "See the plans",
  "Preview",
  "Dark tour",
  "Light tour",
  "Setting up your first board",
  "Next",
  "Made with",
  "Mythicshot",
  "A sketch of a tour page as a viewer sees it.",
];
/** The names the brand card and the preview give controls that have no text of their own, as the approved mockup has them. */
const BRAND_NAMES = [
  ["input", "brand-colour", "aria-label", "Colour"],
  ["input", "brand-hex", "aria-label", "Colour as a code"],
  ["aside", "", "aria-label", "Preview"],
  ["div", "", "aria-label", "Preview background"],
];

describe("the Settings page", () => {
  it("answers with the sign-in pages' headers and makes no database or storage call, on one address and on the app address", async () => {
    const one = await makeDeps();
    const two = await makeDeps({ hosts: HOSTS });
    for (const s of ALL) {
      expectServed(await send(one.deps, "GET", s.path, { origin: "https://any.example.org" }), s, `one address ${s.path}`);
      expectServed(await send(two.deps, "GET", s.path, { origin: APP }), s, `app address ${s.path}`);
      const head = await send(two.deps, "HEAD", s.path, { origin: APP });
      expect([head.status, head.bytes.length, head.headers.get("content-security-policy"), head.calls], s.path).toEqual([200, 0, POLICY, 0]);
    }
    expect(DASH_PAGES.filter((p) => p.path === "/settings").map((p) => [p.path, p.html, p.script.path, p.script.body])).toEqual([["/settings", SETTINGS_HTML, "/dash/settings.js", SETTINGS_JS]]);
    // Its tab, between Connections and Account.
    const keys = DASH_TABS.map((t) => t.key);
    expect(keys.slice(keys.indexOf("connections"), keys.indexOf("account") + 1)).toEqual(["connections", "settings", "account"]);
    expect(DASH_TABS.find((t) => t.key === "settings")).toEqual({ key: "settings", label: "Settings", href: "/settings" });
  });

  it("holds nothing about anyone: the same answer for nobody, a member, an admin and a token", async () => {
    const { deps } = await makeDeps({ hosts: HOSTS });
    const admin = await signedIn(deps, { admin: true, username: "setcheck-owner" });
    const member = await signedIn(deps, { username: "setcheck-member" });
    const secrets = [admin.email, member.email, "setcheck-owner", "setcheck-member", admin.userId, member.userId, admin.workspaceId, member.workspaceId, admin.token, member.token, admin.secret, member.secret, admin.sessionId, admin.csrf, member.csrf];
    for (const s of ALL) {
      const nobody = await send(deps, "GET", s.path, { origin: APP });
      const answers = [
        await send(deps, "GET", s.path, { origin: APP, headers: { cookie: admin.cookie, "user-agent": BROWSER } }),
        await send(deps, "GET", s.path, { origin: APP, headers: { cookie: member.cookie, "user-agent": BROWSER } }),
        await send(deps, "GET", s.path, { origin: APP, token: admin.token }),
      ];
      for (const r of [nobody, ...answers]) {
        expect(seen(r), s.path).toEqual(seen(nobody));
        expect(r.calls, s.path).toBe(0);
        expect(r.headers.get("set-cookie"), s.path).toBeNull();
        for (const secret of secrets) expect(r.text, `${s.path} holds ${secret}`).not.toContain(secret);
      }
    }
    for (const text of [SETTINGS_HTML, SETTINGS_JS]) {
      expect(text).not.toContain("/api/v1/admin");
      expect(text).not.toMatch(/accounts|is_admin/);
    }
    expect(new FakeDocument(SETTINGS_HTML).getElementById("tab-admin")!.hidden).toBe(true);
  });

  it("answers on the app address only: the tours address refuses the page and its script", async () => {
    const two = await makeDeps({ hosts: HOSTS });
    await seedAccount(two.deps, { admin: true, username: "setcheck-admin" });
    const viewer = await signedIn(two.deps, { username: "setcheck-viewer" });
    for (const s of ALL) {
      expect(HOST_RULES[`GET ${s.path}`], s.path).toBe("app");
      for (const headers of [{}, { cookie: viewer.cookie }] as Record<string, string>[]) {
        const onTours = await send(two.deps, "GET", s.path, { origin: TOURS, headers });
        expect([onTours.status, onTours.text, onTours.calls, onTours.headers.get("location")], `tours ${s.path}`).toEqual([404, NOT_FOUND, 0, null]);
      }
      const unknown = await send(two.deps, "GET", s.path, { origin: UNKNOWN });
      expect([unknown.status, unknown.bytes.length, unknown.calls], `unknown ${s.path}`).toEqual([421, 0, 0]);
      expect(UNDOCUMENTED_ROUTES[`GET ${s.path}`]?.length ?? 0, s.path).toBeGreaterThan(10);
    }
  });

  it("the wording is the approved mockup's own, the switch's words are set once, and the lock line's sentences are the approved ones and the two proposed", () => {
    const doc = new FakeDocument(SETTINGS_HTML);
    expect(textNodes(doc.body)).toEqual(SETTINGS_WORDING);
    expect(textNodes(doc.head)).toEqual(["Settings"]);
    const named: string[][] = [];
    for (const e of doc.body.all()) {
      for (const name of ["aria-label", "title", "alt", "placeholder"]) {
        if (!e.hasAttribute(name) || isBrandMarkAlt(e, name)) continue;
        // The logo's two pictures carry an empty alt: the box and the preview say nothing more than the card does.
        if (name === "alt" && (e.id === "logo-img" || e.id === "pv-logo-img" || e.id === "pv-own" || e.id.startsWith("pv-ms-"))) expect(e.getAttribute("alt")).toBe("");
        else named.push([e.tagName, e.id, name, e.getAttribute(name)!]);
      }
    }
    expect(named).toEqual(BRAND_NAMES);
    const current = doc.body.all().filter((e) => e.tagName === "a" && e.getAttribute("aria-current") === "page");
    expect(current.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([["Settings", "/settings"]]);
    expect(doc.body.all().filter((e) => e.tagName === "a" && !inSourceLine(e)).map((a) => a.getAttribute("href"))).toEqual(["/images", "/gifs", "/tours", "/storage", "/connections", "/settings", "/account", "/admin", "/account", null, SUBSCRIBE_PATH, SUBSCRIBE_PATH, SUBSCRIBE_PATH]);
    expect(SUBSCRIBE_PATH).toBe("/billing/subscribe");
    // The approved words, each where it belongs.
    expect(SETTINGS_WORDS).toEqual({ title: "Settings", sub: "How your workspace's shared pages look to the people you send them to.", card: "Shared pages", plans: "See the plans" });
    expect(CREDIT_SWITCH_WORDS).toEqual({ label: SWITCH_LABEL, help: SWITCH_HELP });
    expect(doc.getElementById("h-page")!.textContent).toBe("Settings");
    expect(doc.getElementById("h-shared")!.textContent).toBe("Shared pages");
    expect(doc.body.all().find((e) => e.tagName === "label" && e.getAttribute("for") === "credit-line")!.textContent).toBe(SWITCH_LABEL);
    expect(doc.getElementById("credit-hint")!.textContent).toBe(SWITCH_HELP);
    expect(doc.getElementById("credit-plans")!.textContent).toBe("See the plans");
    // The lock line: the two approved sentences verbatim, and the two that wait for approval, in their own constant.
    expect(CREDIT_LOCK_WORDS).toEqual({ personal: PERSONAL, trial: TRIAL });
    expect(Object.keys(CREDIT_LOCK_MORE_WORDS).sort()).toEqual(["lapsed", "site_off"]);
    for (const t of Object.values(CREDIT_LOCK_MORE_WORDS)) expect(t.length).toBeGreaterThan(20);
    // The script holds exactly those four, by lock; a trial and a lapsed subscription get the link, Personal not (the Subscribe page refuses a live subscription).
    expect(SETTINGS_JS).toContain(`var LOCKS = ${JSON.stringify({ ...CREDIT_LOCK_WORDS, ...CREDIT_LOCK_MORE_WORDS })};`);
    expect(SETTINGS_JS).toContain('var PLAN_LOCKS = ["trial","lapsed"];');
    // The switch's words are set in the Settings module and nowhere else: the Account page holds none of the switch.
    for (const text of [ACCOUNT_HTML, ACCOUNT_JS]) {
      for (const gone of [SWITCH_LABEL, SWITCH_HELP, "credit-line", "credit-hint", "credit-message", "row-credit", "/api/v1/workspace/credit-line"]) expect(text, gone).not.toContain(gone);
    }
    for (const api of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "createContextualFragment", "DOMParser", "srcdoc", "confirm(", "alert(", "prompt("]) expect(SETTINGS_JS, api).not.toContain(api);
  });

  it("loads nothing from another origin and carries no inline script, style or handler; its styles use the dashboard's tokens only", () => {
    const doc = new FakeDocument(withoutSourceLine(SETTINGS_HTML));
    const all = doc.root.all();
    expect(all.filter((e) => e.tagName === "script").map((e) => [e.getAttribute("src"), e.hasAttribute("defer"), e.textContent])).toEqual([
      ["/dash/theme.js", false, ""],
      ["/dash/dash.js", true, ""],
      ["/dash/settings.js", true, ""],
    ]);
    expect(all.filter((e) => e.tagName === "style" || e.tagName === "form")).toEqual([]);
    for (const e of all) {
      for (const [name, value] of e.attrs) {
        expect(name === "style" || name.startsWith("on"), `<${e.tagName} ${name}>`).toBe(false);
        if (["src", "href", "action", "formaction", "srcset", "poster", "data"].includes(name)) expect(value, name).toMatch(/^\/(?!\/)/);
      }
    }
    expect(withoutSourceLine(SETTINGS_HTML)).not.toMatch(/https?:|\/\//i);
    expect(SETTINGS_JS).not.toMatch(/setAttribute\("(?:style|on[a-z]+|src|srcdoc|href)"/);
    // The one style the script sets: the preview's accent through the CSSOM (test/dash.test.ts holds it to its one statement).
    expect(SETTINGS_JS.replace('$("pv").style.setProperty("--pv-accent", accent);', "")).not.toMatch(/\.on[a-z]+\s*=|\.href\s*=|\.style\b/);
    // The only addresses it sets: the logo's pictures (the brand card's two and the own stamp's preview), to the session's own logo address with a version of 32 hex digits, or none.
    expect([...SETTINGS_JS.matchAll(/\.src = ([^;]+);/g)].map((m) => m[1])).toEqual(['""', 'LOGO_PATH + "?v=" + stamp.version', '""', 'LOGO_PATH + "?v=" + logo.version', 'LOGO_PATH + "?v=" + logo.version', '""', '""']);
    expect(SETTINGS_JS).toContain("var VERSION = /^[0-9a-f]{32}$/;");
    expect(SETTINGS_JS).toContain("VERSION.test(d.logo.version)");
    // The page's own part of the stylesheet, after the shared rules, with no colour of its own.
    // Less the preview's sketch of a tour page, in a tour's own colours (test/brand-tokens.test.ts).
    const own = DASH_CSS.slice(DASH_CSS.indexOf("/* The Settings page")).replace(SETTINGS_SKETCH_CSS, "");
    expect(DASH_CSS.indexOf("/* The Settings page")).toBeGreaterThan(DASH_CSS.indexOf(".row {"));
    expect(own).toContain(".lock { display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: baseline; padding: 10px 12px; margin-top: 12px; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--ground); color: var(--text); }");
    expect(own.replace(/#card-credit\b/g, "")).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  });

  it("keeps to this site: two requests (the switch read, also again after a 409, and changed), all through Dash.api, and leaving only for /signin", () => {
    expect(SETTINGS_JS).not.toMatch(/\bfetch\(|csrf/i);
    // The switch read (again after a 409) and changed; the brand read (first through ask, again after a 409), changed, its logo sent and removed; the own stamp saved (and the brand read again after a 409).
    expect([...SETTINGS_JS.matchAll(/Dash\.api\(([^)]*)\)/g)].map((m) => m[1]).sort()).toEqual([
      '"DELETE", LOGO_PATH',
      '"GET", BRAND_PATH',
      '"GET", BRAND_PATH',
      '"GET", CREDIT_PATH',
      '"GET", path',
      '"PUT", BRAND_PATH, { link: link === "" ? null : link, colour_mode: one ? "one" : "own", colour: colour }',
      '"PUT", CREDIT_PATH, { hidden: !wanted }',
      '"PUT", LOGO_PATH, file',
      '"PUT", STAMP_PATH, { stamp: on, corner: corner, shape: shape }',
    ]);
    expect(SETTINGS_JS).toContain("return Promise.all([ask(CREDIT_PATH), ask(BRAND_PATH)])");
    expect(SETTINGS_JS).toContain('var BRAND_PATH = "/api/v1/workspace/brand";');
    expect(SETTINGS_JS).toContain('var LOGO_PATH = "/api/v1/workspace/brand/logo";');
    expect(SETTINGS_JS).toContain('var CREDIT_PATH = "/api/v1/workspace/credit-line";');
    const forbidden = ["localStorage", "sessionStorage", "indexedDB", "cookie", "cookieStore", "caches", "postMessage", "window.name", "pushState", "replaceState", "location", "sendBeacon", "XMLHttpRequest", "WebSocket", "EventSource", "import(", "eval(", "Function(", "console.", "window.open", "setInterval(", "setTimeout(", "document.referrer", "navigator"];
    for (const api of forbidden) expect(SETTINGS_JS, api).not.toContain(api);
    expect(SETTINGS_JS).toContain("Dash.signedOut()");
    // Text reaches the page through textContent only: a status line, the two lock lines (emptied, or one of the script's own sentences) and the load line's failure (for either read).
    expect(SETTINGS_JS.match(/\.textContent = /g)).toHaveLength(7);
    expect(SETTINGS_JS).toContain('$("brand-lock-text").textContent = brandOn || locked === null ? "" : BRAND_LOCK;');
    expect(SETTINGS_JS).toContain('$("stamp-lock-text").textContent = stamp.allowed || locked === null ? "" : locked === "trial" ? STAMP_TRIAL_LOCK : STAMP_LOCK;');
    expect(SETTINGS_JS).toContain('$("credit-lock-text").textContent = locked === null ? "" : LOCKS[locked];');
    expect(SETTINGS_JS).toContain("Object.prototype.hasOwnProperty.call(LOCKS, d.locked)");
  });

  it("the brand card: its lock line's one sentence, the three sentences for a refused picture in one constant (approved on 2026-11-30), and a real file input for PNG and JPG", () => {
    expect(BRAND_WORDS.lock).toBe("Your own logo and colour come with Mythicshot Essentials.");
    expect(Object.keys(BRAND_PICTURE_WORDS).sort()).toEqual(["bad_image", "storage_full", "too_large"]);
    expect(SETTINGS_JS).toContain(`var PICTURE = ${JSON.stringify(BRAND_PICTURE_WORDS)};`);
    const doc = new FakeDocument(SETTINGS_HTML);
    const file = doc.getElementById("logo-file")!;
    expect([file.tagName, file.getAttribute("type"), file.getAttribute("accept"), file.hidden]).toEqual(["input", "file", "image/png,image/jpeg", true]);
    expect(doc.getElementById("logo-choose")!.getAttribute("aria-describedby")).toBe("logo-hint brand-message");
    expect(doc.getElementById("brand-link")!.getAttribute("aria-describedby")).toBe("link-hint");
    expect(doc.body.all().filter((e) => e.tagName === "label" && e.getAttribute("for") === "brand-link")).toHaveLength(1);
    expect(doc.getElementById("brand-message")!.getAttribute("role")).toBe("status");
    expect([doc.getElementById("brand-lock")!.hidden, doc.getElementById("brand-plans")!.getAttribute("href")]).toEqual([true, SUBSCRIBE_PATH]);
  });

  it("is usable with the keyboard and a screen reader: the box is labelled, reachable, and described by its hint, its lock line and its status line", () => {
    const doc = new FakeDocument(SETTINGS_HTML);
    const all = doc.root.all();
    const box = doc.getElementById("credit-line")!;
    expect([box.tagName, box.getAttribute("type"), box.className, box.hasAttribute("tabindex"), box.hasAttribute("disabled")]).toEqual(["input", "checkbox", "pick", false, false]);
    expect(all.filter((e) => e.tagName === "label" && e.getAttribute("for") === "credit-line")).toHaveLength(1);
    expect(box.getAttribute("aria-describedby")).toBe("credit-hint credit-lock credit-message");
    for (const id of box.getAttribute("aria-describedby")!.split(" ")) expect(doc.getElementById(id), id).not.toBeNull();
    const lock = doc.getElementById("credit-lock")!;
    expect([lock.tagName, lock.className, lock.hidden]).toEqual(["p", "hint lock", true]);
    expect(doc.getElementById("credit-plans")!.hidden).toBe(true);
    const messages = all.filter((e) => /\b(?:message|load)\b/.test(e.className) && e.parent?.tagName !== "noscript");
    expect(messages.map((m) => m.id).sort()).toEqual(["brand-message", "credit-message", "dash-load", "stamp-message"]);
    for (const m of messages) expect([m.getAttribute("role"), m.getAttribute("aria-live")], `#${m.id}`).toEqual(["status", "polite"]);
    expect(doc.getElementById("credit-message")!.hidden).toBe(true);
    for (const h of all.filter((e) => e.tagName === "h1" || e.tagName === "h2")) expect(h.getAttribute("tabindex"), `#${h.id}`).toBe("-1");
    // The card waits for the answer; every element the script looks up by id is on the page.
    expect(doc.getElementById("settings")!.hidden).toBe(true);
    const ids = new Set(all.map((e) => e.id));
    const asked = [...SETTINGS_JS.matchAll(/\$\("([a-z-]+)"\)/g)].map((m) => m[1]);
    expect(asked.length).toBeGreaterThan(5);
    for (const id of asked) expect(ids.has(id), `#${id}`).toBe(true);
  });

  it("the own stamp card's shape: \"Shape\" directly after \"Corner\", the same control and markup as the corners (Pill chosen), saved by the same request, and the preview sketch takes a class for a rectangle", () => {
    expect([STAMP_WORDS.shape, STAMP_WORDS.shapes]).toEqual(["Shape", { pill: "Pill", rectangle: "Rectangle" }]);
    const doc = new FakeDocument(SETTINGS_HTML);
    const card = doc.getElementById("stamp-fields")!;
    const sets = card.all().filter((e) => e.tagName === "fieldset");
    expect(sets.map((f) => f.all().find((e) => e.tagName === "legend")!.textContent)).toEqual(["Stamp", "Corner", "Shape"]);
    const [, corner, shape] = sets;
    // The same pattern: a fieldset of the "opts" class, its legend a field label, a grid of radio labels.
    expect([shape.className, shape.all().find((e) => e.tagName === "legend")!.className]).toEqual([corner.className, "field-label"]);
    const grid = doc.getElementById("shapes")!;
    expect([grid.tagName, grid.className, grid.parent]).toEqual(["div", doc.getElementById("corners")!.className, shape]);
    const radios = grid.all().filter((e) => e.tagName === "input");
    expect(radios.map((r) => [r.id, r.getAttribute("type"), r.getAttribute("name"), r.getAttribute("value"), r.hasAttribute("checked"), r.parent!.tagName, r.parent!.textContent])).toEqual([
      ["shape-pill", "radio", "shape", "pill", true, "label", "Pill"],
      ["shape-rectangle", "radio", "shape", "rectangle", false, "label", "Rectangle"],
    ]);
    // After the corners' hint, before the card's one status line ("Saved." and the failure sentence).
    const order = card.all().map((e) => e.id).filter((id) => ["corners", "corner-hint", "shapes", "stamp-message"].includes(id));
    expect(order).toEqual(["corners", "corner-hint", "shapes", "stamp-message"]);
    // The script: the two shapes, inert exactly when the corners are, saved at once with the corner, and the sketch's class.
    expect(SETTINGS_JS).toContain('var SHAPES = ["pill","rectangle"];');
    const inert = [...SETTINGS_JS.matchAll(/\$\("(corners|shapes)"\)\.inert = ([^;]+);/g)].map((m) => [m[1], m[2]]);
    expect(inert).toEqual([
      ["corners", "!(stamp.allowed && version !== null && stamp.on)"],
      ["shapes", "!(stamp.allowed && version !== null && stamp.on)"],
      ["corners", "!(on && stamp.allowed && stamp.version !== null)"],
      ["shapes", "!(on && stamp.allowed && stamp.version !== null)"],
    ]);
    expect(SETTINGS_JS).toContain('for (var s = 0; s < SHAPES.length; s++) $("shape-" + SHAPES[s]).addEventListener("change", saveStamp);');
    expect(SETTINGS_JS).toContain('box.className = "pv-stamp " + corner + (chosenShape() === "rectangle" ? " rect" : "");');
    // The trial's sketch keeps the Mythicshot stamp a pill in its corner.
    expect(SETTINGS_JS).toContain('box.className = "pv-stamp br";');
    expect(SETTINGS_SKETCH_CSS).toContain(".pv-stamp.rect { padding: 4px 7px; border-radius: var(--radius-sm); }");
  });
});
