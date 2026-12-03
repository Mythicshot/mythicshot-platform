// The workspace name rule (setup's own, 0.1.1): 1 to 80 characters once trimmed, with no
// character that is invisible or reorders text. Pure: no platform API, no database and no web
// framework, so setup (src/setup.ts), the admin's rename (src/admin-edit.ts) and the audit writer
// (src/audit.ts, which records a rename's before and after) all hold the one rule.

/** The longest workspace name there is; the Connections page cuts a longer one at this in its question. */
export const MAX_WORKSPACE_CHARS = 80;

// The controls, plus characters that are invisible or reorder text: zero-width
// characters and marks (U+200B to U+200F), bidi embeddings and overrides (U+202A to
// U+202E), bidi isolates (U+2066 to U+2069), the line and paragraph separators and the BOM.
const HIDDEN_RANGES: readonly [number, number][] = [
  [0x0000, 0x001f],
  [0x007f, 0x009f],
  [0x200b, 0x200f],
  [0x2028, 0x2029],
  [0x202a, 0x202e],
  [0x2066, 0x2069],
  [0xfeff, 0xfeff],
];

/** True when the string holds any character from HIDDEN_RANGES. */
export function hasHidden(s: string): boolean {
  for (const ch of s) {
    const c = ch.codePointAt(0) as number;
    for (const [lo, hi] of HIDDEN_RANGES) if (c >= lo && c <= hi) return true;
  }
  return false;
}

/** The trimmed workspace name, or null when it is not 1 to 80 characters of text without a hidden character. */
export function parseWorkspaceName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const name = v.trim();
  if (name.length < 1 || name.length > MAX_WORKSPACE_CHARS || hasHidden(name)) return null;
  return name;
}
