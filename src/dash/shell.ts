// The dashboard's shell: the one document every dashboard page is, with the top bar
// (the brand, which is the mark and the name (src/brand.ts), the tabs and the username), the page's own body
// and, after it, the line with the software's version and the link to its source (src/source.ts). The shared stylesheet
// and script are src/dash/style.ts and src/dash/script.ts; src/dash/routes.ts serves them.
//
// How a page joins the dashboard (Images, GIFs, Tours, Storage, Connections, Settings, Account and Admin are built this way):
//
// 1. Its body and its script live in a module of its own under src/dash/, as the Tours
//    page does in src/dash/tours.ts: the body as an HTML string (fixed text only, no data),
//    the script as a string, and the page as
//      dashHtml({ title: "Storage", active: "storage", main: STORAGE_MAIN, script: "/dash/storage.js" })
//    `active` marks that page's tab. `script` is served after the shared /dash/dash.js,
//    both with `defer`, so the page's script runs once the shared one has defined `Dash`.
// 2. The page's script starts with Dash.start(function (who) { ... }, whenSignedOut).
//    Dash.start asks GET /api/v1/session; a visitor who is not signed in is sent to /signin,
//    or handed to whenSignedOut when the page passes one (the email-change link page does).
//    Otherwise it fills the username and shows the Admin tab for an admin, and only then
//    calls the function with { username, admin, workspace, named, email, sessionId,
//    emailChange, accountId, download }: the name the bar shows ("Account" without a username), whether
//    the session says admin, the workspace's name, whether the account has a username, its
//    email address, this session's id, whether the site can change the address
//    (email_change), the account's own id, and whether the session named a usable address of
//    the app's download page (download_url), which Dash.downloadLink(text, cls) then links to
//    (the dashboard's one link to another site made by a script, in the shared script only;
//    the others are fixed markup, the brand's home page and the source line, put in by the routes).
//    Inside it, Dash.api(method, path, body) sends every request (the session cookie, and
//    the X-Csrf-Token header on every change; its answer carries the retry-after header as
//    retryAfter), Dash.formatBytes and Dash.dateOf write sizes and dates as every page does
//    (Dash.dateOf(ms, true) always with the year), Dash.failure(res) is the approved sentence for a failed
//    request, and Dash.question({...}) is the one way to ask a question in the page (see
//    its comment in src/dash/script.ts). Data reaches the page only through textContent and
//    safe attributes.
// 3. Its route goes into DASH_PAGES in src/dash/routes.ts, one line: the path, the HTML
//    and the script's path and text. That serves both with ACCOUNT_PAGE_HEADERS and no
//    database call. Its styles go into src/dash/style.ts, after the shared ones.
// 4. Each of its two routes needs a line in HOST_RULES (src/host-gate.ts, "app"), in ROWS
//    (test/hosts.test.ts), in OPEN (test/isolation.test.ts) and in UNDOCUMENTED_ROUTES
//    (src/docs/openapi.ts), and its words are pinned in a test as test/dash.test.ts does.
//
// The tabs are fixed here, in this order: Images, GIFs, Tours, Storage, Connections, Settings, Account, Admin.
// Where a person lands (after signing in, and on GET /) is still Tours. The Admin tab is in every page,
// hidden; only the shared script shows it, and only when the session says the person is
// an admin. Nothing about anyone is in the document: the username, too, is filled in by
// the shared script through textContent.
//
// The username at the top right is the button of the account menu (a menu button, aria-haspopup
// "menu", shown by the shared script once the session is read), whose menu holds Account, Help
// (only on a site with HELP_URL, opening in a new tab), the Appearance group (System, Light, Dark:
// menuitemradio items in a group, the current choice checked; src/dash/theme.ts keeps it) and Sign
// out (the Account page's request).
//
// The head's first script is /dash/theme.js, the one not deferred: it puts a chosen Light or Dark
// on the root element before the first paint (src/dash/theme.ts). Every other script is deferred.
import { BRAND_PLAIN, FAVICON_LINKS } from "../brand.ts";
import { SOURCE_FOOTER } from "../source.ts";
import { escapeHtml } from "../signin/invite.ts";
import { THEME_SCRIPT_PATH } from "./theme.ts";

/**
 * The account menu's words (the name at the top right is its button): its items in order, and the
 * Sign out item's busy label, as the Account page and the terms screen word signing out. Help is
 * shown only on a site with HELP_URL (src/https-address.ts). The Appearance group's label and its
 * three choices are the owner's approved words, word for word (2026-12-18).
 */
export const MENU_WORDS = {
  account: "Account",
  help: "Help",
  appearance: "Appearance",
  system: "System",
  light: "Light",
  dark: "Dark",
  signOut: "Sign out",
  signingOut: "Signing out…",
} as const;

/**
 * The Appearance group's three items, System first and checked as the page is served (the default);
 * the shared script marks the browser's own choice once the menu is shown.
 */
const APPEARANCE_ITEMS = (["system", "light", "dark"] as const)
  .map((v) => `        <li role="none"><button type="button" role="menuitemradio" aria-checked="${v === "system"}" tabindex="-1" id="dash-theme-${v}" data-theme-choice="${v}">${MENU_WORDS[v]}</button></li>`)
  .join("\n");

/** The tabs of this version, in order: what each is called and where it leads. */
export const DASH_TABS = [
  { key: "images", label: "Images", href: "/images" },
  { key: "gifs", label: "GIFs", href: "/gifs" },
  { key: "tours", label: "Tours", href: "/tours" },
  { key: "storage", label: "Storage", href: "/storage" },
  { key: "connections", label: "Connections", href: "/connections" },
  { key: "settings", label: "Settings", href: "/settings" },
  { key: "account", label: "Account", href: "/account" },
  { key: "admin", label: "Admin", href: "/admin" },
] as const;

export type DashTab = (typeof DASH_TABS)[number]["key"];

/** The path of a page's own script: under /dash/, lower-case letters and hyphens, and maybe the 16 hex of its content's hash (the image editor's static files). */
const SCRIPT_PATH = /^\/dash\/[a-z][a-z-]*(?:\.[0-9a-f]{16})?\.js$/;
/** The path of a page's own stylesheet, when it has one besides the shared one: as a script's. */
const STYLE_PATH = /^\/dash\/[a-z][a-z-]*(?:\.[0-9a-f]{16})?\.css$/;

/**
 * The whole document of one dashboard page. `title` is the document's title (escaped);
 * `main` is the page's own body, fixed HTML from its module; `script` is the path of the
 * page's own script, loaded after the shared one.
 */
export function dashHtml(opts: { title: string; active: DashTab; main: string; script: string; style?: string; mainClass?: string }): string {
  if (!SCRIPT_PATH.test(opts.script) || opts.script === "/dash/dash.js") throw new Error("a dashboard page's script is its own file under /dash/");
  if (opts.style !== undefined && (!STYLE_PATH.test(opts.style) || opts.style === "/dash/dash.css")) throw new Error("a dashboard page's own stylesheet is its own file under /dash/");
  if (opts.mainClass !== undefined && !/^[a-z][a-z-]*$/.test(opts.mainClass)) throw new Error("a class of letters and hyphens");
  // A page with a stylesheet of its own (the tour editor, src/dash/editor.ts) links it after the shared one.
  const style = opts.style !== undefined ? `
<link rel="stylesheet" href="${opts.style}">` : "";
  const mainClass = opts.mainClass !== undefined ? `page ${opts.mainClass}` : "page";
  if (!DASH_TABS.some((t) => t.key === opts.active)) throw new Error("no such tab");
  const tabs = DASH_TABS.map((t) => {
    const current = t.key === opts.active ? ' aria-current="page"' : "";
    // The Admin tab is shown by the shared script, for an admin only.
    const admin = t.key === "admin" ? ' id="tab-admin" hidden' : "";
    return `<a href="${t.href}"${admin}${current}>${t.label}</a>`;
  }).join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="referrer" content="no-referrer">
<script src="${THEME_SCRIPT_PATH}"></script>
<title>${escapeHtml(opts.title)}</title>
${FAVICON_LINKS}
<link rel="stylesheet" href="/dash/dash.css">${style}
<script src="/dash/dash.js" defer></script>
<script src="${opts.script}" defer></script>
</head>
<body data-page="${opts.active}">
<header class="top" id="dash-top">
  ${BRAND_PLAIN}
  <nav class="nav">${tabs}</nav>
  <div class="who" id="dash-who">
    <button type="button" class="who-button" id="dash-user-button" aria-haspopup="menu" aria-expanded="false" aria-controls="dash-menu" hidden><span class="who-name" id="dash-user"></span><span class="who-chevron" aria-hidden="true"></span></button>
    <ul class="who-menu" id="dash-menu" role="menu" aria-labelledby="dash-user-button" hidden>
      <li role="none"><a role="menuitem" tabindex="-1" id="dash-menu-account" href="/account">${MENU_WORDS.account}</a></li>
      <li role="none" id="dash-menu-help-item" hidden><a role="menuitem" tabindex="-1" id="dash-menu-help" target="_blank" rel="noopener noreferrer">${MENU_WORDS.help}</a></li>
      <li role="none" class="who-group" id="dash-menu-appearance-item"><span class="who-label" id="dash-menu-appearance" aria-hidden="true">${MENU_WORDS.appearance}</span><ul role="group" aria-labelledby="dash-menu-appearance">
${APPEARANCE_ITEMS}
      </ul></li>
      <li role="none"><button type="button" role="menuitem" tabindex="-1" id="dash-menu-signout">${MENU_WORDS.signOut}</button></li>
    </ul>
  </div>
</header>
<main class="${mainClass}">
  <noscript><p class="message">This page needs JavaScript.</p></noscript>
  <p class="load" id="dash-load" role="status" aria-live="polite"></p>
${opts.main}
</main>
${SOURCE_FOOTER}
</body>
</html>
`;
}
