// The save dialog's Format row (card I3): PNG, or JPEG with a quality slider from 40 to 100 starting at
// 90, the desktop's Preferences › Output range and default. No import, so the page's document
// (src/dash/image-editor.ts, in the Worker's script) takes the range from here without the encoders.

export type Format = "png" | "jpg";
export const QUALITY = { min: 40, max: 100, start: 90 } as const;

/** The row's choice when the dialog opens: the image's own type, every time (never remembered). */
export const formatOf = (type: "png" | "jpg"): Format => type;

/** The slider's value as a whole quality within the range; anything unreadable is the start value. */
export function qualityOf(value: string): number {
  const n = Number(value);
  if (value.trim() === "" || !Number.isFinite(n)) return QUALITY.start;
  return Math.min(QUALITY.max, Math.max(QUALITY.min, Math.round(n)));
}
