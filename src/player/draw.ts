// How one step is drawn over its picture: the spotlight's hole, the notes, the hotspot's place
// and the step's guide card. The hosted player (main.ts) draws every step with these, and the web
// editor (src/editor/main.ts) draws its preview of a step with the very same functions and the
// player's own stylesheet rules, so what an author edits looks as what a viewer gets.
//
// Every string reaches the page as a text node and colours pass the shared colour rule and are
// set through the CSSOM, never as markup. Nothing here keeps state, listens, stores or sends.
import TourCore from "./vendor/tour-core.js";

/** The shared rules (placement, zoom, text and links), for the player and the editor to take from here, one import. */
export { TourCore };

export type Box4 = [number, number, number, number];
export type Pt = [number, number];
export type Avoid = { x0: number; y0: number; x1: number; y1: number };
/** `picked` is true when the card points at a spot chosen for it (anchor "point"), not the hotspot. */
export type CardInfo = { title: string; body: string; next: string; point: Pt | null; picked: boolean; placement: string; caption: boolean };
/** The fields of a step these functions read, each checked as it is read. */
export type StepLike = { width: number; height: number; click: unknown; spotlight: unknown; notes: unknown; card: unknown; caption?: unknown };

const SVG = "http://www.w3.org/2000/svg";

// ---- Small helpers -------------------------------------------------------------------

export function obj(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
export const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);
export const pick = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T => ((allowed as readonly unknown[]).includes(v) ? (v as T) : fallback);
export const line = (v: unknown, max: number) => TourCore.cleanText(v, max, false);
export const para = (v: unknown, max: number) => TourCore.cleanText(v, max, true);
export const pct = (v: unknown): number | null => (typeof v === "number" && isFinite(v) ? Math.min(100, Math.max(0, v)) : null);

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

export function svgEl(name: string, attrs: Record<string, string | number>): SVGElement {
  const e = document.createElementNS(SVG, name);
  for (const k of Object.keys(attrs)) e.setAttribute(k, String(attrs[k]));
  return e;
}

export function button(cls: string, text: string, onclick: () => void, label?: string): HTMLButtonElement {
  const b = el("button", cls, text);
  b.type = "button";
  if (label) b.setAttribute("aria-label", label);
  b.addEventListener("click", onclick);
  return b;
}

export function rgb(hex: string): number[] {
  return [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16));
}
export function mix(a: string, b: string, t: number): string {
  const x = rgb(a);
  const y = rgb(b);
  return "#" + x.map((v, k) => ("0" + Math.round(v + (y[k] - v) * t).toString(16)).slice(-2)).join("");
}
function luminance(hex: string): number {
  const c = rgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

/** Dark or light text on the accent, whichever contrasts more. */
export function onAccent(accent: string): string {
  const L = luminance(accent);
  const DARK = "#10201a";
  return contrast(L, luminance(DARK)) >= contrast(L, 1) ? DARK : "#ffffff";
}

// ---- A step's marks ---------------------------------------------------------------------

/** The step's spotlight in percent, or null when it has none that can be drawn. */
export function boxOf(st: StepLike): Box4 | null {
  const a = obj(st.spotlight);
  const b = a && [pct(a.x), pct(a.y), pct(a.w), pct(a.h)];
  return b && !b.includes(null) && (b[2] as number) > 0 && (b[3] as number) > 0 ? (b as Box4) : null;
}

/** The step's click (where the hotspot is) in percent, or null. */
export function clickOf(st: StepLike): Pt | null {
  const c = obj(st.click);
  const x = c && pct(c.x);
  const y = c && pct(c.y);
  return x === null || y === null || !c ? null : [x, y];
}

/** The step's guide card, or the plain caption box when it has none. */
export function cardInfoOf(st: StepLike): CardInfo {
  const c = obj(st.card);
  if (c) {
    const t = line(c.title, 80);
    const b = para(c.body, 300);
    if (t || b) {
      const anchor = pick(c.anchor, ["hotspot", "point", "none"] as const, "hotspot");
      let point: Pt | null = null;
      if (anchor === "point") {
        const p = obj(c.point);
        const x = p && pct(p.x);
        const y = p && pct(p.y);
        point = p && x !== null && y !== null ? [x, y] : null;
      } else if (anchor === "hotspot") point = clickOf(st);
      return { title: t, body: b, next: line(c.next_label, 24) || "Next", point, picked: anchor === "point" && !!point, placement: pick(c.placement, ["auto", "top", "bottom", "left", "right"] as const, "auto"), caption: false };
    }
  }
  return { title: "", body: para(st.caption, 300), next: "Next", point: clickOf(st), picked: false, placement: "auto", caption: true };
}

/** The spotlight's hole at the box, with the darkening around it as a shadow of the tour's strength. */
export function holeLook(hole: HTMLElement, b: Box4, soft: boolean, dimStrength: number): void {
  hole.classList.toggle("soft", soft);
  hole.style.left = b[0] + "%";
  hole.style.top = b[1] + "%";
  hole.style.width = b[2] + "%";
  hole.style.height = b[3] + "%";
  hole.style.boxShadow = soft
    ? `0 0 0 1px rgba(255, 255, 255, .3), 0 0 24px 200vmax rgba(0, 0, 0, ${dimStrength})`
    : `0 0 0 1.5px rgba(255, 255, 255, .5), 0 0 0 200vmax rgba(0, 0, 0, ${dimStrength})`;
}

/** A rounded box whose outline runs out to the tail point on the side facing it. */
export function bubblePath(x: number, y: number, w: number, h: number, tx: number, ty: number): string {
  const r = Math.min(w, h) * 0.18;
  const cx = x + w / 2;
  const cy = y + h / 2;
  const dx = tx - cx;
  const dy = ty - cy;
  const inside = tx > x && tx < x + w && ty > y && ty < y + h;
  const side = inside ? "" : Math.abs(dy) * w >= Math.abs(dx) * h ? (dy > 0 ? "b" : "t") : dx > 0 ? "r" : "l";
  const sx = Math.max(0, Math.min(w * 0.18, w / 2 - r));
  const sy = Math.max(0, Math.min(h * 0.18, h / 2 - r));
  const tail = ` L${tx} ${ty}`;
  let d = `M${x + r} ${y}`;
  if (side === "t") d += ` L${cx - sx} ${y}${tail} L${cx + sx} ${y}`;
  d += ` L${x + w - r} ${y} Q${x + w} ${y} ${x + w} ${y + r}`;
  if (side === "r") d += ` L${x + w} ${cy - sy}${tail} L${x + w} ${cy + sy}`;
  d += ` L${x + w} ${y + h - r} Q${x + w} ${y + h} ${x + w - r} ${y + h}`;
  if (side === "b") d += ` L${cx + sx} ${y + h}${tail} L${cx - sx} ${y + h}`;
  d += ` L${x + r} ${y + h} Q${x} ${y + h} ${x} ${y + h - r}`;
  if (side === "l") d += ` L${x} ${cy + sy}${tail} L${x} ${cy - sy}`;
  d += ` L${x} ${y + r} Q${x} ${y} ${x + r} ${y} Z`;
  return d;
}

/**
 * The step's notes: one picture of their shapes (the bubbles' outlines, in the step's own pixels)
 * and one element per note that can be drawn, at its percentages, its font size a share of the
 * displayed image height (cqh), its text a text node. `index` is the note's place in the step's
 * list, so a caller can tell which note an element shows.
 */
export function noteElements(st: StepLike): { shapes: SVGElement; texts: { index: number; el: HTMLElement }[] } {
  const notes = Array.isArray(st.notes) ? (st.notes as unknown[]) : [];
  const W = st.width > 0 ? st.width : 100;
  const H = st.height > 0 ? st.height : 100;
  const shapes = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none", "aria-hidden": "true", focusable: "false" });
  const texts: { index: number; el: HTMLElement }[] = [];
  notes.forEach((raw, index) => {
    const n = obj(raw);
    if (!n) return;
    const x = pct(n.x);
    const y = pct(n.y);
    const text = para(n.text, 500);
    if (x === null || y === null || !text) return;
    const e = el("div", "", text);
    e.style.left = x + "%";
    e.style.top = y + "%";
    const sz = pct(n.size);
    e.style.fontSize = (sz === null || sz <= 0 ? 3 : sz) + "cqh";
    if (n.kind === "bubble") {
      const w = pct(n.w);
      const h = pct(n.h);
      const tail = obj(n.tail);
      let tx = tail ? pct(tail.x) : null;
      let ty = tail ? pct(tail.y) : null;
      if (w === null || h === null || w <= 0 || h <= 0) return;
      if (tx === null || ty === null) [tx, ty] = [x + w / 2, y + h / 2];
      shapes.append(
        svgEl("path", {
          d: bubblePath((x * W) / 100, (y * H) / 100, (w * W) / 100, (h * H) / 100, (tx * W) / 100, (ty * H) / 100),
          fill: TourCore.color(n.fill, "#ffffff"),
          stroke: TourCore.color(n.color, "#1f2430"),
          "stroke-width": Math.max(2, H / 320),
          "stroke-linejoin": "round",
        }),
      );
      e.className = "dp-bubble";
      e.style.width = w + "%";
      e.style.height = h + "%";
      e.style.color = TourCore.color(n.color, "#1f2430");
    } else if (n.kind === "text") {
      e.className = "dp-note";
      e.style.color = TourCore.color(n.color, "#ffffff");
    } else return;
    texts.push({ index, el: e });
  });
  return { shapes, texts };
}

// ---- The step's card ----------------------------------------------------------------------

/** A card's body with its **bold** parts, each part a text node. */
export function rich(text: string): HTMLElement {
  const b = el("div", "dp-c-body");
  for (const p of TourCore.parseBold(text)) b.append(p.bold ? el("strong", "", p.text) : document.createTextNode(p.text));
  return b;
}

/** A card's body as plain words, the bold markers left out. */
export const plain = (text: string) => TourCore.parseBold(text).map((p) => p.text).join("");

/**
 * The parts of a step's card in order: for the compact bar Back, the count, the body (or the
 * title) and Next on one line; else the title, the body, the row of Back, the count and Next, and
 * the notch. `back`, `count` and `next` are the caller's own elements.
 */
export function stepCardKids(c: CardInfo, back: HTMLElement, count: HTMLElement, next: HTMLElement, compact: boolean): HTMLElement[] {
  if (compact) return [back, count, c.body ? rich(c.body) : el("div", "dp-c-body", c.title), next];
  const kids: HTMLElement[] = [];
  if (c.title) kids.push(el("div", "dp-c-title", c.title));
  if (c.body) kids.push(c.caption ? el("div", "dp-c-body", c.body) : rich(c.body));
  const footRow = el("div", "dp-c-foot");
  footRow.append(back, count, next);
  kids.push(footRow, el("span", "dp-notch"));
  return kids;
}

/** The card's classes: its kind ("guide", "compact" or "panel"), its palette, and whether it is a plain caption box. */
export function cardClassName(kind: "" | "guide" | "compact" | "panel", palette: string, caption: boolean): string {
  return "dp-card now" + (kind === "compact" ? " compact" : kind ? " " + palette : "") + (kind === "panel" ? " panel" : "") + (caption ? " caption" : "");
}

/**
 * The notch of a card placed at (x, y), w by h, on `side` of the box it keeps clear of: it points
 * at the picked spot when there is one, else at the middle of the box; hidden without a side or a box.
 */
export function placeNotch(card: HTMLElement, side: string, avoid: Avoid | null, aim: { x: number; y: number } | null, x: number, y: number, w: number, h: number): void {
  const notch = card.querySelector<HTMLElement>(".dp-notch");
  if (!notch) return;
  const dir = ({ bottom: "up", top: "down", right: "toleft", left: "toright" } as Record<string, string>)[side];
  notch.hidden = !dir || !avoid;
  if (dir && avoid) {
    const tx = aim ? aim.x : (avoid.x0 + avoid.x1) / 2;
    const ty = aim ? aim.y : (avoid.y0 + avoid.y1) / 2;
    notch.className = "dp-notch " + dir;
    if (dir === "up" || dir === "down") {
      notch.style.top = "";
      notch.style.left = Math.max(16, Math.min(w - 28, tx - x - 6)) + "px";
    } else {
      notch.style.left = "";
      notch.style.top = Math.max(14, Math.min(h - 26, ty - y - 6)) + "px";
    }
  }
}
