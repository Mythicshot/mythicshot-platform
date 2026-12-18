// The one token set: every stylesheet the platform serves starts with the brand's custom
// properties (src/brand-tokens.ts through src/brand-css.ts) and writes no colour of its own;
// the token values are the brand's; every pair of colours the stylesheets put together reaches
// its contrast in both schemes; and the type, corners and focus ring follow the brand.
import { describe, expect, it } from "vitest";
import { CHOSEN_WORDMARK_CSS, DASH_BASE_CSS, MANROPE_FACE, PAGE_BASE_CSS, PLAYER_BASE_CSS } from "../src/brand-css.ts";
import { COLOR_TOKENS, FIXED_TOKENS, chosenSchemeCss, schemeTokensCss, tokensCss } from "../src/brand-tokens.ts";
import { DASH_CSS, SETTINGS_SKETCH_CSS } from "../src/dash/style.ts";
import { DOCS_CSS } from "../src/docs/site-assets.ts";
import { SHARE_CSS } from "../src/media-assets.ts";
import { MEDIA_SHARED_CSS, MEDIA_VIEW_CSS } from "../src/media-view-page.ts";
import { PLAYER_CSS } from "../src/player/assets.ts";
import { SETUP_CSS } from "../src/setup/page.ts";
import { STAMP_CSS } from "../src/stamp.ts";
import { SIGNIN_CSS } from "../src/signin/page.ts";
import { SHARED_CSS, VIEW_CSS } from "../src/view-page.ts";
import { contrastTable } from "./brand-contrast.ts";
import { isStageRule, rulesOf } from "./player-stage.ts";

/** The brand's 25 colours, light and dark, as its tokens.json (version 1) gives them. */
const BRAND: Record<string, [string, string]> = {
  ground: ["#f7f5fb", "#16121c"],
  surface: ["#fdfcff", "#1e1928"],
  "surface-raised": ["#ffffff", "#241e30"],
  border: ["#ddd7ea", "#3a3250"],
  "border-strong": ["#857c9e", "#7c7399"],
  text: ["#1d1828", "#ede8f5"],
  "text-muted": ["#5c5470", "#b2a8c6"],
  primary: ["#6d4ae8", "#7352ea"],
  "primary-hover": ["#5b3ad1", "#7a59ee"],
  "on-primary": ["#ffffff", "#ffffff"],
  "primary-text": ["#5b3ad1", "#b7a3ff"],
  gold: ["#f5b841", "#f5b841"],
  "accent-text": ["#8a5a00", "#f5b841"],
  focus: ["#8a5a00", "#f5b841"],
  selection: ["#e9e2ff", "#3a2e66"],
  "success-tint": ["#e0f3f0", "#12302d"],
  "success-text": ["#0b645c", "#7fdccf"],
  "success-border": ["#14857a", "#2ba596"],
  "caution-tint": ["#ffebdd", "#2e1a0c"],
  "caution-text": ["#9a3d00", "#ffb380"],
  "caution-border": ["#c65a0a", "#c8590c"],
  "danger-tint": ["#fde7e7", "#3a1719"],
  "danger-text": ["#a32020", "#ff9c9c"],
  "danger-border": ["#d13b3b", "#e05252"],
  "danger-fill": ["#b42323", "#b42323"],
};

/** Every stylesheet of the pages named in the restyle, as served, but the dashboard's (DASH_SHEET). */
const PAGE_SHEETS: [string, string][] = [
  ["/signin/signin.css (sign-in, link, invite)", SIGNIN_CSS],
  ["/view/view.css (a restricted tour's gate)", VIEW_CSS],
  ["/s/view.css (a restricted item's gate)", MEDIA_VIEW_CSS],
  ["/s/share.css (shared image and clip pages, their not-found page)", SHARE_CSS],
  ["/setup/setup.css (setup wizard)", SETUP_CSS],
  ["the API documentation page's own stylesheet", DOCS_CSS],
];

/**
 * The dashboard's stylesheet, less the Settings page's preview (a sketch of a tour page in a tour's
 * own colours, checked on its own below). It starts with DASH_BASE_CSS: the tokens, Manrope and the
 * colours of a scheme chosen in the account menu.
 */
const DASH_SHEET: [string, string] = ["/dash/dash.css (dashboard, terms screen)", DASH_CSS.replace(SETTINGS_SKETCH_CSS, "")];

/** A colour written as a value: hex, a colour function, or a colour keyword (transparent and currentColor are not colours of their own). */
const LITERAL = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix)\(|(?<![-\w])(?:white|black|red|green|blue|gr[ae]y|silver|orange|yellow|purple|navy|teal|maroon|olive|lime|aqua|fuchsia|gold|tomato|crimson)\b/i;

/** Every declaration value of a stylesheet, comments taken out first, with the line it is on. */
function values(css: string): { value: string; line: string }[] {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: { value: string; line: string }[] = [];
  for (const line of plain.split("\n")) for (const m of line.matchAll(/:\s*([^;{}]+)(?=[;}])/g)) out.push({ value: m[1], line });
  return out;
}

/** The colours a stylesheet writes itself, after its token block. */
function literalsAfter(css: string, base: string): string[] {
  expect(css.startsWith(base)).toBe(true);
  return values(css.slice(base.length)).filter((v) => LITERAL.test(v.value)).map((v) => v.line.trim());
}


describe("the token source", () => {
  it("holds the brand's 25 colours with their light and dark values, and the platform's three, nothing else", () => {
    for (const [name, [light, dark]] of Object.entries(BRAND)) expect(COLOR_TOKENS.find((t) => t.name === name), name).toEqual({ name, light, dark });
    expect(COLOR_TOKENS.map((t) => t.name).filter((n) => !(n in BRAND))).toEqual(["wordmark", "scrim", "shadow-raised"]);
    const wordmark = COLOR_TOKENS.find((t) => t.name === "wordmark");
    expect(wordmark).toEqual({ name: "wordmark", light: BRAND.text[0], dark: BRAND.gold[1] });
  });

  it("gives the type families, the spacing scale, the two control heights and the radii", () => {
    const fixed = Object.fromEntries(FIXED_TOKENS);
    expect(fixed["font-sans"].startsWith('"Manrope", system-ui')).toBe(true);
    // The name beside the mark is a picture (src/brand.ts): no display font.
    expect(fixed["font-display"]).toBeUndefined();
    expect(fixed["font-mono"].startsWith("ui-monospace")).toBe(true);
    expect([1, 2, 3, 4, 6, 8, 12].map((n) => fixed[`space-${n}`])).toEqual(["4px", "8px", "12px", "16px", "24px", "32px", "48px"]);
    expect([fixed["control-dense"], fixed["control-roomy"]]).toEqual(["36px", "44px"]);
    expect([fixed["radius-sm"], fixed["radius-md"], fixed["radius-lg"], fixed["radius-pill"]]).toEqual(["4px", "8px", "12px", "999px"]);
  });

  it("writes light values on :root and dark ones under the system's dark scheme, and per scheme for the player's chrome", () => {
    const css = tokensCss();
    const [light, dark] = css.split("@media (prefers-color-scheme: dark)");
    for (const t of COLOR_TOKENS) {
      expect(light, t.name).toContain(`  --${t.name}: ${t.light};\n`);
      expect(dark, t.name).toContain(`    --${t.name}: ${t.dark};\n`);
    }
    expect(light.startsWith(":root {\n  color-scheme: light dark;\n")).toBe(true);
    const scheme = schemeTokensCss(".a", ".b");
    expect(scheme.startsWith(".a {\n")).toBe(true);
    for (const t of COLOR_TOKENS) expect(scheme, t.name).toContain(`--${t.name}: ${t.dark};`);
  });

  it("every pair of colours the stylesheets put together meets its contrast in both schemes", () => {
    const table = contrastTable();
    expect(table.length).toBeGreaterThan(35);
    for (const r of table) {
      expect(r.light, `${r.fg} on ${r.bg}, light (${r.use})`).toBeGreaterThanOrEqual(r.min);
      expect(r.dark, `${r.fg} on ${r.bg}, dark (${r.use})`).toBeGreaterThanOrEqual(r.min);
    }
  });
});

describe("every stylesheet uses the one token set", () => {
  it("each page stylesheet starts with the tokens and Manrope, and writes no colour of its own", () => {
    expect(PAGE_BASE_CSS).toBe(tokensCss() + MANROPE_FACE);
    for (const [what, css] of PAGE_SHEETS) expect(literalsAfter(css, PAGE_BASE_CSS), what).toEqual([]);
    // The dashboard's: the same, then the chosen scheme's colours, from the same table; nothing after them.
    expect(DASH_BASE_CSS).toBe(PAGE_BASE_CSS + chosenSchemeCss());
    expect(literalsAfter(DASH_SHEET[1], DASH_BASE_CSS), DASH_SHEET[0]).toEqual([]);
    // No page outside the signed-in area carries the chosen scheme's colours.
    for (const [what, css] of [...PAGE_SHEETS, ["player", PLAYER_CSS] as [string, string]]) expect(css, what).not.toContain("data-theme");
  });

  it("the Settings page's preview is one block of the dashboard's stylesheet, the only one with colours of its own, each in a rule of the sketch", () => {
    expect(DASH_CSS.split(SETTINGS_SKETCH_CSS)).toHaveLength(2);
    const selectors = [...SETTINGS_SKETCH_CSS.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/(?:^|\n)([^\n{]+)\{/g)].map((m) => m[1].trim());
    expect(selectors.length).toBeGreaterThan(10);
    for (const sel of selectors) expect(sel, sel).toMatch(/^\.pv[a-z-]*\b/);
  });

  it("the line under restricted content uses the tokens its page's other stylesheet declares, and writes no colour", () => {
    for (const css of [SHARED_CSS, MEDIA_SHARED_CSS]) {
      expect(literalsAfter(css, ""), css).toEqual([]);
      expect(css).toContain("var(--text-muted)");
    }
  });

  it("the player's stylesheet starts with the tokens, its chrome's per scheme, and Manrope; only the tour's own stage and cards keep colours", () => {
    expect(PLAYER_BASE_CSS).toBe(tokensCss() + schemeTokensCss('.dp[data-scheme="light"]', '.dp[data-scheme="dark"]') + MANROPE_FACE);
    // The stage (test/player-stage.ts) is the tour's own look, as 0.1.53 drew it: the one
    // allow-list of colour literals, which test/player-theme.test.ts holds to 0.1.53's bytes.
    expect(PLAYER_CSS.startsWith(PLAYER_BASE_CSS)).toBe(true);
    // The trial stamp (src/stamp.ts) ends the stylesheet: a chip over the picture that is dark in
    // both schemes, so its two colours are fixed, not the scheme's tokens: the brand's dark ground
    // (#16121c) at 72% and 86%, and a faint white edge. Nothing else of it is a colour literal.
    expect(PLAYER_CSS.endsWith(STAMP_CSS)).toBe(true);
    const stamp = rulesOf(STAMP_CSS).flatMap((r) => values(`x{${r.body}}`)).map((v) => v.value).filter((v) => LITERAL.test(v));
    expect(stamp).toEqual(["rgba(22, 18, 28, 0.72)", "inset 0 0 0 1px rgba(255, 255, 255, 0.14)", "rgba(22, 18, 28, 0.86)"]);
    expect(COLOR_TOKENS.find((t) => t.name === "ground")?.dark).toBe("#16121c");
    const rules = rulesOf(PLAYER_CSS.slice(PLAYER_BASE_CSS.length, PLAYER_CSS.length - STAMP_CSS.length));
    const coloured = (r: { body: string }) => values(`x{${r.body}}`).some((v) => LITERAL.test(v.value));
    expect(rules.filter((r) => !isStageRule(r) && coloured(r)).map((r) => `${r.context} ${r.selector}`)).toEqual([]);
    expect(rules.filter((r) => isStageRule(r) && coloured(r)).length).toBeGreaterThan(5);
  });

  it("the literal check finds colours in every form it should", () => {
    for (const v of ["#fff", "#A0B1C2", "#a0b1c2ff", "rgb(1, 2, 3)", "rgba(0,0,0,.5)", "hsl(1 2% 3%)", "white", "Black", "oklch(0.5 0.1 200)", "color-mix(in srgb, red, blue)"]) expect(literalsAfter(`${PAGE_BASE_CSS}.x { color: ${v}; }`, PAGE_BASE_CSS), v).toHaveLength(1);
    for (const v of ["transparent", "currentColor", "var(--text)", "var(--gold)", "inherit"]) expect(literalsAfter(`${PAGE_BASE_CSS}.x { color: ${v}; }`, PAGE_BASE_CSS), v).toHaveLength(0);
    // Selectors and comments are not values: an id that looks like hex is not a colour.
    expect(literalsAfter(`${PAGE_BASE_CSS}#add, #bad { margin: 0; } /* #fff */`, PAGE_BASE_CSS)).toEqual([]);
  });

  it("no stylesheet declares or uses Cinzel: the name beside the mark is a picture", () => {
    for (const [what, css] of [...PAGE_SHEETS, DASH_SHEET, ["player", PLAYER_CSS] as [string, string]]) {
      expect(css, what).not.toMatch(/cinzel/i);
      expect(css, what).not.toContain("--font-display");
    }
  });
});

describe("the brand's components", () => {
  const sheets: [string, string][] = [["dash", DASH_CSS], ["signin", SIGNIN_CSS], ["view", VIEW_CSS], ["share", SHARE_CSS], ["setup", SETUP_CSS], ["docs", DOCS_CSS], ["player", PLAYER_CSS]];

  it("every page sets its text in Manrope from the token, with the system font behind it", () => {
    for (const [what, css] of sheets) expect(css, what).toMatch(/\nbody \{[^}]*font: [^;]*var\(--font-sans\)/);
  });

  it("the focus ring is the brand's: 2px solid in the focus colour with a 2px offset, and nothing hides it", () => {
    for (const [what, css] of sheets) {
      expect(css, what).toContain(":focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }");
      // No rule takes a focus ring away without drawing the brand's.
      for (const m of css.matchAll(/([^\n{}]*:focus-visible[^{]*)\{([^}]*)\}/g)) {
        if (/outline:\s*(none|0)\b/.test(m[2])) expect(m[2], `${what}: ${m[1]}`).toContain("outline: 2px solid var(--focus)");
      }
    }
  });

  it("buttons and fields have 8px corners, cards and dialogs 12px, and only badges and chips are pills", () => {
    for (const [what, css] of sheets.filter(([w]) => w !== "player")) {
      for (const m of css.matchAll(/\n([^\n{]*)\{([^}]*border-radius: ([^;]+);[^}]*)\}/g)) {
        const [selector, , radius] = [m[1], m[2], m[3].trim()];
        expect(["var(--radius-sm)", "var(--radius-md)", "var(--radius-lg)", "var(--radius-pill)", "inherit", "50%", "0"], `${what}: ${selector}`).toContain(radius);
        // The Settings page's preview toggle and its sketch's button are pills, as the approved mockup (Plan 15) has them. The stamp and its sketch are pills since 0.1.92, as Alex asked on 2026-11-30. The Admin page's On and Off switch of a scheduled job is a pill, as its approved mockup (Plan 7c) has it. The Admin page's On and Off switch of a scheduled job is a pill, as its approved mockup (Plan 7c) has it.
        if (radius === "var(--radius-pill)") expect(selector, what).toMatch(/\.(tag|chip|badge|dot)\b|progress|meter|mini|\.dp-tick|\.dp-dots|^\.pv-toggle |^\.pv-next |^\.pv-stamp |\.ms-stamp |^\.sw i /);
      }
    }
  });

  it("the stamp's two shapes use the brand's tokens only: the pill var(--radius-pill), the rectangle var(--radius-md) (8px), its sketch in the Settings preview var(--radius-sm); the trial stamp is a pill always", () => {
    const radii = (css: string) => [...css.matchAll(/\n([^\n{]*)\{([^}]*border-radius: ([^;]+);[^}]*)\}/g)].map((m) => [m[1].trim(), m[3].trim()]);
    // The player's stylesheet (the tour page) and the shared pages' stamp stylesheet carry the same rules.
    for (const [what, css] of [["stamp", STAMP_CSS], ["player", PLAYER_CSS]] as const) {
      const stamp = radii(css).filter(([s]) => s.includes(".ms-stamp"));
      expect(stamp, what).toEqual([
        [".ms-trial .ms-stamp", "var(--radius-pill)"],
        [".ms-trial .ms-stamp.ms-own.ms-rect", "var(--radius-md)"],
      ]);
    }
    expect(Object.fromEntries(FIXED_TOKENS)["radius-md"]).toBe("8px");
    const sketch = radii(SETTINGS_SKETCH_CSS).filter(([s]) => s.startsWith(".pv-stamp"));
    expect(sketch).toEqual([
      [".pv-stamp", "var(--radius-pill)"],
      [".pv-stamp.rect", "var(--radius-sm)"],
    ]);
    expect(DASH_CSS).toContain(SETTINGS_SKETCH_CSS);
  });

  it("table headers are in sentence case: no stylesheet makes text upper case but the kicker of the tour's own cover card", () => {
    for (const [what, css] of sheets) {
      const upper = [...css.matchAll(/\n([^\n{]*)\{[^}]*text-transform: uppercase/g)].map((m) => m[1].trim());
      expect(upper.filter((s) => !s.startsWith(".dp-p-kicker")), what).toEqual([]);
    }
  });

  it("motion stops under reduced motion wherever something moves", () => {
    for (const [what, css] of sheets) if (/transition:|animation:/.test(css.replace(/transition: none/g, ""))) expect(css, what).toContain("@media (prefers-reduced-motion: reduce)");
  });
});

/**
 * The value each custom property and color-scheme take on the root element, for a stylesheet's
 * top-level rules on :root (with or without an attribute) and its prefers-color-scheme blocks: the
 * cascade's own rule, the more specific selector first, then the later one.
 */
function resolved(css: string, opts: { systemDark: boolean; theme: string | null }): Record<string, string> {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, "");
  // In the stylesheet's order: a media block (its rules kept only when it matches the system's scheme), a rule, or an at-rule's block.
  const rules: { selector: string; body: string }[] = [];
  for (const m of plain.matchAll(/@media ([^{]+)\{((?:[^{}]*\{[^{}]*\})*)\s*\}|([^{}]+)\{([^{}]*)\}/g)) {
    if (m[1] !== undefined) {
      const q = m[1].trim();
      const matches = q === "(prefers-color-scheme: dark)" ? opts.systemDark : q === "not all and (prefers-color-scheme: dark)" ? !opts.systemDark : false;
      if (matches) for (const r of m[2].matchAll(/([^{}]+)\{([^{}]*)\}/g)) rules.push({ selector: r[1].trim(), body: r[2] });
    } else rules.push({ selector: m[3].trim(), body: m[4] });
  }
  const applies = (sel: string) => {
    if (sel === ":root") return 1;
    const m = /^:root\[data-theme="(light|dark)"\]$/.exec(sel);
    return m !== null && m[1] === opts.theme ? 2 : 0;
  };
  const out: Record<string, { value: string; spec: number; order: number }> = {};
  for (const [order, r] of rules.entries()) {
    const spec = applies(r.selector);
    if (spec === 0) continue;
    for (const d of r.body.split(";")) {
      const at = d.indexOf(":");
      if (at < 0) continue;
      const name = d.slice(0, at).trim();
      const value = d.slice(at + 1).trim();
      const was = out[name];
      if (was === undefined || spec > was.spec || (spec === was.spec && order > was.order)) out[name] = { value, spec, order };
    }
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.value]));
}

describe("a scheme chosen in the account menu (data-theme on the root element)", () => {
  const SHEET = DASH_BASE_CSS;
  const values = (scheme: "light" | "dark") => Object.fromEntries(COLOR_TOKENS.map((t) => [`--${t.name}`, t[scheme]]));

  it("System, no attribute: exactly the system's scheme, as the token CSS of before has it (light dark), in both system schemes", () => {
    for (const systemDark of [false, true]) {
      const got = resolved(SHEET, { systemDark, theme: null });
      expect(got, String(systemDark)).toMatchObject(values(systemDark ? "dark" : "light"));
      expect(got["color-scheme"]).toBe("light dark");
      // The same as the stylesheet without the chosen blocks.
      expect(got).toEqual(resolved(PAGE_BASE_CSS, { systemDark, theme: null }));
    }
  });

  it("Light chosen: every light value and color-scheme light, whatever the system's scheme", () => {
    for (const systemDark of [false, true]) {
      const got = resolved(SHEET, { systemDark, theme: "light" });
      expect(got, String(systemDark)).toMatchObject(values("light"));
      expect(got["color-scheme"], String(systemDark)).toBe("light");
    }
  });

  it("Dark chosen: every dark value and color-scheme dark, whatever the system's scheme", () => {
    for (const systemDark of [false, true]) {
      const got = resolved(SHEET, { systemDark, theme: "dark" });
      expect(got, String(systemDark)).toMatchObject(values("dark"));
      expect(got["color-scheme"], String(systemDark)).toBe("dark");
    }
  });

  it("any other attribute value is System", () => {
    for (const systemDark of [false, true]) expect(resolved(SHEET, { systemDark, theme: "blue" })).toEqual(resolved(PAGE_BASE_CSS, { systemDark, theme: null }));
  });

  it("the token CSS of every other page is the one of before, byte for byte: the chosen blocks are apart", () => {
    expect(tokensCss()).not.toContain("data-theme");
    expect(chosenSchemeCss().startsWith(':root[data-theme="light"] {\n  color-scheme: light;\n')).toBe(true);
    expect(chosenSchemeCss()).toContain(':root[data-theme="dark"] {\n  color-scheme: dark;\n');
    expect(chosenSchemeCss().match(/\{/g)).toHaveLength(2);
  });

  it("the wordmark follows the choice: its picture of the chosen scheme behind the <picture> (the app's own two files), the img kept for its alt", () => {
    expect(DASH_CSS).toContain(CHOSEN_WORDMARK_CSS);
    expect([...CHOSEN_WORDMARK_CSS.matchAll(/url\(([^)]*)\)/g)].map((m) => m[1])).toEqual(['"/dash/wordmark-light.png"', '"/dash/wordmark-dark.png"']);
    expect(CHOSEN_WORDMARK_CSS).toContain(':root[data-theme="light"] .brand picture { background-image: url("/dash/wordmark-light.png"); }');
    expect(CHOSEN_WORDMARK_CSS).toContain(':root[data-theme="dark"] .brand picture { background-image: url("/dash/wordmark-dark.png"); }');
    expect(CHOSEN_WORDMARK_CSS).toContain(":root[data-theme] .brand picture img { opacity: 0; }");
    // Every rule of it needs the attribute: without it, nothing changes.
    for (const m of CHOSEN_WORDMARK_CSS.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/(^|\n)([^{\n]+)\{/g)) for (const sel of m[2].split(",")) expect(sel.trim()).toMatch(/^:root\[data-theme(?:="(?:light|dark)")?\] /);
  });
});

describe("the Subscribe page's payment box (d1): reserved in the ground on a dark page only", () => {
  /** Whether a selector of the box's fill applies on a page in this state (the two forms the stylesheet uses, and only those). */
  const applies = (selector: string, media: string | null, s: { systemDark: boolean; theme: "light" | "dark" | null }) => {
    if (media !== null && !(media === "(prefers-color-scheme: dark)" && s.systemDark)) return false;
    if (selector === ':root:not([data-theme="light"]) .checkout.mounted') return s.theme !== "light";
    if (selector === ':root[data-theme="dark"] .checkout.mounted') return s.theme === "dark";
    if (selector === ".checkout.mounted") return true;
    throw new Error(`a selector of the box this test does not know: ${selector}`);
  };
  /** The box's fill on a page in this state: the value of the last rule that applies and sets a background, or none. */
  const fillOf = (s: { systemDark: boolean; theme: "light" | "dark" | null }) => {
    const css = DASH_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
    let fill: string | null = null;
    for (const m of css.matchAll(/@media ([^{]+)\{((?:[^{}]*\{[^{}]*\})*)\s*\}|([^{}]+)\{([^{}]*)\}/g)) {
      const rules = m[1] !== undefined ? [...m[2].matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((r) => ({ sel: r[1].trim(), body: r[2], media: m[1].trim() })) : [{ sel: m[3].trim(), body: m[4], media: null }];
      for (const r of rules) {
        if (!r.sel.includes(".checkout.mounted")) continue;
        const bg = /(?:^|;)\s*background(?:-color)?:\s*([^;]+)/.exec(r.body);
        if (bg === null) continue;
        if (r.sel.split(",").some((sel) => applies(sel.trim(), r.media, s))) fill = bg[1].trim();
      }
    }
    return fill;
  };

  it("the two rules are there, word for word", () => {
    expect(DASH_CSS).toContain('@media (prefers-color-scheme: dark) {\n  :root:not([data-theme="light"]) .checkout.mounted { background: var(--ground); }\n}\n');
    expect(DASH_CSS).toContain(':root[data-theme="dark"] .checkout.mounted { background: var(--ground); }\n');
  });

  it("dark ground on every dark page (system dark under System or Dark, or Dark chosen); no fill on every light page", () => {
    const states = [
      { systemDark: false, theme: null, dark: false },
      { systemDark: true, theme: null, dark: true },
      { systemDark: false, theme: "light", dark: false },
      { systemDark: true, theme: "light", dark: false },
      { systemDark: false, theme: "dark", dark: true },
      { systemDark: true, theme: "dark", dark: true },
    ] as const;
    for (const s of states) expect(fillOf(s), JSON.stringify(s)).toBe(s.dark ? "var(--ground)" : null);
  });
});
