// The web editor's model of a tour's draft (Plan 18, W1): the draft as GET /api/v1/tours/{id}/draft
// answers it, checked field by field before the page uses any of it, and the pure rules that turn
// an author's edit into the whole value of a field to send (src/editor/queue.ts sends it). Text is
// cleaned and capped by the manifest's own limits (src/manifest.ts) and links pass its own safeUrl,
// so the editor never sends what the server would refuse for those reasons. Nothing here touches
// the document.
import { LIMITS, safeUrl } from "../manifest.ts";

export type Point = { x: number; y: number };
export type Box = { x: number; y: number; w: number; h: number };
export type TextNote = { kind: "text"; x: number; y: number; text: string; size: number; color: string };
export type BubbleNote = { kind: "bubble"; x: number; y: number; w: number; h: number; tail: Point; text: string; size: number; color: string; fill: string };
export type Note = TextNote | BubbleNote;
export type Card = { title: string; body: string; next_label: string; anchor: "hotspot" | "point" | "none"; point: Point | null; placement: "auto" | "top" | "bottom" | "left" | "right" };
export type Link = { label: string; url: string };
export type Theme = { card_style: "dark" | "light" | "compact" | "auto"; accent: string; hotspot: "pulse" | "dot" | "none"; progress_bar: boolean; backdrop: string; spotlight_soft: boolean };
export type Settings = {
  spotlight_dim: number | null;
  theme: Theme;
  zoom: { enabled: boolean; percent: number };
  cover: { title: string; body: string; button: string; logo: "logo.png" | "logo.jpg" | null } | null;
  cta: Link | null;
  end: { text: string; primary: Link | null; secondary: Link | null; replay: boolean } | null;
  autoplay: { enabled: boolean; seconds: number };
};
export type Step = {
  id: string;
  width: number;
  height: number;
  /** The app's own address of the draft picture: always /api/v1/tours/<this tour>/steps/<this step>/image. */
  image: string;
  /** Which picture the step shows (card W3): the same for steps that share a file, new when it is replaced; undefined when the server does not say. */
  picture?: string;
  click: Point | null;
  /** The recording's own click, kept when the pulse is moved; undefined when the server does not say. */
  recorded_click?: Point | null;
  spotlight: Box | null;
  notes: Note[];
  card: Card | null;
  advance: "hotspot" | "anywhere";
  zoom: boolean | null;
};
export type Chapter = { id: string; title: string; steps: Step[] };
/** `logo_image` is the app's own address of the tour's draft logo (GET /api/v1/tours/<id>/logo), checked to be exactly that, or null. */
export type Draft = { revision: number; title: string; logo: "logo.png" | "logo.jpg" | null; logo_image: string | null; settings: Settings; chapters: Chapter[] };

const TOUR_ID = /^tour_[0-9a-f]{24}$/;
const STEP_ID = /^st_[0-9a-f]{24}$/;
const CHAPTER_ID = /^ch_[0-9a-f]{24}$/;
const COLOUR = /^#[0-9a-f]{6}$/;
const PICTURE_ID = /^[0-9a-f]{16}$/;

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isPct = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100;
const oneOf = <T extends string>(v: unknown, values: readonly T[]): v is T => typeof v === "string" && (values as readonly string[]).includes(v);
const isText = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max * 2;

function pointOf(v: unknown): Point | null | undefined {
  if (v === null) return null;
  if (!isObj(v) || !isPct(v.x) || !isPct(v.y)) return undefined;
  return { x: v.x, y: v.y };
}

function boxOf(v: unknown): Box | null | undefined {
  if (v === null) return null;
  if (!isObj(v) || !isPct(v.x) || !isPct(v.y) || !isPct(v.w) || !isPct(v.h)) return undefined;
  return { x: v.x, y: v.y, w: v.w, h: v.h };
}

function linkOf(v: unknown): Link | null | undefined {
  if (v === null) return null;
  if (!isObj(v) || !isText(v.label, LIMITS.buttonLabel) || typeof v.url !== "string" || safeUrl(v.url) === null) return undefined;
  return { label: v.label, url: v.url };
}

function noteOf(v: unknown): Note | undefined {
  if (!isObj(v) || !isPct(v.x) || !isPct(v.y) || !isText(v.text, LIMITS.noteText) || typeof v.size !== "number" || typeof v.color !== "string" || !COLOUR.test(v.color)) return undefined;
  if (v.kind === "text") return { kind: "text", x: v.x, y: v.y, text: v.text, size: v.size, color: v.color };
  if (v.kind !== "bubble" || !isPct(v.w) || !isPct(v.h) || typeof v.fill !== "string" || !COLOUR.test(v.fill)) return undefined;
  const tail = pointOf(v.tail);
  if (!tail) return undefined;
  return { kind: "bubble", x: v.x, y: v.y, w: v.w, h: v.h, tail, text: v.text, size: v.size, color: v.color, fill: v.fill };
}

function cardOf(v: unknown): Card | null | undefined {
  if (v === null) return null;
  if (!isObj(v) || !isText(v.title, LIMITS.cardTitle) || !isText(v.body, LIMITS.cardBody) || !isText(v.next_label, LIMITS.nextLabel)) return undefined;
  if (!oneOf(v.anchor, ["hotspot", "point", "none"] as const) || !oneOf(v.placement, ["auto", "top", "bottom", "left", "right"] as const)) return undefined;
  const point = pointOf(v.point);
  if (point === undefined) return undefined;
  return { title: v.title, body: v.body, next_label: v.next_label, anchor: v.anchor, point, placement: v.placement };
}

/** One step of the answer for `tourId`, or undefined when any field is not of the API's shape. */
function stepOf(tourId: string, v: unknown): Step | undefined {
  if (!isObj(v) || typeof v.id !== "string" || !STEP_ID.test(v.id)) return undefined;
  if (typeof v.width !== "number" || typeof v.height !== "number" || !(v.width > 0) || !(v.height > 0)) return undefined;
  // The picture's address is made here from the two ids, and the answer's must be exactly it.
  const image = `/api/v1/tours/${tourId}/steps/${v.id}/image`;
  if (v.image !== image) return undefined;
  const click = pointOf(v.click);
  const spotlight = boxOf(v.spotlight);
  const card = cardOf(v.card);
  if (click === undefined || spotlight === undefined || card === undefined || !Array.isArray(v.notes)) return undefined;
  const notes: Note[] = [];
  for (const n of v.notes) {
    const note = noteOf(n);
    if (note === undefined) return undefined;
    notes.push(note);
  }
  if (!oneOf(v.advance, ["hotspot", "anywhere"] as const) || !(v.zoom === null || typeof v.zoom === "boolean")) return undefined;
  const step: Step = { id: v.id, width: v.width, height: v.height, image, click, spotlight, notes, card, advance: v.advance, zoom: v.zoom };
  if (typeof v.picture === "string" && PICTURE_ID.test(v.picture)) step.picture = v.picture;
  // The recording's own click, when the server gives it (an absent field: not known).
  if (Object.hasOwn(v, "recorded_click")) {
    const rec = pointOf(v.recorded_click);
    if (rec !== undefined) step.recorded_click = rec;
  }
  return step;
}

function settingsOf(v: unknown): Settings | undefined {
  if (!isObj(v)) return undefined;
  const t = v.theme;
  if (!isObj(t) || !oneOf(t.card_style, ["dark", "light", "compact", "auto"] as const) || typeof t.accent !== "string" || !COLOUR.test(t.accent)) return undefined;
  if (!oneOf(t.hotspot, ["pulse", "dot", "none"] as const) || typeof t.progress_bar !== "boolean" || typeof t.spotlight_soft !== "boolean") return undefined;
  if (typeof t.backdrop !== "string" || !(t.backdrop === "auto" || COLOUR.test(t.backdrop))) return undefined;
  const z = v.zoom;
  const a = v.autoplay;
  if (!isObj(z) || typeof z.enabled !== "boolean" || typeof z.percent !== "number" || !isObj(a) || typeof a.enabled !== "boolean" || typeof a.seconds !== "number") return undefined;
  if (!(v.spotlight_dim === null || (typeof v.spotlight_dim === "number" && Number.isInteger(v.spotlight_dim)))) return undefined;
  let cover: Settings["cover"] = null;
  if (v.cover !== null) {
    const c = v.cover;
    if (!isObj(c) || !isText(c.title, LIMITS.coverTitle) || !isText(c.body, LIMITS.coverBody) || !isText(c.button, LIMITS.coverButton) || !(c.logo === null || oneOf(c.logo, ["logo.png", "logo.jpg"] as const))) return undefined;
    cover = { title: c.title, body: c.body, button: c.button, logo: c.logo };
  }
  const cta = linkOf(v.cta);
  if (cta === undefined) return undefined;
  let end: Settings["end"] = null;
  if (v.end !== null) {
    const e = v.end;
    if (!isObj(e) || !isText(e.text, LIMITS.endText) || typeof e.replay !== "boolean") return undefined;
    const primary = linkOf(e.primary);
    const secondary = linkOf(e.secondary);
    if (primary === undefined || secondary === undefined) return undefined;
    end = { text: e.text, primary, secondary, replay: e.replay };
  }
  return {
    spotlight_dim: v.spotlight_dim as number | null,
    theme: { card_style: t.card_style, accent: t.accent, hotspot: t.hotspot, progress_bar: t.progress_bar, backdrop: t.backdrop, spotlight_soft: t.spotlight_soft },
    zoom: { enabled: z.enabled, percent: z.percent },
    cover,
    cta,
    end,
    autoplay: { enabled: a.enabled, seconds: a.seconds },
  };
}

/** The draft as GET /api/v1/tours/{tourId}/draft answered it, or null when it is not of the API's shape. */
export function draftOf(tourId: string, v: unknown): Draft | null {
  if (!TOUR_ID.test(tourId) || !isObj(v)) return null;
  if (typeof v.revision !== "number" || !Number.isSafeInteger(v.revision) || v.revision < 0 || !isText(v.title, LIMITS.title)) return null;
  if (!(v.logo === null || oneOf(v.logo, ["logo.png", "logo.jpg"] as const))) return null;
  const settings = settingsOf(v.settings);
  if (settings === undefined || !Array.isArray(v.chapters)) return null;
  const chapters: Chapter[] = [];
  for (const c of v.chapters) {
    if (!isObj(c) || typeof c.id !== "string" || !CHAPTER_ID.test(c.id) || !isText(c.title, LIMITS.title) || !Array.isArray(c.steps)) return null;
    const steps: Step[] = [];
    for (const s of c.steps) {
      const step = stepOf(tourId, s);
      if (step === undefined) return null;
      steps.push(step);
    }
    chapters.push({ id: c.id, title: c.title, steps });
  }
  // The logo's address is made here from the tour's id, and the answer's must be exactly it (absent: none).
  const logoImage = `/api/v1/tours/${tourId}/logo`;
  const li = Object.hasOwn(v, "logo_image") ? v.logo_image : null;
  if (!(li === null || li === logoImage)) return null;
  return { revision: v.revision, title: v.title, logo: v.logo, logo_image: li === null ? null : logoImage, settings, chapters };
}

// ---- Text ----

/** Control and format characters, lone surrogates, line and paragraph separators: never sent (the server refuses them). */
const FORBIDDEN = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Cf}\p{Cs}\u2028\u2029]/gu;

/** The first `max` code points of `s`. */
function capped(s: string, max: number): string {
  const cps = Array.from(s);
  return cps.length > max ? cps.slice(0, max).join("") : s;
}

/** One line as typed: line breaks become spaces, what the server refuses goes, and at most `max` characters. */
export function oneLine(s: string, max: number): string {
  return capped(s.replace(/\r\n|\r|\n/g, " ").replace(FORBIDDEN, ""), max);
}

/** Text that may hold line breaks: kept, as line feeds, the rest as oneLine. */
export function multiLine(s: string, max: number): string {
  return capped(s.replace(/\r\n|\r/g, "\n").replace(FORBIDDEN, ""), max);
}

// ---- Edits of a step ----

/** A card for a step that has none, as the server would make one: Next, the hotspot when there is a click, else nothing. */
export function newCard(click: Point | null): Card {
  return { title: "", body: "", next_label: "Next", anchor: click === null ? "none" : "hotspot", point: null, placement: "auto" };
}

/**
 * The step's card with `change` applied, whole and valid for the step's click: null when it has
 * neither a title nor a body (a card needs one), the point only while the card points at a spot,
 * the hotspot only while the step has a click, and the label "Next" when it is left empty.
 */
export function cardWith(current: Card | null, click: Point | null, change: Partial<Card>): Card | null {
  const c: Card = { ...(current ?? newCard(click)), ...change };
  c.title = oneLine(c.title, LIMITS.cardTitle);
  c.body = multiLine(c.body, LIMITS.cardBody);
  c.next_label = oneLine(c.next_label, LIMITS.nextLabel);
  if (c.next_label.trim() === "") c.next_label = "Next";
  if (c.anchor === "hotspot" && click === null) c.anchor = "none";
  if (c.anchor === "point" && c.point === null) c.point = click ?? { x: 50, y: 50 };
  if (c.anchor !== "point") c.point = null;
  if (c.title.trim() === "" && c.body.trim() === "") return null;
  return c;
}

/** The pulse's choice in the panel: where the recording clicked, while the click is that one; else a spot picked. */
export function pulseChoice(step: Step): "recorded" | "picked" {
  const rec = step.recorded_click;
  if (rec === undefined || rec === null || step.click === null) return "picked";
  return samePoint(rec, step.click) ? "recorded" : "picked";
}

export const samePoint = (a: Point | null, b: Point | null) => (a === null || b === null ? a === b : Math.abs(a.x - b.x) < 1e-9 && Math.abs(a.y - b.y) < 1e-9);

/** A value kept inside 0 to 100, rounded to two decimals as the recorder writes percentages. */
export function clampPct(v: number): number {
  return Math.round(Math.min(100, Math.max(0, v)) * 100) / 100;
}

/** A point moved by (dx, dy) percent, kept on the picture. */
export function movePoint(p: Point, dx: number, dy: number): Point {
  return { x: clampPct(p.x + dx), y: clampPct(p.y + dy) };
}

/** The smallest a spotlight may be, in percent of each side. */
export const MIN_BOX = 2;

/** A box moved by (dx, dy) percent, kept whole on the picture. */
export function moveBox(b: Box, dx: number, dy: number): Box {
  return { ...b, x: clampPct(Math.min(100 - b.w, Math.max(0, b.x + dx))), y: clampPct(Math.min(100 - b.h, Math.max(0, b.y + dy))) };
}

/** A box resized by (dw, dh) percent from its top left corner, at least MIN_BOX and ending on the picture. */
export function resizeBox(b: Box, dw: number, dh: number): Box {
  return { ...b, w: clampPct(Math.min(100 - b.x, Math.max(MIN_BOX, b.w + dw))), h: clampPct(Math.min(100 - b.y, Math.max(MIN_BOX, b.h + dh))) };
}

/** A new spotlight in the middle of the picture, or around the click when there is one. */
export function newSpotlight(click: Point | null): Box {
  const w = 30;
  const h = 20;
  const cx = click?.x ?? 50;
  const cy = click?.y ?? 50;
  return { x: clampPct(Math.min(100 - w, Math.max(0, cx - w / 2))), y: clampPct(Math.min(100 - h, Math.max(0, cy - h / 2))), w, h };
}

/** A note moved by (dx, dy) percent: a bubble's tail moves with it. */
export function moveNote(n: Note, dx: number, dy: number): Note {
  if (n.kind === "text") return { ...n, ...movePoint(n, dx, dy) };
  const box = moveBox(n, dx, dy);
  const mx = box.x - n.x;
  const my = box.y - n.y;
  return { ...n, x: box.x, y: box.y, tail: movePoint(n.tail, mx, my) };
}

/** A note's text as typed, cleaned and capped; empty means the note goes. */
export function noteText(s: string): string {
  return multiLine(s, LIMITS.noteText);
}

/** A new note at the middle of the picture: white text, or a white bubble with dark text and its tail below it. */
export function newNote(kind: "text" | "bubble", text: string): Note {
  if (kind === "text") return { kind, x: 40, y: 45, text, size: 4, color: "#ffffff" };
  return { kind, x: 35, y: 35, w: 30, h: 14, tail: { x: 50, y: 60 }, text, size: 3, color: "#1f2430", fill: "#ffffff" };
}

// ---- The list of steps ----

/** The ids with the one at `from` moved to `to`. */
export function moved<T>(list: readonly T[], from: number, to: number): T[] {
  const out = list.slice();
  if (from < 0 || from >= out.length || to < 0 || to >= out.length || from === to) return out;
  const [x] = out.splice(from, 1);
  out.splice(to, 0, x);
  return out;
}

/** The place a dragged item lands, from the pointer's x and the middles of the items, in order. */
export function dropIndex(middles: readonly number[], x: number, from: number): number {
  let to = 0;
  for (let i = 0; i < middles.length; i++) if (i !== from && x > middles[i]) to++;
  return to;
}

// ---- The tour's settings ----

/** The always-on button from its two fields: null for both empty, the link when both are good, else undefined (not sent). */
export function ctaFrom(label: string, url: string): Link | null | undefined {
  const l = oneLine(label, LIMITS.buttonLabel).trim();
  const u = url.trim();
  if (l === "" && (u === "" || u === "https://")) return null;
  const good = safeUrl(u);
  if (l === "" || good === null) return undefined;
  return { label: l, url: good };
}

/** A colour typed as a code, as the server keeps it (lowercase #rrggbb), or null. */
export function colourOf(s: string): string | null {
  const t = s.trim().toLowerCase();
  return COLOUR.test(t) ? t : null;
}

/** A whole number from a range input, kept within the server's bounds. */
export function within(v: number, lo: number, hi: number): number {
  return Math.round(Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo)));
}

/** A cover card for a tour that has none: its title (cut to the cover's limit) and the tour's own logo. */
export function newCover(title: string, logo: Draft["logo"]): NonNullable<Settings["cover"]> {
  const t = oneLine(title, LIMITS.coverTitle).trim();
  return { title: t === "" ? "Start" : t, body: "", button: "Start", logo };
}

/** The end card with its text and Replay set, keeping its links. */
export function endWith(end: Settings["end"], change: { text?: string; replay?: boolean }): NonNullable<Settings["end"]> {
  const base = end ?? { text: "", primary: null, secondary: null, replay: false };
  return { ...base, ...(change.text !== undefined ? { text: multiLine(change.text, LIMITS.endText) } : {}), ...(change.replay !== undefined ? { replay: change.replay } : {}) };
}

/** Every step of the tour in order, with its chapter and its place. */
export function allSteps(d: Draft): { chapter: Chapter; step: Step; at: number }[] {
  const out: { chapter: Chapter; step: Step; at: number }[] = [];
  for (const chapter of d.chapters) chapter.steps.forEach((step, at) => out.push({ chapter, step, at }));
  return out;
}

// ---- The draft as the save queue sees it ----

/** The fields of a step the queue tracks, by name. */
export const STEP_FIELDS = ["click", "spotlight", "notes", "card", "advance", "zoom"] as const;
export const SETTINGS_FIELDS = ["spotlight_dim", "theme", "zoom", "cover", "cta", "end", "autoplay"] as const;

/**
 * The draft as src/editor/queue.ts compares it: every field's value by key (a copy, so the page
 * changing its own draft in place never changes what the server was last seen to have), and the
 * steps and chapters it has.
 */
export function snapshotOf(d: Draft): { revision: number; values: Map<string, unknown>; steps: Set<string>; chapters: Set<string> } {
  d = JSON.parse(JSON.stringify(d)) as Draft;
  const values = new Map<string, unknown>();
  const steps = new Set<string>();
  const chapters = new Set<string>();
  for (const f of SETTINGS_FIELDS) values.set(`settings.${f}`, d.settings[f]);
  for (const c of d.chapters) {
    chapters.add(c.id);
    values.set(`steps:${c.id}`, c.steps.map((s) => s.id));
    for (const st of c.steps) {
      steps.add(st.id);
      for (const f of STEP_FIELDS) values.set(`step:${st.id}.${f}`, st[f]);
    }
  }
  return { revision: d.revision, values, steps, chapters };
}

const MERGED_STEP = ["card"];
const MERGED_SETTINGS = ["theme", "zoom", "cover", "end", "autoplay"];
/** The value a field takes, as a copy: the draft never holds an object a write holds. */
const mergeInto = (merged: readonly string[], key: string, cur: unknown, v: unknown): unknown => {
  const val = v === undefined ? v : JSON.parse(JSON.stringify(v));
  return merged.includes(key) && isObj(cur) && isObj(val) ? { ...cur, ...val } : val;
};

/** A write the queue kept, applied to a draft read again, as the server will apply it: the draft changed in place. */
export function applyWrite(d: Draft, w: { target: { kind: string; stepId?: string; chapterId?: string }; body: Record<string, unknown> }): void {
  if (w.target.kind === "settings") {
    const s = d.settings as Record<string, unknown>;
    for (const k of Object.keys(w.body)) s[k] = mergeInto(MERGED_SETTINGS, k, s[k], w.body[k]);
    return;
  }
  if (w.target.kind === "steps") {
    const ch = d.chapters.find((c) => c.id === w.target.chapterId);
    const ids = Array.isArray(w.body.steps) ? (w.body.steps as string[]) : null;
    if (!ch || ids === null) return;
    const byId = new Map(ch.steps.map((s) => [s.id, s]));
    ch.steps = ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
    return;
  }
  for (const c of d.chapters) {
    const st = c.steps.find((s) => s.id === w.target.stepId) as Record<string, unknown> | undefined;
    if (!st) continue;
    for (const k of Object.keys(w.body)) st[k] = mergeInto(MERGED_STEP, k, st[k], w.body[k]);
  }
}

/** The step's number in the whole tour, from 1, or 0 when it is not there. */
export function stepNumber(d: Draft, stepId: string): number {
  return allSteps(d).findIndex((s) => s.step.id === stepId) + 1;
}

// ---- Limits, counted as the server counts them ----

export { LIMITS, safeUrl };

/** Characters as the server counts them: Unicode code points. */
export function codePoints(s: string): number {
  return Array.from(s).length;
}

/** Whether a field's new text is within its limit (the server's, counted as it counts). */
export function fits(s: string, max: number): boolean {
  return codePoints(s) <= max;
}
