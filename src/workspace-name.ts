// The workspace name rule (setup's own, 0.1.1): 1 to 80 characters once trimmed, with no
// character that is invisible or reorders text. Pure: no platform API, no database and no web
// framework, so setup (src/setup.ts), the admin's rename (src/admin-edit.ts) and the audit writer
// (src/audit.ts, which records a rename's before and after) all hold the one rule.

/** The longest workspace name there is; the Connections page cuts a longer one at this in its question. */
export const MAX_WORKSPACE_CHARS = 80;

// The controls, plus characters that are invisible or reorder text: the soft hyphen (U+00AD), the
// Arabic letter mark (U+061C), zero-width characters and marks (U+200B to U+200F), bidi embeddings
// and overrides (U+202A to U+202E), the word joiner and the invisible operators (U+2060 to U+2064),
// bidi isolates (U+2066 to U+2069), the line and paragraph separators, the BOM, and a lone surrogate
// (half of a character, which no stored text and no audit row could hold as it was sent). The
// variation selectors are text: an ordinary emoji is written with one.
// Also (rework round 3, F7) characters that show as nothing: the combining grapheme joiner (U+034F), the
// Hangul fillers (U+115F, U+1160, U+3164, U+FFA0) and the Mongolian vowel separator (U+180E). The tag
// characters (U+E0000 to U+E007F) are text: the flags of England, Scotland and Wales are written with them
// (rework round 4, H7). The Admin page's own check (src/dash/admin-workspace.ts, nameHidden) refuses the
// same set.
const HIDDEN_RANGES: readonly [number, number][] = [
  [0x0000, 0x001f],
  [0x007f, 0x009f],
  [0x00ad, 0x00ad],
  [0x034f, 0x034f],
  [0x061c, 0x061c],
  [0x115f, 0x1160],
  [0x180e, 0x180e],
  [0x200b, 0x200f],
  [0x2028, 0x2029],
  [0x202a, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x2069],
  [0x3164, 0x3164],
  [0xd800, 0xdfff],
  [0xfeff, 0xfeff],
  [0xffa0, 0xffa0],
];

/** Every code point HIDDEN_RANGES names, as ranges, for the test that holds the Admin page's own check to the same set. */
export const HIDDEN_CODE_POINTS: readonly (readonly [number, number])[] = HIDDEN_RANGES;

/** True for one character (a code point, or a lone surrogate) from HIDDEN_RANGES. */
function hiddenChar(ch: string): boolean {
  const c = ch.codePointAt(0) as number;
  for (const [lo, hi] of HIDDEN_RANGES) if (c >= lo && c <= hi) return true;
  return false;
}

/** True when the string holds any character from HIDDEN_RANGES. */
export function hasHidden(s: string): boolean {
  for (const ch of s) if (hiddenChar(ch)) return true;
  return false;
}

/** The most characters of an old name the audit record holds (rework round 4, H6): twice a name's longest, so an older build's name is kept whole. */
export const OLD_NAME_RECORD_CHARS = 2 * MAX_WORKSPACE_CHARS;

/**
 * An old workspace name as the audit record holds it (rework round 4, H6): its hidden characters taken out
 * and trimmed, and whole up to OLD_NAME_RECORD_CHARS (only a longer one is cut, without splitting a
 * character); null when nothing is left. True to the name: nothing else is changed.
 */
export function oldNameForRecord(stored: string): string | null {
  const kept = withoutHidden(stored).trim();
  if (kept === "") return null;
  let cut = "";
  for (const ch of kept) {
    if (cut.length + ch.length > OLD_NAME_RECORD_CHARS) break;
    cut += ch;
  }
  return cut.trim();
}

/** True for a value oldNameForRecord can give: text of 1 to OLD_NAME_RECORD_CHARS code units, trimmed, with no hidden character. */
export function oldNameShapeOk(v: unknown): boolean {
  return typeof v === "string" && v.length >= 1 && v.length <= OLD_NAME_RECORD_CHARS && v === v.trim() && !hasHidden(v);
}

/** The stored name with every hidden character taken out, and nothing else changed (rework round 3, F7). */
export function withoutHidden(stored: string): string {
  let kept = "";
  for (const ch of stored) if (!hiddenChar(ch)) kept += ch;
  return kept;
}


/** The trimmed workspace name, or null when it is not 1 to 80 characters of text without a hidden character. */
export function parseWorkspaceName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const name = v.trim();
  if (name.length < 1 || name.length > MAX_WORKSPACE_CHARS || hasHidden(name)) return null;
  return name;
}
