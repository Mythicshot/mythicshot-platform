// Each tool's style kept across page loads, as the desktop keeps it across captures (its prefs.styles,
// editor_ui.rs remember_style): in the browser's own storage for this site, styles only (never a
// picture, an item or anything of an image), read back only when every value is one the editor can
// take, and the page works the same without it (storage refused, full or cleared). Tested on its own
// (test/image-remember.test.ts).
import { SIZE_RANGE, WIDTH_RANGE, type FillMode, type HideAs, type Keep, type Style } from "../draw/model.ts";

export const STYLES_KEY = "image-editor:styles:v1";

/** The part of the browser's storage used: get and set a string. */
export type Store = { getItem(k: string): string | null; setItem(k: string, v: string): void };

/**
 * What is kept: each styled tool's whole style, the way Obfuscate hides, and (Plan 21) the way Erase and
 * Replace text fill their gap and which edge of the old text new text keeps (decision 7: remembered).
 */
export type Remembered = { styles: Record<string, Style>; hide: HideAs; fill: FillMode; keep: Keep };

const COLOUR = /^#[0-9a-f]{8}$/i;

function styleFrom(v: unknown): Style | null {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const s = v as Record<string, unknown>;
  const ok =
    typeof s.stroke === "string" &&
    COLOUR.test(s.stroke) &&
    (s.fill === null || (typeof s.fill === "string" && COLOUR.test(s.fill))) &&
    typeof s.width === "number" &&
    Number.isFinite(s.width) &&
    s.width >= WIDTH_RANGE.min &&
    s.width <= WIDTH_RANGE.max &&
    typeof s.size === "number" &&
    Number.isFinite(s.size) &&
    s.size >= SIZE_RANGE.min &&
    s.size <= SIZE_RANGE.max &&
    typeof s.shadow === "boolean";
  return ok ? { stroke: s.stroke as string, fill: s.fill as string | null, width: s.width as number, size: s.size as number, shadow: s.shadow as boolean } : null;
}

/**
 * The remembered styles over `start` (each tool's starting style): a tool takes its kept style only when
 * every value of it is valid, so a damaged or foreign entry leaves that tool as it starts.
 */
export function recall(store: Store | null, start: Record<string, Style>, hide: HideAs): Remembered {
  const out: Remembered = { styles: Object.fromEntries(Object.entries(start).map(([k, s]) => [k, { ...s }])), hide, fill: "lines", keep: "left" };
  let raw: string | null = null;
  try {
    raw = store?.getItem(STYLES_KEY) ?? null;
  } catch {
    return out;
  }
  if (raw === null || raw.length > 20_000) return out;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return out;
  }
  if (data === null || typeof data !== "object") return out;
  const d = data as { styles?: unknown; hide?: unknown; fill?: unknown; keep?: unknown };
  if (d.styles !== null && typeof d.styles === "object" && !Array.isArray(d.styles)) {
    for (const tool of Object.keys(out.styles)) {
      if (!Object.hasOwn(d.styles, tool)) continue;
      const s = styleFrom((d.styles as Record<string, unknown>)[tool]);
      if (s !== null) out.styles[tool] = s;
    }
  }
  if (d.hide === "pixelate" || d.hide === "blur") out.hide = d.hide;
  if (d.fill === "lines" || d.fill === "smooth") out.fill = d.fill;
  if (d.keep === "left" || d.keep === "centre" || d.keep === "right") out.keep = d.keep;
  return out;
}

/** Keeps the styles; a store that refuses (private browsing, full) changes nothing on the page. */
export function keep(store: Store | null, r: Remembered): void {
  try {
    store?.setItem(STYLES_KEY, JSON.stringify({ styles: r.styles, hide: r.hide, fill: r.fill, keep: r.keep }));
  } catch {
    // Remembered for this page only.
  }
}
