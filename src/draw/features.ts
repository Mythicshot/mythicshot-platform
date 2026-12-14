// What this release of the image editor offers: one switch, in a module of its own that imports nothing, so
// every part that reads it (the rail, the page, the worker, the queue of objects) reads the same value.
// The engine's text code stays in the editor's script, unreachable: the bundler shakes unused code out
// before it folds this constant, so leaving it out would need a second, build-time switch.
/**
 * Whether Replace text is offered: the one switch (the owner's decision of 14 Dec 2026, to ship Erase alone
 * first). Off, it has no rail button, no key, no control and no word on the page; the worker refuses a
 * reading and the editor drops any Replace text object it is handed (src/image/touch.ts, offeredItems).
 * Its definition, its code and its tests are kept: switching it on is this line (and the tests that pin it off).
 */
export const REPLACE_TEXT_OFFERED = false;
