// The tour editor script's words (src/editor/main.ts and view.ts), with no code that touches the
// document, so the tests that pin them read them without a browser.

/**
 * Every word the script puts on the page, with where it comes from: `mockup` verbatim from the
 * approved mockup, `player` the hosted player's own, an existing page's, or NEW for the owner's yes.
 */
export const TEXT = {
  // mockup: the state line while a change is on its way to the draft.
  saving: "Unsaved changes · your draft is kept as you go",
  // The Settings page's (src/dash/settings.ts).
  saved: "Saved.",
  // NEW: a save that got no answer, tried again by itself.
  retrying: "Not saved yet. Trying again…",
  // NEW: the saves stopped after several failures; the button tries again.
  notSaved: "Not saved. Your changes are still on this page.",
  // NEW: the button beside it.
  tryAgain: "Try again",
  // The Tours page's (src/dash/tours.ts).
  published: "Published",
  publishing: "Publishing…",
  emptyTour: "This tour has no steps, so it cannot be published.",
  // NEW: a change refused because the draft moved on (409 tour_changed); the draft is read again.
  changed: "This tour changed somewhere else, so it was loaded again. Your last change was not saved.",
  // NEW: the tour is not there (404), when the page opens or when a change is saved.
  gone: "This tour does not exist any more.",
  // Billing's notice (src/dash/billing.ts): a change refused for a read-only workspace.
  ended: "Your subscription has ended.",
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
