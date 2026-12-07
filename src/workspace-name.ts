// The workspace name rule (setup's own, 0.1.1): 1 to 80 characters once trimmed, with no
// character that is invisible or reorders text. Pure: no platform API, no database and no web
// framework, so setup (src/setup.ts), the admin's rename (src/admin-edit.ts) and the audit writer
// (src/audit.ts, which records a rename's before and after) all hold the one rule.

/** The longest workspace name there is; the Connections page cuts a longer one at this in its question. */
export const MAX_WORKSPACE_CHARS = 80;

// The controls, plus characters that are invisible or reorder text: the soft hyphen (U+00AD), the
// Arabic letter mark (U+061C), zero-width characters and marks (U+200B to U+200F), bidi embeddings
// and overrides (U+202A to U+202E), the word joiner and the invisible operators (U+2060 to U+2064),
// bidi isolates (U+2066 to U+2069), the line and paragraph separators, the variation selectors
// (U+FE00 to U+FE0F and U+E0100 to U+E01EF), the BOM, and a lone surrogate (half of a character,
// which no stored text and no audit row could hold as it was sent).
const HIDDEN_RANGES: readonly [number, number][] = [
  [0x0000, 0x001f],
  [0x007f, 0x009f],
  [0x00ad, 0x00ad],
  [0x061c, 0x061c],
  [0x200b, 0x200f],
  [0x2028, 0x2029],
  [0x202a, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x2069],
  [0xd800, 0xdfff],
  [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff],
  [0xe0100, 0xe01ef],
];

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

/**
 * A stored name that the rule refuses now (written by an older build, or before a character joined
 * HIDDEN_RANGES), in the one form the audit record can hold (rework B9): every hidden character taken
 * out, trimmed, cut to MAX_WORKSPACE_CHARS without splitting a character, trimmed again. Null when
 * nothing is left. A name the rule takes is returned as it is.
 */
export function workspaceNameForRecord(stored: string): string | null {
  if (parseWorkspaceName(stored) === stored) return stored;
  let kept = "";
  for (const ch of stored) if (!hiddenChar(ch)) kept += ch;
  let cut = "";
  for (const ch of kept.trim()) {
    if (cut.length + ch.length > MAX_WORKSPACE_CHARS) break;
    cut += ch;
  }
  const name = parseWorkspaceName(cut);
  return name !== null && name === cut.trim() ? name : null;
}

/** The trimmed workspace name, or null when it is not 1 to 80 characters of text without a hidden character. */
export function parseWorkspaceName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const name = v.trim();
  if (name.length < 1 || name.length > MAX_WORKSPACE_CHARS || hasHidden(name)) return null;
  return name;
}
