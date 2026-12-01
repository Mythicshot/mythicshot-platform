// The dashboard's routes on the app address: GET / (which sends a person on), each page in
// DASH_PAGES with its own script, the shared stylesheet and script, the terms screen
// (TERMS_PAGE, also the read-only terms) with its own script, and the product's mark
// (/dash/mark.svg) and name (/dash/wordmark-dark.png and -light.png), which the sign-in and
// invite pages show too. Every page and file
// answers its fixed text or bytes with the sign-in pages' headers (ACCOUNT_PAGE_HEADERS): no
// database or storage call, no credential read, nothing about anyone. A page's brand links
// to the site's home page when the HOME_URL setting names one (withHome, src/brand.ts), and its
// source line to the SOURCE_URL setting's address (withSource, src/source.ts).
//
// GET / decides from the request alone whether a session cookie was sent, without looking
// the session up: with one it sends the browser to /tours, without one to /signin. A cookie
// that names no live session lands on /tours, whose script finds no session and sends the
// browser on to /signin. The answer depends only on the request's own cookie, never on
// any account, so it tells nobody anything, and it costs no database call.
import type { Hono } from "hono";
import { MARK_SMALL_SVG, WORDMARK_DARK_PNG, WORDMARK_LIGHT_PNG } from "../brand-assets.ts";
import { PICTURE_CSP } from "../brand-routes.ts";
import { MARK_PATH, WORDMARK_DARK_PATH, WORDMARK_LIGHT_PATH, withHome } from "../brand.ts";
import { withSource } from "../source.ts";
import { ACCOUNT_PAGE_HEADERS } from "../pages.ts";
import type { Config } from "../ports.ts";
import { sessionCookiePresent } from "../sessions.ts";
import { DASH_JS } from "./script.ts";
import { DASH_CSS } from "./style.ts";
import { TOURS_HTML, TOURS_HTML_NO_EMBED, TOURS_JS, TOURS_JS_NO_EMBED, toursCsp } from "./tours.ts";
import { EDITOR_HTML, EDITOR_PATH, EDITOR_SCRIPT_PATH, EDITOR_STYLE_PATH, editorCsp } from "./editor.ts";
import { EDITOR_CSS, EDITOR_JS } from "../editor/assets.ts";
import { GIFS_HTML, GIFS_JS, IMAGES_HTML, IMAGES_JS } from "./media.ts";
import { STORAGE_HTML, STORAGE_JS } from "./storage.ts";
import { ADMIN_HTML, ADMIN_JS } from "./admin.ts";
import { ACCOUNT_HTML, ACCOUNT_JS } from "./account.ts";
import { CONNECTIONS_HTML, CONNECTIONS_JS } from "./connections.ts";
import { SETTINGS_HTML, SETTINGS_JS } from "./settings.ts";
import { ACCOUNT_EMAIL_HTML, ACCOUNT_EMAIL_JS } from "./account-email.ts";
import { TERMS_HTML, TERMS_JS } from "./terms.ts";
import {
  BILLING_JS,
  BILLING_PERSONAL_JS,
  BILLING_PERSONAL_NO_YEARLY_JS,
  BILLING_YEARLY_JS,
  RETURN_HTML,
  RETURN_JS,
  RETURN_PERSONAL_JS,
  SUBSCRIBE_HTML,
  SUBSCRIBE_JS,
  SUBSCRIBE_PERSONAL_HTML,
  SUBSCRIBE_PERSONAL_JS,
  SUBSCRIBE_PERSONAL_NO_YEARLY_HTML,
  SUBSCRIBE_PERSONAL_NO_YEARLY_JS,
  SUBSCRIBE_YEARLY_HTML,
  SUBSCRIBE_YEARLY_JS,
} from "./billing.ts";
import { RETURN_PATH, SUBSCRIBE_PATH, billingConfigured, personalOffered, yearlyOffered } from "../billing-rules.ts";

/** One dashboard page: where it is served, its document, and its own script. */
export type DashPage = { path: string; html: string; script: { path: string; body: string } };

/**
 * The dashboard's pages. A later page adds its line here (see src/dash/shell.ts). The Tours page
 * here is the one with the Embed box, served on a site with embedding on; dashPagesFor gives the
 * pages a site serves.
 */
export const DASH_PAGES: readonly DashPage[] = [
  { path: "/images", html: IMAGES_HTML, script: { path: "/dash/images.js", body: IMAGES_JS } },
  { path: "/gifs", html: GIFS_HTML, script: { path: "/dash/gifs.js", body: GIFS_JS } },
  { path: "/tours", html: TOURS_HTML, script: { path: "/dash/tours.js", body: TOURS_JS } },
  { path: "/storage", html: STORAGE_HTML, script: { path: "/dash/storage.js", body: STORAGE_JS } },
  { path: "/connections", html: CONNECTIONS_HTML, script: { path: "/dash/connections.js", body: CONNECTIONS_JS } },
  { path: "/settings", html: SETTINGS_HTML, script: { path: "/dash/settings.js", body: SETTINGS_JS } },
  { path: "/admin", html: ADMIN_HTML, script: { path: "/dash/admin.js", body: ADMIN_JS } },
  { path: "/account", html: ACCOUNT_HTML, script: { path: "/dash/account.js", body: ACCOUNT_JS } },
];

/** The Tours page on a site with embedding off, the default (src/embed.ts): no Embed box. */
export const TOURS_PAGE_NO_EMBED: DashPage = { path: "/tours", html: TOURS_HTML_NO_EMBED, script: { path: "/dash/tours.js", body: TOURS_JS_NO_EMBED } };

/** The dashboard's pages as a site serves them: DASH_PAGES with embedding on, else the same with TOURS_PAGE_NO_EMBED for the Tours page. */
export function dashPagesFor(config: Pick<Config, "embedding">): readonly DashPage[] {
  return config.embedding === true ? DASH_PAGES : DASH_PAGES.map((p) => (p.path === "/tours" ? TOURS_PAGE_NO_EMBED : p));
}

/**
 * The dashboard's pages that a mailed link opens: served as DASH_PAGES are, and kept apart
 * because their scripts read the code after `#` in the address and take it out of the
 * address bar, which no page in DASH_PAGES may do (test/dash.test.ts). Their own checks are
 * in test/dash-account.test.ts.
 */
export const DASH_LINK_PAGES: readonly DashPage[] = [
  { path: "/account/email", html: ACCOUNT_EMAIL_HTML, script: { path: "/dash/account-email.js", body: ACCOUNT_EMAIL_JS } },
];

/**
 * The terms screen, which is also the read-only terms at /terms?read (src/dash/terms.ts):
 * served as DASH_PAGES are (its brand through withHome), with no database call, and kept apart
 * because it has no top bar and no tabs: the brand above one card on its own page, with a
 * script of its own. Its checks
 * are in test/dash-terms.test.ts.
 */
export const TERMS_PAGE: DashPage = { path: "/terms", html: TERMS_HTML, script: { path: "/dash/terms.js", body: TERMS_JS } };

/**
 * The billing pages (src/dash/billing.ts), registered only on a site with billing switched on:
 * the return page and the Subscribe page, each with its own script, and the shared billing
 * script the dashboard loads when the session says billing is on. Kept apart from DASH_PAGES:
 * no tab leads to them.
 */
export const BILLING_PAGES: readonly DashPage[] = [
  { path: SUBSCRIBE_PATH, html: SUBSCRIBE_HTML, script: { path: "/dash/billing-subscribe.js", body: SUBSCRIBE_JS } },
  { path: RETURN_PATH, html: RETURN_HTML, script: { path: "/dash/billing-return.js", body: RETURN_JS } },
];
export const BILLING_SCRIPT_PATH = "/dash/billing.js";

/**
 * The same pages on a site that sells the yearly price too (STRIPE_PRICE_ID_YEARLY, 0.1.76): the
 * Subscribe page and its script with the choice of plan, at the same paths. The return page is
 * the same.
 */
export const BILLING_YEARLY_PAGES: readonly DashPage[] = [
  { path: SUBSCRIBE_PATH, html: SUBSCRIBE_YEARLY_HTML, script: { path: "/dash/billing-subscribe.js", body: SUBSCRIBE_YEARLY_JS } },
  { path: RETURN_PATH, html: RETURN_HTML, script: { path: "/dash/billing-return.js", body: RETURN_JS } },
];

/**
 * The same pages on a site that sells the Personal plan too (STRIPE_PRICE_ID_PERSONAL), with and
 * without the yearly price: the Subscribe page and its script with the approved choice of plans,
 * and the return page with the script that tells a Personal subscriber its own allowance, at the
 * same paths. The return page itself is the same.
 */
export const BILLING_PERSONAL_PAGES: readonly DashPage[] = [
  { path: SUBSCRIBE_PATH, html: SUBSCRIBE_PERSONAL_HTML, script: { path: "/dash/billing-subscribe.js", body: SUBSCRIBE_PERSONAL_JS } },
  { path: RETURN_PATH, html: RETURN_HTML, script: { path: "/dash/billing-return.js", body: RETURN_PERSONAL_JS } },
];
export const BILLING_PERSONAL_NO_YEARLY_PAGES: readonly DashPage[] = [
  { path: SUBSCRIBE_PATH, html: SUBSCRIBE_PERSONAL_NO_YEARLY_HTML, script: { path: "/dash/billing-subscribe.js", body: SUBSCRIBE_PERSONAL_NO_YEARLY_JS } },
  { path: RETURN_PATH, html: RETURN_HTML, script: { path: "/dash/billing-return.js", body: RETURN_PERSONAL_JS } },
];

/**
 * The Subscribe page's policy: the pages' own (ACCOUNT_PAGE_HEADERS) with only what Stripe's
 * embedded checkout needs added, as Stripe's security guide lists it for Checkout: its script
 * and checkout hosts for scripts and frames, its API and checkout hosts for connections, and its
 * pictures. No inline script or style, and nothing else changes; every other page keeps its own
 * policy byte for byte (test/dash-billing.test.ts).
 */
export const SUBSCRIBE_CSP =
  "default-src 'none'; img-src 'self' https://*.stripe.com; style-src 'self'; font-src 'self'; script-src 'self' https://js.stripe.com https://checkout.stripe.com; frame-src https://js.stripe.com https://checkout.stripe.com; connect-src 'self' https://api.stripe.com https://checkout.stripe.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const HTML = "text/html; charset=utf-8";
const CSS = "text/css; charset=utf-8";
const JS = "text/javascript; charset=utf-8";
const SVG = "image/svg+xml";

/** The answer GET / gives: a redirect that no cache keeps, with the pages' own headers. */
function sendTo(path: "/tours" | "/signin"): Response {
  return new Response(null, { status: 302, headers: { ...ACCOUNT_PAGE_HEADERS, location: path } });
}

/**
 * `config.homeUrl` is the HOME_URL setting as checked at the start: the pages' brand links to it.
 * `config.sourceUrl` is the SOURCE_URL setting: the pages' source line links to it.
 */
export function dashRoutes(app: Hono, config: Pick<Config, "homeUrl" | "sourceUrl" | "billing" | "hosts" | "embedding" | "siteHost">): void {
  const serve = (body: string, type: string) => () => new Response(body, { status: 200, headers: { ...ACCOUNT_PAGE_HEADERS, "content-type": type } });
  // A page is made when it is asked for, so a request makes only its own.
  const dressed = (html: string) => withHome(withSource(html, config.sourceUrl), config.homeUrl);
  const page = (html: string) => () => new Response(dressed(html), { status: 200, headers: { ...ACCOUNT_PAGE_HEADERS, "content-type": HTML } });
  app.get("/", (c) => sendTo(sessionCookiePresent(c.req.raw) ? "/tours" : "/signin"));
  // The Tours page alone may frame the tours address, for the Embed box's preview (toursCsp). Its
  // policy is the same with embedding off, where the page has no Embed box.
  const toursHeaders = { ...ACCOUNT_PAGE_HEADERS, "content-security-policy": toursCsp(ACCOUNT_PAGE_HEADERS["content-security-policy"], config.hosts), "content-type": HTML };
  for (const p of [...dashPagesFor(config), ...DASH_LINK_PAGES]) {
    if (p.path === "/tours") app.get(p.path, () => new Response(dressed(p.html), { status: 200, headers: toursHeaders }));
    else app.get(p.path, page(p.html));
    app.get(p.script.path, serve(p.script.body, JS));
  }
  // The tour editor (src/dash/editor.ts): one document for every tour id of the API's shape, made
  // with no database call, under its own policy; any other path under /tours/ is the app's 404.
  const editorHeaders = { ...ACCOUNT_PAGE_HEADERS, "content-security-policy": editorCsp(config), "content-type": HTML };
  app.get("/tours/:id/edit", (c) => (EDITOR_PATH.test(new URL(c.req.url).pathname) ? new Response(dressed(EDITOR_HTML), { status: 200, headers: editorHeaders }) : c.notFound()));
  app.get(EDITOR_SCRIPT_PATH, serve(EDITOR_JS, JS));
  app.get(EDITOR_STYLE_PATH, serve(EDITOR_CSS, CSS));
  app.get("/dash/dash.css", serve(DASH_CSS, CSS));
  app.get("/dash/dash.js", serve(DASH_JS, JS));
  // The terms screen: its brand as every dashboard page's, through withHome.
  app.get(TERMS_PAGE.path, page(TERMS_PAGE.html));
  app.get(TERMS_PAGE.script.path, serve(TERMS_PAGE.script.body, JS));
  // Billing's pages and script: only with billing switched on, else no such path.
  if (billingConfigured(config)) {
    const yearly = yearlyOffered(config);
    const personal = personalOffered(config);
    const pages = personal ? (yearly ? BILLING_PERSONAL_PAGES : BILLING_PERSONAL_NO_YEARLY_PAGES) : yearly ? BILLING_YEARLY_PAGES : BILLING_PAGES;
    for (const p of pages) {
      const headers = p.path === SUBSCRIBE_PATH ? { ...ACCOUNT_PAGE_HEADERS, "content-security-policy": SUBSCRIBE_CSP, "content-type": HTML } : { ...ACCOUNT_PAGE_HEADERS, "content-type": HTML };
      app.get(p.path, () => new Response(dressed(p.html), { status: 200, headers }));
      app.get(p.script.path, serve(p.script.body, JS));
    }
    app.get(BILLING_SCRIPT_PATH, serve(personal ? (yearly ? BILLING_PERSONAL_JS : BILLING_PERSONAL_NO_YEARLY_JS) : yearly ? BILLING_YEARLY_JS : BILLING_JS, JS));
  }
  // The brand's small mark, the same file as the tab icon, and the wordmark's two pictures:
  // the pages' own headers, but a picture's policy, so a picture opened on its own runs
  // nothing (an SVG could hold a script) and is a sandboxed origin of its own.
  const picture = (type: string) => ({ ...ACCOUNT_PAGE_HEADERS, "content-security-policy": PICTURE_CSP, "content-type": type });
  app.get(MARK_PATH, () => new Response(MARK_SMALL_SVG, { status: 200, headers: picture(SVG) }));
  app.get(WORDMARK_DARK_PATH, () => new Response(WORDMARK_DARK_PNG().slice(), { status: 200, headers: picture("image/png") }));
  app.get(WORDMARK_LIGHT_PATH, () => new Response(WORDMARK_LIGHT_PNG().slice(), { status: 200, headers: picture("image/png") }));
}
