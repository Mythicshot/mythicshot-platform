// The dashboard's one stylesheet, served as /dash/dash.css: the Mythicshot brand's tokens and
// fonts (src/brand-css.ts), then the shared parts (the bar across the top, buttons, fields,
// dialogs, tags, tables, notices), then each page's own part under its heading. Both colour
// schemes follow the system, unless the person chose Light or Dark in the account menu (the root
// element's data-theme, src/dash/theme.ts; DASH_BASE_CSS). Every colour is a token: no colour is
// written in this file (test/brand-tokens.test.ts). The only url()s are the brand's two fonts and,
// under a chosen scheme, the wordmark's two pictures (CHOSEN_WORDMARK_CSS), all on this address.
import { CHOSEN_WORDMARK_CSS, DASH_BASE_CSS, WORDMARK_CSS } from "../brand-css.ts";

/**
 * A caution box's warning sign, drawn in CSS (the pages load no picture for it): an orange
 * triangle in the caution border colour with an exclamation mark, before the box's text.
 * The mark is hidden from screen readers; the box's words say what it is.
 */
export const CAUTION_ICON_CSS = `content: "!"; content: "!" / ""; position: absolute; left: 12px; top: 11px; width: 18px; height: 16px; padding-top: 3px; clip-path: polygon(50% 0, 100% 100%, 0 100%); background: var(--caution-border); color: var(--surface); font: 800 10px/13px var(--font-sans); text-align: center;`;

/**
 * The same sign in the danger colours, for a red line that says a removal is permanent (the
 * Images and GIFs pages' delete questions): before the line's text, at its first line.
 */
export const DANGER_ICON_CSS = `content: "!"; content: "!" / ""; position: absolute; left: 0; top: 2px; width: 18px; height: 16px; padding-top: 3px; clip-path: polygon(50% 0, 100% 100%, 0 100%); background: var(--danger-fill); color: var(--on-primary); font: 800 10px/13px var(--font-sans); text-align: center;`;

/**
 * The Settings page's preview (src/dash/settings.ts): a sketch of a tour page as a viewer sees it,
 * so in a dark or a light tour's own colours, not the dashboard's, as the player's stage keeps its
 * own (test/brand-tokens.test.ts allows its colours here and nowhere else). The accent is the one
 * the script sets through the CSSOM (--pv-accent).
 */
export const SETTINGS_SKETCH_CSS = `/* The preview's sketch of a tour page: a dark or a light tour's own colours, not the dashboard's, and the accent the script sets through the CSSOM (--pv-accent). */
.pv { --pv-accent: #7b5cff; border: 1px solid var(--border); border-radius: var(--radius-md); padding: 12px; }
.pv.dark { background: #17131f; color: #ece8f6; }
.pv.light { background: #ffffff; color: #1c1826; }
.pv-head { display: flex; gap: 10px; align-items: center; margin-bottom: 10px; min-height: 22px; }
.pv-logo { display: inline-flex; padding-right: 10px; border-right: 1px solid rgba(128, 128, 128, .4); }
.pv-logo[hidden] { display: none; }
.pv-logo img { display: block; height: 18px; width: auto; max-width: 120px; object-fit: contain; }
.pv-title { font-size: 12px; font-weight: 700; opacity: .75; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pv-shot { position: relative; aspect-ratio: 16 / 10; border-radius: var(--radius-sm); overflow: hidden; background: #eef0f5; border: 1px solid rgba(128, 128, 128, .3); }
.pv-bar { position: absolute; inset: 0 0 auto 0; height: 12%; background: #d9dde8; }
.pv-side { position: absolute; left: 0; top: 12%; bottom: 0; width: 20%; background: #e3e6ef; }
.pv-block { position: absolute; border-radius: var(--radius-sm); background: #fff; border: 1px solid #d9dde8; }
.pv-block.a { left: 25%; top: 20%; width: 32%; height: 30%; }
.pv-block.b { left: 61%; top: 20%; width: 32%; height: 30%; }
.pv-block.c { left: 25%; top: 56%; width: 68%; height: 34%; }
.pv-hot { position: absolute; left: 38%; top: 30%; width: 18px; height: 18px; border-radius: 50%; background: var(--pv-accent); box-shadow: 0 0 0 6px color-mix(in srgb, var(--pv-accent) 30%, transparent); }
.pv-foot { display: flex; gap: 10px; align-items: center; justify-content: space-between; margin-top: 10px; }
.pv-dots { display: inline-flex; gap: 5px; }
.pv-dots i { width: 8px; height: 8px; border-radius: 50%; background: rgba(128, 128, 128, .45); }
.pv-dots i:first-child { background: var(--pv-accent); }
.pv-next { font-size: 11px; font-weight: 700; padding: 4px 10px; border-radius: var(--radius-pill); background: var(--pv-accent); color: #fff; }
.pv-made { margin: 10px 0 0; text-align: center; font-size: 11px; opacity: .7; }
.pv-made span { text-decoration: underline; }
.pv-made[hidden] { display: none; }
.pv-stamp { position: absolute; display: inline-flex; align-items: center; padding: 4px 9px; border-radius: var(--radius-pill); background: rgba(22, 18, 28, 0.72); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.14); }
.pv-stamp.rect { padding: 4px 7px; border-radius: var(--radius-sm); }
.pv-stamp[hidden] { display: none; }
.pv-stamp.br { right: 6px; bottom: 6px; }
.pv-stamp.bl { left: 6px; bottom: 6px; }
.pv-stamp.tr { right: 6px; top: 6px; }
.pv-stamp.tl { left: 6px; top: 6px; }
.pv-stamp > img { display: block; height: 12px; width: auto; max-width: 90px; object-fit: contain; }
.pv-stamp > img[hidden] { display: none; }
.pv-ms { display: inline-flex; gap: 5px; align-items: center; }
.pv-ms[hidden] { display: none; }
.pv-ms img:first-child { width: 14px; height: 14px; }
.pv-ms img { display: block; }
`;

export const DASH_CSS = `${DASH_BASE_CSS}*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0;
  min-height: 100vh;
  background: var(--ground);
  color: var(--text);
  font: 15px/22px var(--font-sans);
  overflow-wrap: anywhere;
}
::selection { background: var(--selection); color: var(--text); }
a { color: var(--accent-text); text-underline-offset: 2px; }
a:hover { text-decoration-thickness: 2px; }
:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
a:focus-visible { border-radius: var(--radius-sm); }
h1:focus, h2:focus { outline: none; }

/* The page: the bar, the page's own part, then the source line at the bottom (src/source.ts). */
body { display: flex; flex-direction: column; }
.page, .terms-page { width: 100%; flex: 1 0 auto; }
.source { margin: 0; padding: 8px 18px 24px; text-align: center; color: var(--text-muted); font-size: 13px; line-height: 18px; }
.source p { margin: 0; }
.source a { color: inherit; white-space: nowrap; }

/* The bar across the top. */
.top { display: flex; align-items: center; gap: 6px 18px; flex-wrap: wrap; padding: 12px 18px; border-bottom: 1px solid var(--border); background: var(--surface); }
.brand { display: flex; align-items: center; gap: 8px; margin: 0 8px 0 0; font-weight: 700; }
.brand a { display: inline-flex; align-items: center; gap: 8px; color: inherit; text-decoration: none; }
.brand a:hover { text-decoration: underline; text-decoration-thickness: 2px; text-underline-offset: 4px; }
.brand img { display: block; flex: none; }
${WORDMARK_CSS}${CHOSEN_WORDMARK_CSS}.nav { display: flex; gap: 4px; flex-wrap: wrap; flex: 1 1 auto; }
.nav a { display: inline-flex; align-items: center; min-height: var(--control-dense); padding: 6px 12px; border-radius: var(--radius-md); color: var(--text-muted); font-size: 14px; font-weight: 600; text-decoration: none; }
.nav a:hover { color: var(--text); text-decoration: underline; text-decoration-thickness: 2px; text-underline-offset: 4px; }
.nav a[aria-current="page"] { background: var(--selection); color: var(--text); font-weight: 700; }
.who { position: relative; margin: 0; min-width: 0; color: var(--text-muted); font-size: 14px; }
/* The account menu: the name at the top right is its button; the menu opens under it, right-aligned. */
.who-button { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; min-height: var(--control-dense); padding: 6px 10px; border: 1px solid transparent; border-radius: var(--radius-md); background: transparent; color: var(--text-muted); font: inherit; font-size: 14px; font-weight: 600; cursor: pointer; }
.who-button:hover, .who-button[aria-expanded="true"] { color: var(--text); background: var(--ground); border-color: var(--border); }
.who-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.who-chevron { flex: none; width: 0; height: 0; border-left: 4px solid transparent; border-right: 4px solid transparent; border-top: 5px solid currentColor; }
.who-menu { position: absolute; right: 0; top: calc(100% + 4px); z-index: 30; min-width: 160px; margin: 0; padding: 4px; list-style: none; background: var(--surface-raised); border: 1px solid var(--border); border-radius: var(--radius-md); box-shadow: var(--shadow-raised); }
.who-menu a, .who-menu button { display: block; box-sizing: border-box; width: 100%; min-height: var(--control-dense); padding: 8px 12px; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--text); font: inherit; font-size: 14px; text-align: left; text-decoration: none; cursor: pointer; }
.who-menu a:hover, .who-menu button:hover, .who-menu a:focus-visible, .who-menu button:focus-visible { background: var(--selection); }
.who-menu button[aria-busy="true"] { cursor: progress; }
/* The account menu's Appearance group (src/dash/theme.ts): its label between two lines, then System, Light and Dark, the current one in bold with a dot before it. */
.who-group { margin: 4px 0; padding: 4px 0; border-top: 1px solid var(--border); border-bottom: 1px solid var(--border); }
.who-label { display: block; padding: 4px 12px 2px; color: var(--text-muted); font-size: 12px; font-weight: 600; }
.who-group ul { margin: 0; padding: 0; list-style: none; }
.who-menu [role="menuitemradio"] { position: relative; padding-left: 28px; }
.who-menu [role="menuitemradio"][aria-checked="true"] { font-weight: 700; }
.who-menu [role="menuitemradio"][aria-checked="true"]::before { content: ""; position: absolute; left: 12px; top: 50%; width: 6px; height: 6px; margin-top: -3px; border-radius: 50%; background: currentColor; }

/* The page. */
.page { max-width: 1040px; margin: 0 auto; padding: 24px 18px 32px; }
h1 { font-size: 20px; line-height: 28px; font-weight: 700; margin: 0 0 4px; }
.sub { margin: 0 0 16px; color: var(--text-muted); font-size: 14px; }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); padding: 18px; margin: 0 0 16px; min-width: 0; }
.load { margin: 0; color: var(--danger-text); font-size: 14px; }
.load:empty { display: none; }
.message { margin: 0 0 8px; color: var(--danger-text); font-size: 14px; line-height: 20px; }
.hint { margin: 6px 0 0; color: var(--text-muted); font-size: 13px; line-height: 18px; }
.tag { display: inline-block; border: 1px solid var(--border); border-radius: var(--radius-pill); font-size: 12px; font-weight: 600; line-height: 16px; padding: 1px 8px; background: var(--ground); color: var(--text-muted); white-space: nowrap; }
.tag.ok { border-color: var(--success-border); background: var(--success-tint); color: var(--success-text); }
.tag.warn { border-color: var(--caution-border); background: var(--caution-tint); color: var(--caution-text); }
.empty { text-align: center; padding: 32px 12px; color: var(--text-muted); }
.empty p { margin: 0; }
.empty .empty-title { color: var(--text); font-size: 16px; font-weight: 700; margin-bottom: 6px; }

/* Buttons, and links that look like them: purple for the main action, an edge for the others. */
.btn {
  display: inline-block;
  min-height: var(--control-dense);
  text-align: center;
  background: var(--primary);
  color: var(--on-primary);
  border: 1px solid var(--primary);
  border-radius: var(--radius-md);
  padding: 8px 14px;
  font: inherit;
  font-weight: 600;
  font-size: 13px;
  line-height: 18px;
  white-space: nowrap;
  text-decoration: none;
  cursor: pointer;
  transition: background-color 0.15s ease, border-color 0.15s ease;
}
.btn:hover:not(:disabled) { background: var(--primary-hover); border-color: var(--primary-hover); }
.btn.quiet { background: var(--surface); color: var(--text); border-color: var(--border-strong); }
.btn.quiet:hover:not(:disabled) { background: var(--ground); border-color: var(--text-muted); }
.btn.danger { background: var(--danger-fill); color: var(--on-primary); border-color: var(--danger-fill); }
.btn.danger:hover:not(:disabled) { background: var(--danger-fill); border-color: var(--danger-fill); text-decoration: underline; text-decoration-thickness: 2px; text-underline-offset: 3px; }
.btn.sm { min-height: var(--control-dense); padding: 8px 12px; }
.btn.sm.danger { background: var(--surface); color: var(--danger-text); border-color: var(--border-strong); }
.btn.sm.danger:hover:not(:disabled) { background: var(--danger-tint); border-color: var(--danger-border); text-decoration: none; }
.btn:disabled, .btn[aria-disabled="true"] { opacity: 0.45; cursor: not-allowed; }
.btn[aria-busy="true"] { cursor: progress; }

/* A question asked in the page. */
.backdrop { position: fixed; inset: 0; z-index: 20; display: flex; align-items: center; justify-content: center; padding: 16px; background: var(--scrim); }
.dialog { width: 100%; max-width: 440px; background: var(--surface-raised); border: 1px solid var(--border); border-radius: var(--radius-lg); box-shadow: var(--shadow-raised); padding: 24px; }
.dialog h2 { font-size: 20px; line-height: 28px; font-weight: 700; margin: 0 0 8px; }
.dialog .sub { margin: 0 0 8px; }
.two { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 8px; }
.two .btn { flex: 1 1 130px; min-height: var(--control-roomy); font-size: 14px; }

/* A caution: an orange box with an edge and a warning sign. Gold is never a box. */
.warn-box, .over-box { position: relative; padding: 10px 12px 10px 40px; border: 1px solid var(--caution-border); border-radius: var(--radius-md); background: var(--caution-tint); color: var(--caution-text); font-size: 14px; line-height: 20px; }
.warn-box::before, .over-box::before { ${CAUTION_ICON_CSS} }
/* A removal that is permanent: a red line of its own with the warning sign in red. */
.danger-line { position: relative; margin: 0 0 8px; padding: 0 0 0 28px; color: var(--danger-text); font-size: 14px; line-height: 20px; font-weight: 600; }
.danger-line::before { ${DANGER_ICON_CSS} }

@media (prefers-reduced-motion: reduce) {
  .btn { transition: none; }
}
@media (max-width: 720px) {
  .top { padding: 12px 16px; }
  .who { order: 1; margin-left: auto; }
  .who-name { max-width: 7em; }
  .nav { order: 2; flex-basis: 100%; }
  .page { padding: 18px 16px 26px; }
}

/* The Tours page. */
.tours { width: 100%; border-collapse: collapse; font-size: 15px; }
.tours th { text-align: left; font-size: 13px; line-height: 18px; color: var(--text-muted); font-weight: 600; padding: 0 10px 8px 0; white-space: nowrap; }
.tours td { padding: 10px 10px 10px 0; border-top: 1px solid var(--border); vertical-align: middle; }
.tours .n { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.tours .t { font-weight: 600; }
.tours .d { color: var(--text-muted); font-size: 13px; }
.tours .status .tag + .tag { margin-left: 4px; }
/* A row's name is its link (the Tours, Images and GIFs pages): it looks as the name does, underlined on hover, with every link's focus ring. A long name wraps as before. */
.t-link { color: inherit; text-decoration: none; }
.t-link:hover { text-decoration: underline; text-decoration-thickness: 2px; }
.acts { display: flex; gap: 8px; flex-wrap: wrap; justify-content: flex-end; align-items: center; }
.narrow-only { display: none; }
.vh { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
.more { position: relative; display: inline-block; }
.menu { position: absolute; right: 0; top: calc(100% + 4px); z-index: 10; min-width: 180px; padding: 4px; background: var(--surface-raised); border: 1px solid var(--border); border-radius: var(--radius-lg); box-shadow: var(--shadow-raised); }
.menu button { display: block; width: 100%; min-height: 40px; padding: 8px 12px; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--text); font: inherit; font-size: 14px; text-align: left; white-space: nowrap; cursor: pointer; }
.menu button:hover { background: var(--selection); }
.menu button:focus-visible { background: var(--selection); outline: 2px solid var(--focus); outline-offset: -2px; }
.menu button.danger { color: var(--danger-text); }
.copy { flex: 1 1 100%; min-width: 0; min-height: var(--control-dense); padding: 6px 12px; border: 1px solid var(--border-strong); border-radius: var(--radius-md); background: var(--surface); color: var(--text); font: 13px/20px var(--font-mono); }
/* Its Sharing box (the restricted tours set's mockups 2 and 3). */
#share-box { max-width: 480px; max-height: 100%; overflow-y: auto; }
.opts { margin: 0 0 4px; padding: 0; border: 0; min-width: 0; }
.dialog label.opt { display: flex; gap: 12px; align-items: flex-start; margin: 0 0 8px; padding: 12px; border: 1px solid var(--border-strong); border-radius: var(--radius-md); font-weight: 400; font-size: inherit; cursor: pointer; }
.opt:has(input:checked) { border-color: var(--primary); box-shadow: inset 0 0 0 1px var(--primary); background: var(--selection); }
.opt:has(input:disabled) { opacity: 0.55; cursor: not-allowed; }
.opt input { flex: 0 0 auto; width: 16px; height: 16px; margin: 3px 0 0; accent-color: var(--primary); }
.opt-text { min-width: 0; }
.opt-name { display: block; font-weight: 600; }
.opt-d { display: block; color: var(--text-muted); font-size: 14px; }
.chips { display: flex; gap: 8px; flex-wrap: wrap; margin: 0 0 12px; padding: 0; list-style: none; }
.chips:empty { display: none; }
.chip { display: inline-flex; align-items: center; gap: 2px; max-width: 100%; min-width: 0; padding: 2px 3px 2px 10px; border: 1px solid var(--border); border-radius: var(--radius-pill); background: var(--ground); color: var(--text); font-size: 13px; }
.chip .name { min-width: 0; }
.chip button { flex: 0 0 auto; min-width: 28px; min-height: 28px; padding: 0; border: 0; border-radius: var(--radius-pill); background: transparent; color: inherit; font: inherit; cursor: pointer; }
.chip button:hover:not(:disabled) { background: var(--selection); }
.chip button:disabled { opacity: 0.45; cursor: not-allowed; }
#share-add-message { margin: 8px 0 0; }
.progress { display: block; width: 100%; height: 10px; margin: 8px 0 6px; border: 0; border-radius: var(--radius-pill); background: var(--border); color: var(--primary); appearance: none; overflow: hidden; }
.progress::-webkit-progress-bar { background: var(--border); border-radius: var(--radius-pill); }
.progress::-webkit-progress-value { background: var(--primary); border-radius: var(--radius-pill); }
.progress::-moz-progress-bar { background: var(--primary); border-radius: var(--radius-pill); }
/* Its Chapters box (the chapters mockup): one row per chapter, its buttons after its words, under them on a phone. */
#chapters-box { max-width: 520px; max-height: 100%; overflow-y: auto; }
.chapters { margin: 4px 0 8px; padding: 0; list-style: none; }
.ch { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; padding: 10px 0; border-top: 1px solid var(--border); }
.ch:last-child { border-bottom: 1px solid var(--border); }
.ch-text { flex: 1 1 200px; min-width: 0; }
.ch-name { font-weight: 600; }
.ch.gone .ch-name { color: var(--text-muted); font-weight: 400; }
.ch-d { color: var(--text-muted); font-size: 13px; line-height: 18px; }
.ch-moved { margin-left: 6px; }
.ch-acts { display: flex; gap: 6px; flex: 0 0 auto; }
.ch-move { min-width: var(--control-dense); padding: 8px 10px; }
#chapters-warn { margin: 0 0 8px; }
/* On a phone "Who can view" joins the details line, on the Tours page and the Images and GIFs pages alike. */
@media (max-width: 720px) {
  .tours td.view, .media td.view { display: none; }
}
@media (max-width: 720px) {
  .tours, .tours tbody, .tours tr, .tours td { display: block; }
  .tours thead, .tours td.size, .tours td.when { display: none; }
  .tours tr { padding: 12px 0; border-top: 1px solid var(--border); }
  .tours tr:first-child { border-top: 0; padding-top: 0; }
  .tours tr:last-child { padding-bottom: 0; }
  .tours td { padding: 0; border-top: 0; }
  .tours td.status { margin: 8px 0; }
  .acts { justify-content: flex-start; }
  .menu { left: 0; right: auto; }
  .wide-only { display: none; }
  .narrow-only { display: inline; }
}

/* The Images and GIFs pages. */
.media { width: 100%; border-collapse: collapse; font-size: 15px; }
.media th { text-align: left; font-size: 13px; line-height: 18px; color: var(--text-muted); font-weight: 600; padding: 0 10px 8px 0; white-space: nowrap; }
.media td { padding: 10px 10px 10px 0; border-top: 1px solid var(--border); vertical-align: middle; }
.media .n { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.media .t { font-weight: 600; }
.media .d { color: var(--text-muted); font-size: 13px; }
.media .thumb-cell { width: 66px; }
.thumb { position: relative; display: block; width: 56px; height: 36px; overflow: hidden; border-radius: var(--radius-sm); border: 1px solid var(--border); background: linear-gradient(135deg, var(--selection) 0 55%, var(--border) 55% 100%); }
/* The preview as a link to the item: only as large as the preview. */
.thumb-link { display: block; width: max-content; }
.thumb img { display: block; width: 100%; height: 100%; object-fit: cover; }
.thumb.play::after { content: ""; position: absolute; left: 50%; top: 50%; transform: translate(-35%, -50%); border-left: 10px solid var(--text-muted); border-top: 6px solid transparent; border-bottom: 6px solid transparent; filter: drop-shadow(0 0 1px var(--surface)); }
/* Selecting items: a checkbox at the start of each row, the one above the table, and the bar while something is selected. */
.media .pick-cell { width: 34px; }
/* The head's checkbox column is an empty cell beside the headers: their padding, and no line of its own. */
.media thead td { padding: 0 10px 8px 0; border-top: 0; }
.pick { display: block; flex: 0 0 auto; width: 18px; height: 18px; margin: 0; accent-color: var(--primary); cursor: pointer; }
.pick:disabled { cursor: not-allowed; }
.pick-all { display: inline-flex; align-items: center; gap: 16px; min-height: var(--control-dense); margin: 0 0 4px; font-size: 14px; font-weight: 600; cursor: pointer; }
.pick-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin: 0 0 12px; padding: 10px 14px; border: 1px solid var(--border-strong); border-radius: var(--radius-lg); background: var(--surface); }
.pick-count { flex: 1 1 auto; min-width: 6em; font-weight: 600; }
/* While nothing is selected the bar keeps its place, so the rows never move, but is not seen (the page also makes it inert); the count keeps its room, so the buttons wrap alike with and without it. */
.pick-bar.idle { visibility: hidden; }
/* The question's progress line is in it from the start, empty, so its first words are announced. */
#bulk-progress:empty { margin: 0; }
.message.plain { color: var(--text); }
@media (max-width: 720px) {
  .media, .media tbody { display: block; }
  .media thead, .media td.size, .media td.when { display: none; }
  .media tr { display: grid; grid-template-columns: 18px 56px minmax(0, 1fr); gap: 0 12px; align-items: start; padding: 12px 0; border-top: 1px solid var(--border); }
  .media td.pick-cell { width: auto; padding-top: 9px; }
  .media tr:first-child { border-top: 0; padding-top: 0; }
  .media tr:last-child { padding-bottom: 0; }
  .media td { display: block; padding: 0; border-top: 0; }
  .media td.thumb-cell { width: auto; }
  .media td.acts-cell { grid-column: 1 / -1; margin-top: 8px; }
}

/* The Storage page. */
.total { margin: 0; }
.meter { height: 10px; margin: 0 0 8px; border-radius: var(--radius-pill); background: var(--border); overflow: hidden; }
.meter-fill { width: 0; height: 100%; border-radius: inherit; background: var(--primary); }
.meter.over .meter-fill { background: var(--caution-border); }
.over-box { margin: 12px 0 0; }
.card-title { font-size: 16px; line-height: 22px; font-weight: 700; margin: 0 0 8px; }
.room { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; padding: 10px 0; border-top: 1px solid var(--border); font-size: 15px; }
.room:first-of-type { border-top: 0; }
.room .r { color: var(--text-muted); font-variant-numeric: tabular-nums; }
.largest { width: 100%; border-collapse: collapse; font-size: 15px; }
.largest th { text-align: left; font-size: 13px; line-height: 18px; color: var(--text-muted); font-weight: 600; padding: 0 10px 8px 0; white-space: nowrap; }
.largest td { padding: 10px 10px 10px 0; border-top: 1px solid var(--border); vertical-align: middle; }
.largest .t { font-weight: 600; }
.largest .t .tag { margin-left: 6px; font-weight: 600; }
.largest .n { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.largest .mini-cell { width: 30%; }
.largest .del { text-align: right; padding-right: 0; }
.mini { height: 6px; border-radius: var(--radius-pill); background: var(--border); overflow: hidden; }
.mini-fill { width: 0; height: 100%; border-radius: inherit; background: var(--primary); }
@media (max-width: 720px) {
  .largest .mini-cell { display: none; }
}

/* The Admin page. */
.accounts { width: 100%; border-collapse: collapse; font-size: 15px; }
.accounts th { text-align: left; font-size: 13px; line-height: 18px; color: var(--text-muted); font-weight: 600; padding: 0 10px 8px 0; white-space: nowrap; }
.accounts td { padding: 10px 10px 10px 0; border-top: 1px solid var(--border); vertical-align: middle; }
.accounts .n { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.accounts .bar { width: 16%; }
.accounts .t { font-weight: 600; }
.accounts .t .tag { margin-left: 6px; font-weight: 600; }
.accounts .d { color: var(--text-muted); font-size: 13px; }
.accounts td.used .tag { margin-left: 6px; }
.accounts td.joined { white-space: nowrap; font-variant-numeric: tabular-nums; }
.accounts .terms .d { white-space: nowrap; }
/* Room for an account's name and address, and for the terms' version, before any of them wraps: a
   long address still wraps inside its column, and a date stays on one line. */
.accounts td.who-cell { min-width: 13em; }
.accounts td.terms { min-width: 9em; }
.accounts .terms .name { white-space: nowrap; }
.accounts.no-terms th.terms, .accounts.no-terms td.terms { display: none; }
.accounts .mini { min-width: 80px; }
.accounts .mini i { display: block; width: 0; height: 100%; border-radius: inherit; background: var(--primary); }
.accounts .mini.over i { background: var(--caution-border); }
.show-more { margin: 0 0 16px; }
.dialog label { display: block; font-weight: 600; font-size: 13px; line-height: 18px; margin: 12px 0 4px; }
.field { width: 100%; min-height: var(--control-roomy); padding: 10px 12px; border: 1px solid var(--border-strong); border-radius: var(--radius-md); background: var(--surface); color: var(--text); font: inherit; }
.field::placeholder { color: var(--text-muted); opacity: 1; }
.field[aria-invalid="true"] { border-color: var(--danger-border); box-shadow: inset 0 0 0 1px var(--danger-border); }
.warn-box { margin: 12px 0 0; }
.dialog .message { margin: 8px 0 0; }
/* The Admin page's scheduled jobs card and its Change dialog (src/dash/admin-jobs.ts). */
.card-title .tag { margin-left: 6px; vertical-align: 2px; }
#jobs .zone { color: var(--text-muted); }
#jobs-notes .warn-box { margin: 0 0 12px; }
.card .connect-full { margin: 0 0 12px; }
.jobs { width: 100%; border-collapse: collapse; font-size: 14px; }
.jobs th { text-align: left; font-size: 12px; font-weight: 600; color: var(--text-muted); padding: 8px 10px 6px; border-bottom: 1px solid var(--border); white-space: nowrap; }
.jobs td { padding: 12px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
.jobs tr:last-child td { border-bottom: 0; }
.jobs td:last-child { text-align: right; white-space: nowrap; }
.job-name { font-weight: 700; display: block; }
.job-what, .sm-muted { display: block; color: var(--text-muted); font-size: 13px; }
.jobs .tag + .sm-muted { margin-top: 4px; }
.hist { margin: 0; padding: 0; list-style: none; font-size: 13px; }
.hist li { display: flex; gap: 10px; justify-content: space-between; padding: 6px 0; border-top: 1px solid var(--border); }
.hist li:first-child { border-top: 0; }
.jobs .hist-row td { background: var(--ground); text-align: left; white-space: normal; }
.row2 { display: flex; gap: 12px; flex-wrap: wrap; }
.row2 > div { flex: 1 1 160px; min-width: 0; }
.two.left { justify-content: flex-start; margin-top: 10px; }
.two.left .btn { flex: 0 0 auto; min-height: var(--control-dense); }
hr.sep { border: 0; border-top: 1px solid var(--border); margin: 16px 0; }
.dialog label.sw { position: relative; display: flex; align-items: center; gap: 10px; margin: 12px 0 4px; font-size: 15px; font-weight: 600; cursor: pointer; }
.sw input { position: absolute; left: 0; top: 0; width: 36px; height: 20px; margin: 0; opacity: 0; cursor: pointer; }
.sw i { position: relative; display: inline-block; width: 36px; height: 20px; border-radius: var(--radius-pill); background: var(--border-strong); flex: none; }
.sw i::after { content: ""; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: var(--surface); }
.sw input:checked + i { background: var(--primary); }
.sw input:checked + i::after { left: 18px; }
.sw input:focus-visible + i { outline: 2px solid var(--focus); outline-offset: 2px; }
.dialog .field-label { margin: 0; }
#job-box { max-height: 100%; overflow-y: auto; }
@media (max-width: 720px) {
  .jobs th:nth-child(4), .jobs td:nth-child(4) { display: none; }
  .jobs td:last-child { white-space: normal; }
  .jobs td { padding: 10px 6px; }
}
@media (max-width: 720px) {
  .accounts, .accounts tbody, .accounts tr, .accounts td { display: block; }
  .accounts thead { display: none; }
  .accounts tr { padding: 12px 0; border-top: 1px solid var(--border); }
  .accounts tr:first-child { border-top: 0; padding-top: 0; }
  .accounts tr:last-child { padding-bottom: 0; }
  .accounts td { padding: 2px 0; border-top: 0; }
  .accounts .n { text-align: left; }
  .accounts .bar { width: auto; padding: 6px 0; }
  .accounts td[data-label]::before { content: attr(data-label); display: inline-block; min-width: 6.5em; color: var(--text-muted); font-size: 13px; }
  .accounts .acts-cell { padding-top: 8px; }
  .accounts td.who-cell, .accounts td.terms { min-width: 0; }
}
.invite-text { margin: 0 0 12px; }
.invite-message { margin: 8px 0 0; }
.invites { width: 100%; border-collapse: collapse; font-size: 15px; }
.invites th { text-align: left; font-size: 13px; line-height: 18px; color: var(--text-muted); font-weight: 600; padding: 0 10px 8px 0; white-space: nowrap; }
.invites td { padding: 10px 10px 10px 0; border-top: 1px solid var(--border); vertical-align: middle; }
.invites td.when { white-space: nowrap; font-variant-numeric: tabular-nums; }
.invites .t { font-weight: 400; }
.invites .d { color: var(--text-muted); font-size: 13px; }
.invites .d .tag { margin-left: 2px; }
#cancel-box, #disable-box, #delete-box { max-height: 100%; overflow-y: auto; }
#delete-progress .meter { margin: 8px 0 6px; }
@media (max-width: 720px) {
  .invites, .invites tbody, .invites tr, .invites td { display: block; }
  .invites thead, .invites td.when { display: none; }
  .invites tr { padding: 12px 0; border-top: 1px solid var(--border); }
  .invites tr:first-child { border-top: 0; padding-top: 0; }
  .invites tr:last-child { padding-bottom: 0; }
  .invites td { padding: 0; border-top: 0; }
  .invites td.acts-cell { margin-top: 8px; }
}

/* The Account page. */
.row { display: flex; justify-content: space-between; align-items: center; gap: 6px 12px; flex-wrap: wrap; padding: 10px 0; border-top: 1px solid var(--border); font-size: 15px; }
.row:first-of-type { border-top: 0; }
.row .r { color: var(--text-muted); display: flex; gap: 10px; align-items: center; flex-wrap: wrap; min-width: 0; }
.row .tag { margin-right: 8px; }
.sessions { list-style: none; margin: 0 0 8px; padding: 0; }
.address { color: var(--text); font-weight: 600; }
.field-label { display: block; font-weight: 600; font-size: 13px; line-height: 18px; margin: 12px 0 4px; }
.dialog .hint { margin: 6px 0 8px; }
.terms-agreed { margin: 0; padding: 10px 0 0; border-top: 1px solid var(--border); font-size: 15px; }
.terms-check { color: var(--success-text); font-weight: 700; }
.lone { max-width: 440px; margin: 24px auto 0; }
.lone h1 { font-size: 20px; margin: 0 0 8px; }
.lone .sub { margin: 0 0 8px; }
.two a.btn { display: inline-flex; align-items: center; justify-content: center; }

/* The Connections page. */
.connections { width: 100%; border-collapse: collapse; font-size: 15px; }
.connections th { text-align: left; font-size: 13px; line-height: 18px; color: var(--text-muted); font-weight: 600; padding: 0 10px 8px 0; white-space: nowrap; }
.connections td { padding: 10px 10px 10px 0; border-top: 1px solid var(--border); vertical-align: middle; }
.connections td.when { white-space: nowrap; font-variant-numeric: tabular-nums; }
.connections .t { font-weight: 600; }
.connections .d { color: var(--text-muted); font-size: 13px; }
.name { unicode-bidi: isolate; overflow-wrap: anywhere; }
.note { margin: 0 0 16px; padding: 10px 12px; border: 1px solid var(--success-border); border-radius: var(--radius-md); background: var(--success-tint); color: var(--success-text); font-size: 14px; line-height: 20px; }
.note.plain { border-color: var(--border); background: var(--ground); color: var(--text); }
.note a { color: inherit; text-decoration: underline; }
.connect-text { margin: 0 0 12px; }
.connect-count { margin: 0 0 8px; }
.inline { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.inline .field { flex: 1 1 180px; width: auto; min-width: 0; }
.code-field { font: 600 18px/22px var(--font-mono); letter-spacing: 0.1em; }
.connect-message { margin: 8px 0 0; }
.kv { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 6px 16px; margin: 12px 0 0; font-size: 15px; }
.kv dt { color: var(--text-muted); }
.kv dd { margin: 0; min-width: 0; }
#confirm-box, #rename-box, #disconnect-box { max-height: 100%; overflow-y: auto; }
.confirm-who { margin: 0; }
.other-account { margin: 12px 0 0; text-align: center; }
.link-button { background: none; border: 0; padding: 4px 2px; min-height: var(--control-dense); font: inherit; font-size: 14px; color: var(--accent-text); text-decoration: underline; text-underline-offset: 2px; cursor: pointer; border-radius: var(--radius-sm); }
.link-button:hover:not(:disabled) { text-decoration-thickness: 2px; }
.link-button:disabled { opacity: 0.45; cursor: not-allowed; }
.link-button[aria-busy="true"] { cursor: progress; }
@media (max-width: 720px) {
  .connections, .connections tbody, .connections tr, .connections td { display: block; }
  .connections thead, .connections td.when { display: none; }
  .connections tr { padding: 12px 0; border-top: 1px solid var(--border); }
  .connections tr:first-child { border-top: 0; padding-top: 0; }
  .connections tr:last-child { padding-bottom: 0; }
  .connections td { padding: 0; border-top: 0; }
  .connections td.acts-cell { margin-top: 8px; }
}

/* The terms screen and the read-only terms (src/dash/terms.ts): one card on its own page. */
.terms-page { max-width: 680px; margin: 0 auto; padding: 32px 16px; }
.terms-page > .brand { margin: 0 0 16px; }
.terms-card { padding: 24px; }
.terms-kicker { margin: 0 0 4px; color: var(--text-muted); font-size: 13px; }
.terms-kicker:empty { display: none; }
.terms-title { margin: 0 0 16px; }
.terms-label { margin: 16px 0 6px; font-size: 15px; line-height: 22px; font-weight: 700; }
.terms-version { color: var(--text-muted); font-weight: 400; }
.terms-points { margin: 0 0 8px; padding-left: 1.3em; }
.terms-points li { margin: 0 0 4px; }
.terms-note { margin: 0; color: var(--text-muted); font-size: 14px; }
.terms-box { height: 320px; max-height: 50vh; overflow-y: auto; overscroll-behavior: contain; border: 1px solid var(--border-strong); border-radius: var(--radius-md); background: var(--ground); padding: 12px 14px; font-size: 14px; line-height: 21px; }
.terms-box h3 { margin: 14px 0 6px; font-size: 15px; font-weight: 700; }
.terms-box h3:first-child { margin-top: 0; }
.terms-box p { margin: 0 0 10px; }
.terms-box ul { margin: 0 0 10px; padding-left: 1.3em; }
.terms-box li { margin: 0 0 4px; }
.terms-links { margin: 8px 0 0; font-size: 14px; color: var(--text-muted); }
.terms-card .message { margin: 12px 0 0; }
.terms-actions { display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap; margin-top: 24px; }
.terms-actions .btn { min-height: var(--control-roomy); font-size: 14px; padding: 10px 18px; }
.terms-back { margin: 18px 0 0; font-size: 15px; }
@media (max-width: 480px) {
  .terms-page { padding: 16px; }
  .terms-card { padding: 16px; }
  .terms-actions .btn { flex: 1 1 auto; }
}

/* Billing (src/dash/billing.ts), on a site with billing switched on: the notice at the top of a page, and the Subscribe page's box for Stripe's form. */
.billing-strip { display: flex; flex-wrap: wrap; gap: 10px 16px; align-items: center; justify-content: space-between; margin: 0 0 16px; padding: 10px 14px; border: 1px solid var(--border); border-left-width: 4px; background: var(--surface); color: var(--text); }
.billing-strip.warn { border-color: var(--caution-border); background: var(--caution-tint); color: var(--caution-text); }
.billing-strip.bad { border-color: var(--danger-border); background: var(--danger-tint); color: var(--danger-text); }
.billing-strip-text { flex: 1 1 300px; min-width: 0; }
.billing-strip .btn { flex: 0 0 auto; }
.billing-strip .message { flex: 1 1 100%; margin: 0; }
/* Change plan (Plan 14, the approved mockup): the box of plans, its confirmation step's lines (the total last, larger) and its note. */
.pc-box { max-width: 520px; max-height: 100%; overflow-y: auto; }
.pc-opts .tag { margin-left: 6px; }
.pc-lines { margin: 4px 0 10px; }
.pc-lines div { display: flex; justify-content: space-between; gap: 12px; padding: 9px 0; border-top: 1px solid var(--border); font-size: 15px; }
.pc-lines div:first-child { border-top: 0; }
.pc-lines dt { color: var(--text-muted); }
.pc-lines dd { margin: 0; font-weight: 600; text-align: right; font-variant-numeric: tabular-nums; }
.pc-lines .total { border-top: 2px solid var(--border-strong); }
.pc-lines .total dt { color: var(--text); font-weight: 700; }
.pc-lines .total dd { font-size: 18px; font-weight: 800; }
/* The Billing card's scheduled move and its undo (Plan 14 step 3, the approved mockup's .pc-sched). */
.pc-sched { display: flex; gap: 8px 12px; align-items: center; flex-wrap: wrap; padding: 10px 12px; margin: 0 0 10px; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--ground); font-size: 14px; }
.pc-note { margin: 0 0 8px; padding: 10px 12px; border: 1px solid var(--caution-border); border-radius: var(--radius-md); background: var(--caution-tint); color: var(--caution-text); font-size: 14px; }
.checkout { min-height: 320px; margin: 0 0 16px; }
/* The box's loading line (p5): at the top of the box, at the width of Stripe's form, until the form is mounted. Plain text, nothing moves. */
.checkout-loading { width: 100%; max-width: 480px; margin: 16px auto 0; color: var(--text-muted); font-size: 14px; line-height: 20px; text-align: center; }
/* Once Stripe's form is mounted (the script adds "mounted"): a centred card at the width Stripe's form takes one column, its corners clipped to the radius. No fill of its own on a light page: Stripe's form paints the whole box in the colours set in Stripe's Branding settings, and a fill here would flash before it loads. No height of its own: the form grows it. Narrower than 480px it takes the page's width inside its gutter. */
.checkout.mounted { width: 100%; max-width: 480px; margin-block: 16px; margin-inline: auto; border: 1px solid var(--border); border-radius: var(--radius-lg); overflow: hidden; }
/* On a dark page (the system's dark scheme unless Light was chosen in the account menu, or Dark chosen) the box is reserved in the dark ground, the colour the server asks Stripe to paint its form with on a dark page (src/billing.ts), so nothing white shows before the form paints. A light page keeps no fill, as above. */
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) .checkout.mounted { background: var(--ground); }
}
:root[data-theme="dark"] .checkout.mounted { background: var(--ground); }
/* The Subscribe page's choice of plan (0.1.76), above the box, only on a site that sells the yearly price: two options side by side at the width of Stripe's form, one above the other on a phone. The chosen one is drawn as the Sharing box's chosen option. */
.plan-choice { display: flex; flex-wrap: wrap; gap: 8px; width: 100%; max-width: 480px; min-width: 0; margin: 0 auto 16px; padding: 0; border: 0; }
.plan-option { flex: 1 1 180px; display: flex; gap: 12px; align-items: flex-start; min-width: 0; padding: 12px; border: 1px solid var(--border-strong); border-radius: var(--radius-md); background: var(--surface); color: var(--text); cursor: pointer; }
.plan-option:has(input:checked) { border-color: var(--primary); box-shadow: inset 0 0 0 1px var(--primary); background: var(--selection); }
.plan-option input { flex: 0 0 auto; width: 16px; height: 16px; margin: 3px 0 0; accent-color: var(--primary); }
/* The option that holds the focused radio is outlined as every focused control is. Where :has is not supported this rule is dropped on its own, and the radio keeps its own outline from :focus-visible above. */
.plan-option:has(input:focus-visible) { outline: 2px solid var(--focus); outline-offset: 2px; }
.plan-text { min-width: 0; }
.plan-name { display: block; font-weight: 700; }
.plan-price { display: block; color: var(--text-muted); font-size: 14px; }
.plan-note { margin-top: 6px; }

/* The Settings page (src/dash/settings.ts): the credit line's switch, and the line under it that says why it is locked, in a bordered box with the link to the plans. */
#card-credit .row label { cursor: pointer; }
#card-credit .row:has(input:disabled) label { cursor: default; }
.lock { display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: baseline; padding: 10px 12px; margin-top: 12px; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--ground); color: var(--text); }
.lock a { font-weight: 600; white-space: nowrap; }
/* The Settings page's two columns from 900px (the cards, and the preview beside them), and the brand card (Plan 15, its approved mockup): the logo in a box on a checked ground, the colour choice as options, the picker and its code side by side. Its fields are inert, and faded, while the plan shows no brand. */
.set-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0 20px; align-items: start; }
@media (min-width: 900px) { .set-grid { grid-template-columns: minmax(0, 1fr) 320px; } .set-side { position: sticky; top: 56px; } }
.set-main, .set-side { min-width: 0; }
.lockable[inert] { opacity: .5; }
.logo-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.logo-box { display: inline-flex; align-items: center; justify-content: center; min-width: 168px; height: 56px; padding: 8px 14px; border: 1px dashed var(--border-strong); border-radius: var(--radius-md); color: var(--text); background-color: var(--ground); background-image: linear-gradient(45deg, var(--border) 25%, transparent 25%, transparent 75%, var(--border) 75%), linear-gradient(45deg, var(--border) 25%, transparent 25%, transparent 75%, var(--border) 75%); background-size: 12px 12px; background-position: 0 0, 6px 6px; }
.logo-box img { display: block; height: 28px; width: auto; max-width: 200px; object-fit: contain; }
.logo-box.empty::after { content: "No logo"; color: var(--text-muted); font-size: 13px; }
.set-main label.opt { display: flex; gap: 12px; align-items: flex-start; margin: 0 0 8px; padding: 12px; border: 1px solid var(--border-strong); border-radius: var(--radius-md); cursor: pointer; }
.colour-row { display: flex; gap: 8px; align-items: center; margin: 0 0 8px; }
.colour-row[hidden] { display: none; }
.colour-row input[type="color"] { width: 44px; height: 40px; padding: 2px; border: 1px solid var(--border-strong); border-radius: var(--radius-md); background: var(--surface); }
.colour-hex { max-width: 120px; font-variant-numeric: tabular-nums; }
/* The own stamp card (Plan 16, its approved mockup): the line under "Your logo" while no logo is set, and the four corners as a two by two grid of choices, inert and faded while no stamp is chosen; the two shapes (0035) in the same grid, one row. */
.opt-no { display: block; margin-top: 4px; color: var(--caution-text); font-size: 13px; }
.opt-no[hidden], .opt-d[hidden] { display: none; }
.corners { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; max-width: 320px; }
.corners[inert] { opacity: .5; }
.corners label { position: relative; display: block; padding: 10px 12px; border: 1px solid var(--border-strong); border-radius: var(--radius-md); font-size: 14px; cursor: pointer; text-align: center; }
.corners input { position: absolute; opacity: 0; width: 1px; height: 1px; margin: 0; }
.corners label:has(input:checked) { border-color: var(--primary); box-shadow: inset 0 0 0 1px var(--primary); background: var(--selection); font-weight: 600; }
.corners label:has(input:focus-visible) { outline: 2px solid var(--focus); outline-offset: 2px; }
.pv-toggle { display: inline-flex; border: 1px solid var(--border-strong); border-radius: var(--radius-pill); overflow: hidden; margin: 0 0 10px; }
.pv-toggle button { border: 0; background: transparent; color: var(--text); font: inherit; font-size: 13px; padding: 5px 12px; cursor: pointer; }
.pv-toggle button[aria-pressed="true"] { background: var(--selection); font-weight: 700; }
${SETTINGS_SKETCH_CSS}/* The Embed box on the Tours page (Plan 11, its approved mockup): wider than the other boxes, scrolling inside the window when it is short; the code in the mono face; the preview a frame of the tour that takes no input, its shape set by the script through the CSSOM. */
.embed-box { max-width: 560px; max-height: 100%; overflow-y: auto; }
.embed-code { display: block; font: 12px/18px var(--font-mono); resize: none; word-break: break-all; }
.embed-pv { border: 1px solid var(--border); border-radius: var(--radius-md); overflow: hidden; background: var(--ground); }
.embed-frame { display: block; width: 100%; max-width: 100%; aspect-ratio: 16 / 10; border: 0; pointer-events: none; }
/* Its size choice (5j): the two options in the own stamp card's grid of choices, one row, without the dialog's label spacing; the width field narrow, the size it gives beside it; with "Fixed size" the script sets the preview's width through the CSSOM, never wider than the box. */
.embed-box .corners label { margin: 0; font-weight: 400; }
.inline .embed-width { flex: 0 1 120px; }
.embed-dims { color: var(--text-muted); font-size: 14px; font-variant-numeric: tabular-nums; }
/* The Admin page's Plan column and one workspace's page (the approved admin edits mockup, src/dash/admin-workspace.ts). */
.accounts td.plan { min-width: 9em; }
.accounts td.plan .tag { margin-left: 6px; }
.back-line { margin: 0 0 12px; }
.edit-rows .row .r { justify-content: flex-end; text-align: right; }
.edit-rows .row .r .d { color: var(--text-muted); font-size: 13px; }
.edit-rows .row > span:first-child { font-weight: 600; }
.edit-box { max-height: calc(100vh - 32px); overflow: auto; }
.dialog label.chk { display: flex; gap: 10px; align-items: flex-start; margin: 12px 0 0; font-size: 14px; font-weight: 400; line-height: 20px; cursor: pointer; }
.dialog label.chk input { margin-top: 3px; flex: none; }
.change-list { margin: 8px 0 0; padding-left: 20px; font-size: 14px; line-height: 20px; }
.change-list li { margin: 0 0 4px; }
.before-after { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 4px 12px; margin: 8px 0 0; padding: 10px 12px; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--ground); font-size: 14px; }
.before-after dt { color: var(--text-muted); }
.before-after dd { margin: 0; font-weight: 600; }
.audit-tools { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: flex-end; margin: 0 0 12px; }
.audit-tools > div { flex: 0 1 220px; }
.audit-tools label { display: block; font-weight: 600; font-size: 13px; line-height: 18px; margin: 0 0 4px; }
.accounts.audit td { vertical-align: top; }
.accounts.audit .rec { display: block; margin-top: 4px; font: 12px/16px var(--font-mono); color: var(--text-muted); overflow-wrap: anywhere; }
.accounts.audit .ba { white-space: normal; min-width: 7em; }
.accounts.audit .ba s { color: var(--text-muted); }
`;
