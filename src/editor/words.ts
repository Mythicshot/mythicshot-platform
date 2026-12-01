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
} as const;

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
