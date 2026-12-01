// The tour editor script's words (src/editor/main.ts and view.ts), with no code that touches the
// document, so the tests that pin them read them without a browser. Each is marked with where it
// comes from: `mockup` verbatim from the approved mockup, `player` the hosted player's own, an
// existing page's, or NEW for the owner's yes.

export const TEXT = {
  // mockup: the state line while a change is on its way to the draft.
  saving: "Unsaved changes · your draft is kept as you go",
  // The Settings page's (src/dash/settings.ts).
  saved: "Saved.",
  // NEW: a save that got no answer (or the server asked to wait), tried again by itself.
  retrying: "Not saved yet. Trying again…",
  // NEW: the server asked to wait a while (429): when saving goes on, as this computer's clock shows it ("… at 14:05.").
  waitBefore: "Not saved yet. Saving goes on at ",
  waitAfter: ".",
  // NEW: after the gone or the subscription-ended sentence, when changes were still waiting.
  lastLost: " Your last changes were not saved.",
  // NEW: after the conflict line, when the step being edited was removed elsewhere (" Step 3 was removed somewhere else.").
  removedBefore: " Step ",
  removedAfter: " was removed somewhere else.",
  // NEW: after a new sign-in elsewhere as another account or workspace: nothing is saved here, nothing is lost from the screen.
  otherAccount: "You signed in as another account, so these changes cannot be saved here. They are still on this page.",
  // NEW: the saves stopped after several failures; the button tries again.
  notSaved: "Not saved. Your changes are still on this page.",
  // NEW: the button beside it.
  tryAgain: "Try again",
  // NEW: the session ended; the link opens the sign-in page in a new tab, and saving goes on when the person is back.
  signedOut: "You are signed out. Your changes are still on this page.",
  // The sign-in page's own word (src/signin/page.ts), as the link to it.
  signIn: "Sign in",
  // NEW: the site's terms wait for the account's agreement; the link opens them in a new tab.
  terms: "The site's terms changed. Agree to them to keep saving; your changes are still on this page.",
  // The Account page's link to the terms.
  readThem: "Read them",
  // The Tours page's (src/dash/tours.ts).
  published: "Published",
  publishing: "Publishing…",
  emptyTour: "This tour has no steps, so it cannot be published.",
  // NEW: the tour is not there (404), when the page opens or when a change is saved.
  gone: "This tour does not exist any more.",
  // Billing's notice (src/dash/billing.ts): a change refused for a read-only workspace.
  ended: "Your subscription has ended.",
  // player: what shows where a step's picture could not be loaded.
  missing: "This step's picture could not be loaded.",
  // mockup: "Step 2 of 6" under the picture, and the strip's tags.
  step: "Step ",
  of: " of ",
  cardTag: "card",
  textTag: "T",
  endTag: " · end",
  // player: the card's count, its Back mark and its button's default label.
  count: " of ",
  back: "‹",
  next: "Next",
  // mockup: the names of the parts over the picture.
  card: "Card",
  pulse: "Pulse",
  spotlight: "Spotlight",
  spot: "A spot I pick",
  text: "Text",
  bubble: "Bubble",
  label: "Label",
  // NEW: the name of the card's title as it is typed on.
  title: "Title",
  // NEW: Duplicate on a tour that has as many steps as a tour can publish.
  tooManySteps: "A tour has at most 400 steps, so this step cannot be copied.",
} as const;

/**
 * The Publish dialog's list of changes, from GET /api/v1/tours/{id}/changes (src/draft-view.ts):
 * `mockup` the mockup's own phrases, the step count and "Not published" the Tours page's, and the
 * rest NEW, in the mockup's style ("3 steps: text changed", "Tour: accent colour, end card").
 */
export const CHANGES = {
  // The Tours page's (src/dash/tours.ts): a count of steps, and a tour never published.
  oneStep: "1 step",
  steps: " steps",
  notPublished: "Not published",
  // mockup
  text: ": text changed",
  // mockup: "1 step: picture changed (212 KB)", the size the server's own way (sizeText).
  picture: ": picture changed",
  sizeBefore: " (",
  sizeAfter: ")",
  tour: "Tour: ",
  comma: ", ",
  // NEW, in the mockup's style.
  card: ": card changed",
  pulse: ": pulse moved",
  spotlight: ": spotlight changed",
  notes: ": notes added, removed, moved or restyled",
  settings: ": Zoom to the spotlight or Continue on a click anywhere changed",
  added: " added",
  removed: " removed",
  order: "Steps: order changed",
  chapters: "Chapters: names changed",
  // NEW: a published tour whose draft changes nothing (Publish is off then).
  nothing: "Nothing has changed since the last publish.",
} as const;

/** NEW: what an undo or a redo did, in the message line (which a screen reader hears): "Undone: Card on step 2." */
export const UNDO = {
  undone: "Undone: ",
  redone: "Redone: ",
  end: ".",
  // The name of a chapter's order in it.
  order: "Order of the steps",
  // Once, when the history was cut by something other than the author's own removal (a change elsewhere, a refused change, a copy).
  cut: "Earlier changes can no longer be undone.",
} as const;

/** NEW: what the page says when Duplicate's answer was lost and the draft was read again: "The copy of step 3 was made." */
export const DUPLICATE = {
  before: "The copy of step ",
  made: " was made.",
  notMade: " was not made. Try again.",
  // NEW: Duplicate refused for the workspace's storage allowance (the page's own words, never the API's detail).
  noRoom: "Your workspace's storage has no room for a copy of this step. Delete something you no longer need, then try again.",
} as const;

/** The picture tools (card W3): `mockup` verbatim from the approved mockup, the rest NEW for the owner's yes. */
export const PICTURE = {
  // NEW: the hint over the picture for each tool of the Draw group, in the mockup's style; the Obfuscate one is the mockup's own.
  hintArrow: "Drag from where the arrow starts to what it points at. Enter to apply, Esc to cancel.",
  hintRect: "Drag to draw a rectangle. Enter to apply, Esc to cancel.",
  hintHighlight: "Drag over what should stand out. Enter to apply, Esc to cancel.",
  // mockup
  hintHide: "Drag over what should be hidden. Enter to apply, Esc to cancel.",
  hintCrop: "Drag over the part to keep. Enter to apply, Esc to cancel.",
  // NEW: the line under a crop: what it removes from the step ("Cropping removes the pulse and 2 notes."), and the card's spot held to the edge.
  removes: "Cropping removes ",
  lostPulse: "the pulse",
  lostSpotlight: "the spotlight",
  oneNote: "1 note",
  notes: " notes",
  end: ".",
  movesCard: "The card's spot moves to the edge of the picture.",
  // NEW: after a change that hid part of a picture other steps show too ("The same picture on steps 4 and 6 was changed too.").
  sharedOne: "The same picture on step ",
  sharedMany: "The same picture on steps ",
  sharedAfterOne: " was changed too.",
  sharedAfterMany: " was changed too.",
  // NEW: what the page says while it works and when it is done.
  making: "Making the new picture…",
  done: "The new picture is in your draft. This cannot be undone; visitors see it once you publish.",
  added: "The new step is in your draft. Visitors see it once you publish.",
  // NEW: a file the author chose that cannot be used, said before anything is sent.
  fileTooBig: "This file is over 2 MB. Choose a PNG or JPG of up to 2 MB.",
  notPicture: "This file is not a PNG or JPG picture.",
  tooWide: "This picture is more than 4096 pixels wide or high.",
  unreadable: "This picture could not be read.",
  // NEW: answers of the picture routes the page words itself (never the API's detail).
  tooBig: "The new picture would be over 2 MB, even as a JPG, so it was not saved.",
  noRoom: "Your workspace's storage has no room for this picture. Delete something you no longer need, then try again.",
  tooManySteps: "A tour has at most 400 steps, so no step can be added.",
  upgrade: "This site cannot hide part of a picture until it is updated. Try again later.",
  refused: "The picture could not be saved.",
  unsure: "No answer came, so the tour was loaded again. Look at the picture to see whether it changed.",
  // NEW: the parts a conflict names ("the picture of step 3", "the new step").
  part: "the picture of step ",
  newStep: "the new step",
  // NEW (review of W3): under a crop of a picture other steps show too.
  sharedCrop: "Other steps that show this picture may lose marks outside the crop.",
  // NEW (review of W3): a drawing whose step or picture changed while it waited for the saves.
  stale: "The picture of this step changed while your drawing waited, so it was not applied. Draw again on the picture as it is now.",
} as const;

/** NEW: the browser kept Preview from opening its tab. */
export const PREVIEW = {
  blocked: "Your browser blocked the preview's tab. Allow pop-ups for this site, then try again.",
  // NEW: after "Not saved. …" when the saves held and the preview's tab was closed.
  notOpened: "The preview was not opened.",
} as const;

/** The tour settings the list names, by the server's names: "accent colour" and "end card" the mockup's own, the rest NEW, the Tour tab's labels in the same style. */
export const SETTING_NAMES: Readonly<Record<string, string>> = {
  spotlight_dim: "darken",
  "theme.card_style": "card style",
  "theme.accent": "accent colour",
  "theme.hotspot": "hotspot",
  "theme.backdrop": "backdrop",
  "theme.progress_bar": "progress bar",
  "theme.spotlight_soft": "soft edge",
  zoom: "zoom",
  cover: "cover card",
  cta: "always-on button",
  end: "end card",
  autoplay: "autoplay",
};

const STEP_KINDS = ["text", "picture", "card", "pulse", "spotlight", "notes", "settings"] as const;

/** "1.2 MB", "212 KB": sizes as the server writes them (formatBytes, src/usage.ts; test/editor-picture.test.ts holds the two equal). */
export function sizeText(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0 bytes";
  if (n < 1024) return n === 1 ? "1 byte" : `${n} bytes`;
  const units = ["KB", "MB", "GB"];
  let value = n;
  for (let i = 0; i < units.length; i++) {
    value /= 1024;
    const rounded = Math.round(value * 10) / 10;
    if (rounded < 1024 || i === units.length - 1) return `${rounded} ${units[i]}`;
  }
  return `${n} bytes`;
}

/**
 * The list's lines for an answer of GET /api/v1/tours/{id}/changes, or null when the answer is not
 * of its shape: "Not published" for a tour never published; else one line per kind of step change
 * ("3 steps: text changed", "1 step: picture changed (212 KB)"), the steps added and removed ("1 step
 * removed"), the order, the chapters' names, and the tour's settings on one line ("Tour: accent
 * colour, end card"). None for a published tour with nothing changed.
 */
export function changesText(data: unknown): string[] | null {
  const o = data !== null && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
  const steps = o !== null && o.steps !== null && typeof o.steps === "object" ? (o.steps as Record<string, unknown>) : null;
  if (o === null || typeof o.published !== "boolean" || steps === null || !Array.isArray(o.tour)) return null;
  if (!o.published) return [CHANGES.notPublished];
  const count = (n: number) => (n === 1 ? CHANGES.oneStep : n + CHANGES.steps);
  const n = (k: string) => (typeof steps[k] === "number" && Number.isSafeInteger(steps[k]) && (steps[k] as number) > 0 ? (steps[k] as number) : 0);
  const out: string[] = [];
  const bytes = typeof o.picture_bytes === "number" && Number.isSafeInteger(o.picture_bytes) && o.picture_bytes > 0 ? o.picture_bytes : 0;
  for (const k of STEP_KINDS) {
    if (n(k) === 0) continue;
    out.push(count(n(k)) + CHANGES[k] + (k === "picture" && bytes > 0 ? CHANGES.sizeBefore + sizeText(bytes) + CHANGES.sizeAfter : ""));
  }
  if (n("added") > 0) out.push(count(n("added")) + CHANGES.added);
  if (n("removed") > 0) out.push(count(n("removed")) + CHANGES.removed);
  if (o.order === true) out.push(CHANGES.order);
  if (o.chapters === true) out.push(CHANGES.chapters);
  const names = (o.tour as unknown[]).flatMap((t) => (typeof t === "string" && Object.hasOwn(SETTING_NAMES, t) ? [SETTING_NAMES[t]] : []));
  if (names.length > 0) out.push(CHANGES.tour + names.join(CHANGES.comma));
  return out;
}

/** NEW: a conflict (the draft changed elsewhere): the draft was read again, the changes kept that still could be, and what could not, named. */
export const CONFLICT = {
  lead: "This tour was changed somewhere else, so it was loaded again.",
  kept: " Your changes were kept.",
  before: " Your change to ",
  // NEW: the same, for several ("Your changes to step 2 and the Tour tab were not saved").
  beforeMany: " Your changes to ",
  notSaved: " was not saved",
  notSavedMany: " were not saved",
  // NEW: a change sent before, found on the server neither as sent nor as before (it may have landed and been overwritten, or never landed: the page cannot tell).
  replaced: " was replaced by a change made somewhere else",
  replacedMany: " were replaced by changes made somewhere else",
  // Only when something else of the user's was kept.
  others: "; your other changes were kept.",
  end: ".",
  // The parts a dropped change is named by: "step 3", the Tour tab (its settings), the order of the steps.
  step: "step ",
  tour: "the Tour tab",
  order: "the order of the steps",
  // NEW: a removal that lost a conflict ("the removal of step 2").
  removal: "the removal of step ",
  // NEW: a duplicate that met a conflict ("the copy of step 2").
  copy: "the copy of step ",
  and: " and ",
  comma: ", ",
} as const;

/** NEW: one change the site refused: "Your change to Darken was not saved.", with " on step 3" for a step's. */
export const REFUSED = { before: "Your change to ", onStep: " on step ", after: " was not saved." } as const;

/** The controls a refused field is named by: the mockup's own labels. */
export const CONTROLS: Readonly<Record<string, string>> = {
  card: "Card",
  click: "Pulse",
  spotlight: "Spotlight",
  notes: "Text",
  advance: "Continue on a click anywhere",
  zoom: "Zoom to the spotlight",
  "settings.spotlight_dim": "Darken",
  "settings.theme.card_style": "Card style",
  "settings.theme.accent": "Accent colour",
  "settings.theme.hotspot": "Hotspot",
  "settings.theme.backdrop": "Backdrop",
  "settings.theme.progress_bar": "Progress bar",
  "settings.theme.spotlight_soft": "Soft edge",
  "settings.zoom.enabled": "Zoom toward each step's spot",
  "settings.zoom.percent": "Amount",
  "settings.zoom": "Zoom and spotlight",
  "settings.theme": "Look",
  "settings.cover": "Cover card",
  "settings.cta": "Always-on button",
  "settings.end": "End card",
  "settings.autoplay": "Autoplay",
};

/** "a", "a and b", "a, b and c". */
export function listText(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return items.slice(0, -1).join(CONFLICT.comma) + CONFLICT.and + items[items.length - 1];
}

/**
 * The conflict sentence: each replaced change and each dropped one named, singular or plural, and
 * "your other changes were kept" only when something else was kept (nothing named: all kept).
 */
export function conflictText(parts: readonly string[], replaced: readonly string[] = [], othersKept = true): string {
  const lost = [...new Set(parts)];
  const over = [...new Set(replaced)];
  if (lost.length === 0 && over.length === 0) return CONFLICT.lead + CONFLICT.kept;
  const clause = (items: string[], one: string, many: string) => (items.length > 1 ? CONFLICT.beforeMany + listText(items) + many : CONFLICT.before + listText(items) + one);
  const tail = othersKept ? CONFLICT.others : CONFLICT.end;
  if (over.length === 0) return CONFLICT.lead + clause(lost, CONFLICT.notSaved, CONFLICT.notSavedMany) + tail;
  if (lost.length === 0) return CONFLICT.lead + clause(over, CONFLICT.replaced, CONFLICT.replacedMany) + tail;
  return CONFLICT.lead + clause(over, CONFLICT.replaced, CONFLICT.replacedMany) + CONFLICT.end + clause(lost, CONFLICT.notSaved, CONFLICT.notSavedMany) + tail;
}

/**
 * The control a refused change is named by, from the server's detail ("card.title: must be ..."):
 * the most precise name the mockup has for it, or the part's own when it has none.
 */
export function controlOf(kind: "step" | "settings" | "steps", detail: string | undefined, fields: readonly string[]): string {
  const head = typeof detail === "string" && detail.includes(":") ? detail.slice(0, detail.indexOf(":")) : "";
  const path = /^[a-z_]+(?:\[[0-9]+\])?(?:\.[a-z_]+(?:\[[0-9]+\])?)*$/.test(head) ? head.replace(/\[[0-9]+\]/g, "") : "";
  const parts = path !== "" ? path.split(".") : fields.length > 0 ? [fields[0]] : [];
  const prefix = kind === "settings" ? "settings." : "";
  for (let n = parts.length; n > 0; n--) {
    const name = CONTROLS[prefix + parts.slice(0, n).join(".")];
    if (name) return name;
  }
  return kind === "steps" ? CONFLICT.order : kind === "settings" ? CONFLICT.tour : CONTROLS.card;
}

/** The refused sentence. */
export function refusedText(control: string, stepNo: number): string {
  return REFUSED.before + control + (stepNo > 0 ? REFUSED.onStep + stepNo : "") + REFUSED.after;
}

/**
 * Going back to the previous version (card W5, src/kept.ts). The Publish dialog's line is the
 * mockup's own (src/dash/editor.ts, publishHint); every word here is NEW, for the owner's yes, in the
 * mockup's style: the mockup shows no way back.
 */
export const GO_BACK = {
  // NEW: under the mockup's line in the Publish dialog, while a previous version is kept.
  action: "Go back to the previous version",
  // NEW: the confirmation's title, its text and its line of until when, its two buttons beside "Keep editing" (the mockup's).
  title: "Go back to the previous version?",
  text: "Viewers see the previous version again as soon as you go back. Your draft keeps its newer edits; publish again to show them.",
  untilBefore: "The previous version is kept until ",
  untilAfter: ".",
  go: "Go back",
  remove: "Remove the previous version now",
  // NEW: while the server checks the previous version's pictures (a large version takes several requests).
  checking: "Going back…",
  // NEW: the message line after each outcome.
  done: "Viewers see the previous version again. Your draft keeps its newer edits.",
  removed: "The previous version was removed.",
  gone: "There is no previous version to go back to any more.",
  incomplete: "A picture of the previous version is missing, so it cannot be put back. Nothing was changed.",
  busy: "This tour is being published, or who may view it is changing. Try again in a moment.",
  // NEW: Go back, or Remove, still answered "working" after all its tries; pressing the button again goes on.
  stillWorking: "This is taking longer than usual. It is still going on: press the button again in a moment.",
  // NEW: the confirmation of "Remove the previous version now": its title, its text and its button beside "Keep it" (the Tours page's).
  removeTitle: "Remove the previous version now?",
  removeText: "It is deleted for good, and you can no longer go back to it. Viewers keep seeing the version live now.",
  removeGo: "Remove it",
} as const;
