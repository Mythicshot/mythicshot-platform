// The tour editor page's decisions for card W1c (src/editor/decide.ts), with no document: what an
// undo or a redo shows and says, when the history is cut and what the page says then, the keyboard
// rule with "typed since it got the focus", what each answer to Duplicate leads to, Preview's
// cases, and the Publish dialog's list of changes (its states, its failure, whether Publish does
// anything).
import { describe, expect, it } from "vitest";
import { MAX_PUBLISH_STEPS } from "../src/publish.ts";
import { MOST_STEPS, announce, canDuplicate, changesView, copyThere, cutAfter, duplicateMessage, duplicateOutcome, goBackMessage, goBackOutcome, goBackText, keyDecision, POLL_ROUNDS, pollDelay, pollUntilDone, messageAfterResolve, placeOf, previewDecision, previousView, removeOutcome, rereadText } from "../src/editor/decide.ts";
import { createHistory } from "../src/editor/history.ts";
import type { Target } from "../src/editor/queue.ts";
import { CHANGES, DUPLICATE, GO_BACK, PREVIEW, TEXT, UNDO } from "../src/editor/words.ts";
import { KEEP_MS } from "../src/kept.ts";

const S1 = `st_${"1".repeat(24)}`;
const S2 = `st_${"2".repeat(24)}`;
const CH = `ch_${"a".repeat(24)}`;
const step = (id = S1): Target => ({ kind: "step", stepId: id });
const SETTINGS: Target = { kind: "settings" };
const number = (id: string) => (id === S1 ? 2 : id === S2 ? 5 : 0);

describe("an undo or a redo: where it goes and what it says", () => {
  it("names each control the mockup's way, on its step, and the part of the look or zoom that changed", () => {
    expect(announce("undo", { parts: [{ target: step(), before: { card: { title: "A" } }, after: { card: { title: "B" } } }] }, number)).toBe("Undone: Card on step 2.");
    expect(announce("redo", { parts: [{ target: step(S2), before: { click: null }, after: { click: { x: 1, y: 1 } } }] }, number)).toBe("Redone: Pulse on step 5.");
    expect(announce("undo", { parts: [{ target: SETTINGS, before: { theme: { accent: "#000000", hotspot: "pulse" } }, after: { theme: { accent: "#111111", hotspot: "pulse" } } }] }, number)).toBe("Undone: Accent colour.");
    expect(announce("undo", { parts: [{ target: SETTINGS, before: { zoom: { enabled: true, percent: 110 } }, after: { zoom: { enabled: true, percent: 120 } } }] }, number)).toBe("Undone: Amount.");
    expect(announce("undo", { parts: [{ target: SETTINGS, before: { spotlight_dim: null }, after: { spotlight_dim: 60 } }, { target: step(), before: { spotlight: null }, after: { spotlight: { x: 1, y: 1, w: 9, h: 9 } } }] }, number)).toBe("Undone: Darken and Spotlight on step 2.");
    expect(announce("redo", { parts: [{ target: { kind: "steps", chapterId: CH }, before: { steps: [S1, S2] }, after: { steps: [S2, S1] } }] }, number)).toBe("Redone: Order of the steps.");
    expect(announce("undo", { parts: [{ target: step(), before: { advance: "hotspot", zoom: null }, after: { advance: "anywhere", zoom: true } }] }, number)).toBe("Undone: Continue on a click anywhere and Zoom to the spotlight on step 2.");
  });

  it("a batch with a name is said by its name (Copy to all steps)", () => {
    const parts = [S1, S2].map((id) => ({ target: step(id), before: { zoom: null }, after: { zoom: true } }));
    expect(announce("undo", { parts, label: "Copy to all steps" }, number)).toBe("Undone: Copy to all steps.");
  });

  it("an entry of one step goes to that step on This step; one of the tour's settings opens the Tour tab; anything else stays where it is", () => {
    expect(placeOf({ parts: [{ target: step(S2), before: { zoom: null }, after: { zoom: true } }] })).toEqual({ step: S2, tab: "step" });
    expect(placeOf({ parts: [{ target: SETTINGS, before: { cta: null }, after: { cta: { label: "x", url: "https://x.example" } } }] })).toEqual({ step: null, tab: "tour" });
    expect(placeOf({ parts: [{ target: SETTINGS, before: { spotlight_dim: null }, after: { spotlight_dim: 60 } }, { target: step(), before: { spotlight: null }, after: { spotlight: { x: 1, y: 1, w: 9, h: 9 } } }] })).toEqual({ step: S1, tab: "step" });
    expect(placeOf({ parts: [S1, S2].map((id) => ({ target: step(id), before: { zoom: null }, after: { zoom: true } })) })).toEqual({ step: null, tab: null });
    expect(placeOf({ parts: [{ target: { kind: "steps", chapterId: CH }, before: { steps: [S1, S2] }, after: { steps: [S2, S1] } }] })).toEqual({ step: null, tab: null });
  });
});

describe("when the history is cut", () => {
  it("a draft read again, a refused write or a duplicate that leaves an entry no longer applying cuts the whole history and says so once; nothing dropped keeps it, silently", () => {
    const h = createHistory();
    h.record(step(S1), { zoom: null }, { zoom: true }, 0);
    h.record(step(S2), { zoom: null }, { zoom: true }, 5000);
    // S2's zoom was changed elsewhere: one entry no longer applies, so everything goes.
    const values = new Map<string, unknown>([[`step:${S1}.zoom`, true], [`step:${S2}.zoom`, false]]);
    expect(cutAfter(h, values)).toBe(UNDO.cut);
    expect([h.canUndo(), h.canRedo()]).toEqual([false, false]);
    // Nothing left to drop: nothing said.
    expect(cutAfter(h, values)).toBe("");
    h.record(step(S1), { zoom: true }, { zoom: false }, 10_000);
    expect(cutAfter(h, new Map<string, unknown>([[`step:${S1}.zoom`, false]]))).toBe("");
    expect(h.canUndo()).toBe(true);
  });

  it("an Undo does not make the next re-read or Duplicate cut the history: two edits, one undone, then a copy made: the other undo survives, the redo too, and nothing is said", () => {
    const h = createHistory();
    h.record(step(S1), { zoom: null }, { zoom: true }, 0);
    h.record(step(S2), { advance: "hotspot" }, { advance: "anywhere" }, 5000);
    h.undo();
    // The draft as it is after the undo, with a copy put in the chapter (a key the history never touched).
    const values = new Map<string, unknown>([[`step:${S1}.zoom`, true], [`step:${S2}.advance`, "hotspot"], [`steps:${CH}`, [S1, S2, `st_${"3".repeat(24)}`]]]);
    expect(cutAfter(h, values)).toBe("");
    expect([h.canUndo(), h.canRedo()]).toEqual([true, true]);
    // A redo whose field no longer holds its value before goes silently; the undo stays.
    expect(cutAfter(h, new Map<string, unknown>([[`step:${S1}.zoom`, true], [`step:${S2}.advance`, "anywhere"]]))).toBe("");
    expect([h.canUndo(), h.canRedo()]).toEqual([true, false]);
  });

  it("the conflict's own sentence stays when a later resolve only says the changes were kept", () => {
    expect(messageAfterResolve("About the copy.", "Kept.", false)).toBe("About the copy.");
    expect(messageAfterResolve("About the copy.", "Lost one.", true)).toBe("Lost one.");
    expect(messageAfterResolve("", "Kept.", false)).toBe("Kept.");
  });
});

describe("the keyboard", () => {
  const key = (k: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean; code: string; isComposing: boolean; repeat: boolean }> = {}) => ({ key: k, code: "", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods });
  const none = { typesText: false, typedSinceFocus: false };

  it("the page's undo runs in a text field until it has been typed in since it got the focus; then the browser's own undo goes first", () => {
    expect(keyDecision(key("z", { ctrlKey: true }), { typesText: true, typedSinceFocus: false })).toBe("undo");
    expect(keyDecision(key("z", { ctrlKey: true }), { typesText: true, typedSinceFocus: true })).toBeNull();
    expect(keyDecision(key("z", { ctrlKey: true }), { typesText: false, typedSinceFocus: true })).toBe("undo");
  });

  it("Ctrl or Cmd with Z undoes, with Shift redoes; Ctrl+Y redoes only with Ctrl and without Cmd", () => {
    expect(keyDecision(key("z", { metaKey: true }), none)).toBe("undo");
    expect(keyDecision(key("Z", { ctrlKey: true, shiftKey: true }), none)).toBe("redo");
    expect(keyDecision(key("Z", { metaKey: true, shiftKey: true }), none)).toBe("redo");
    expect(keyDecision(key("y", { ctrlKey: true }), none)).toBe("redo");
    expect(keyDecision(key("y", { metaKey: true }), none)).toBeNull();
    expect(keyDecision(key("y", { ctrlKey: true, metaKey: true }), none)).toBeNull();
  });

  it("a layout whose letters are not Latin is read by the key's place (KeyZ, KeyY)", () => {
    expect(keyDecision(key("я", { ctrlKey: true, code: "KeyZ" }), none)).toBe("undo");
    expect(keyDecision(key("н", { ctrlKey: true, code: "KeyY" }), none)).toBe("redo");
    expect(keyDecision(key("Я", { ctrlKey: true, shiftKey: true, code: "KeyZ" }), none)).toBe("redo");
    // A Latin key wins over its place (a layout that puts Z elsewhere).
    expect(keyDecision(key("y", { ctrlKey: true, code: "KeyZ" }), none)).toBe("redo");
  });

  it("nothing with Alt, while composing, held down, or without Ctrl or Cmd", () => {
    for (const ev of [key("z", { ctrlKey: true, altKey: true }), key("z", { ctrlKey: true, isComposing: true }), key("z", { ctrlKey: true, repeat: true }), key("z"), key("x", { ctrlKey: true })]) expect(keyDecision(ev, none)).toBeNull();
  });
});

describe("Duplicate", () => {
  const answer = (status: number, data: unknown = null) => ({ status, data });
  it("each answer leads to one action", () => {
    expect(duplicateOutcome(answer(201, { revision: 3 }))).toBe("made");
    expect(duplicateOutcome(answer(0))).toBe("reread");
    expect(duplicateOutcome(answer(409, { error: "tour_changed" }))).toBe("conflict");
    expect(duplicateOutcome(answer(404, { error: "not_found", detail: "no such tour" }))).toBe("gone");
    expect(duplicateOutcome(answer(404, { error: "not_found", detail: "no such step" }))).toBe("failed");
    expect(duplicateOutcome(answer(404))).toBe("failed");
    expect(duplicateOutcome(answer(402, { error: "editor_not_in_plan" }))).toBe("plan");
    expect(duplicateOutcome(answer(402, { error: "subscription_ended" }))).toBe("ended");
    expect(duplicateOutcome(answer(401, { error: "unauthorized" }))).toBe("signed_out");
    expect(duplicateOutcome(answer(403, { error: "terms_required" }))).toBe("terms");
    expect(duplicateOutcome(answer(400, { error: "too_many_steps" }))).toBe("too_many");
    expect(duplicateOutcome(answer(413, { error: "storage_full" }))).toBe("storage_full");
    // Its message is the page's own, never the API's detail or the generic failure.
    expect(duplicateMessage("storage_full")).toBe(DUPLICATE.noRoom);
    expect(DUPLICATE.noRoom).toBe("Your workspace's storage has no room for a copy of this step. Delete something you no longer need, then try again.");
    expect(duplicateMessage("too_many")).toBe(TEXT.tooManySteps);
    expect(duplicateMessage("failed")).toBeNull();
    for (const s of [400, 403, 429, 500, 502]) expect(duplicateOutcome(answer(s, { error: "x" })), String(s)).toBe("failed");
  });

  it("after a lost answer the page says plainly whether the copy is there", () => {
    expect(rereadText(3, true)).toBe(DUPLICATE.before + 3 + DUPLICATE.made);
    expect(rereadText(3, false)).toBe(DUPLICATE.before + 3 + DUPLICATE.notMade);
    expect(rereadText(3, true)).toBe("The copy of step 3 was made.");
    expect(rereadText(3, false)).toBe("The copy of step 3 was not made. Try again.");
  });

  it("after a lost answer the copy counts as there only when the step right after the source is new to the page and has the source's picture size and card", () => {
    const src = { id: S1, width: 64, height: 48, card: { title: "T" } };
    const copy = { id: S2, width: 64, height: 48, card: { title: "T" } };
    const other = `st_${"3".repeat(24)}`;
    expect(copyThere([src, copy], src, new Set([S1]))).toEqual({ there: true, id: S2 });
    // Not right after the source, already known, or of another size or card: not the copy.
    expect(copyThere([src, { id: other, width: 64, height: 48, card: null }, copy], src, new Set([S1, other]))).toEqual({ there: false, id: null });
    expect(copyThere([src, copy], src, new Set([S1, S2]))).toEqual({ there: false, id: null });
    expect(copyThere([src, { ...copy, width: 65 }], src, new Set([S1]))).toEqual({ there: false, id: null });
    expect(copyThere([src, { ...copy, card: { title: "Other" } }], src, new Set([S1]))).toEqual({ there: false, id: null });
    expect(copyThere([copy], src, new Set([S1]))).toEqual({ there: false, id: null });
  });

  it("is off ahead of time once the draft has as many steps as a tour can publish", () => {
    expect([canDuplicate(1), canDuplicate(399), canDuplicate(400), canDuplicate(401)]).toEqual([true, true, false, false]);
    expect(MOST_STEPS).toBe(MAX_PUBLISH_STEPS);
  });
});

describe("Preview", () => {
  it("a blocked tab says so at once; a tab closed before the saves end is left alone; the saves held close it; a gone tour opens nothing", () => {
    expect(previewDecision({ stage: "click", closed: "", win: null })).toEqual({ action: "say", text: PREVIEW.blocked });
    expect(previewDecision({ stage: "click", closed: "gone", win: { closed: false } })).toEqual({ action: "close", text: "" });
    expect(previewDecision({ stage: "click", closed: "", win: { closed: false } })).toEqual({ action: "wait", text: "" });
    expect(previewDecision({ stage: "saved", closed: "", win: { closed: false } })).toEqual({ action: "open", text: "" });
    expect(previewDecision({ stage: "saved", closed: "", win: { closed: true } })).toEqual({ action: "none", text: "" });
    expect(previewDecision({ stage: "held", closed: "", win: { closed: false } })).toEqual({ action: "close", text: TEXT.notSaved + " " + PREVIEW.notOpened });
    expect(PREVIEW.notOpened).toBe("The preview was not opened.");
  });

  it("read-only after the subscription ended: what was saved still previews, at once (nothing waits to be saved)", () => {
    expect(previewDecision({ stage: "click", closed: "plan", win: { closed: false } })).toEqual({ action: "open", text: "" });
  });
});

describe("the Publish dialog's list of changes", () => {
  const none = { text: 0, card: 0, pulse: 0, spotlight: 0, notes: 0, settings: 0, added: 0, removed: 0 };
  it("a list of what changes, Publish on", () => {
    expect(changesView({ status: 200, data: { published: true, steps: { ...none, text: 3 }, order: false, chapters: false, tour: ["end"] } })).toEqual({ kind: "list", lines: ["3 steps: text changed", "Tour: end card"], canPublish: true });
  });
  it("a tour never published: the Tours page's words as a line, Publish on", () => {
    expect(changesView({ status: 200, data: { published: false, steps: none, order: false, chapters: false, tour: [] } })).toEqual({ kind: "line", text: CHANGES.notPublished, canPublish: true });
  });
  it("a published tour with nothing changed: a line that says so, and Publish off (it would do nothing)", () => {
    expect(changesView({ status: 200, data: { published: true, steps: none, order: false, chapters: false, tour: [] } })).toEqual({ kind: "line", text: CHANGES.nothing, canPublish: true });
    expect(CHANGES.nothing).toBe("Nothing has changed since the last publish.");
  });
  it("a failed read, no answer, or an answer of another shape shows nothing and never stops Publish", () => {
    for (const r of [null, { status: 0, data: null }, { status: 500, data: {} }, { status: 402, data: { error: "editor_not_in_plan" } }, { status: 200, data: { published: "x" } }]) expect(changesView(r), JSON.stringify(r)).toEqual({ kind: "none", canPublish: true });
  });
  it("the two phrases say what changed: continue or zoom, and the notes' place or look", () => {
    expect(changesView({ status: 200, data: { published: true, steps: { ...none, settings: 2, notes: 1 }, order: false, chapters: false, tour: [] } })).toEqual({ kind: "list", lines: ["1 step: notes added, removed, moved or restyled", "2 steps: Zoom to the spotlight or Continue on a click anywhere changed"], canPublish: true });
  });
});

describe("going back to the previous version (card W5)", () => {
  const none = { text: 0, card: 0, pulse: 0, spotlight: 0, notes: 0, settings: 0, added: 0, removed: 0 };
  const V = `pub_${"a".repeat(24)}`;
  const answer = (data: Record<string, unknown>) => ({ status: 200, data: { published: true, steps: none, order: false, chapters: false, tour: [], ...data } });

  it("the mockup's line shows only when this publish keeps the version live now; the way back only when a previous version is kept", () => {
    expect(previousView(answer({ previous: null, keeps: true }))).toEqual({ hint: true, back: null });
    expect(previousView(answer({ previous: null, keeps: false }))).toEqual({ hint: false, back: null });
    expect(previousView(answer({ previous: { version: V, published_at: 5, until: 1_800_000_000_000 }, keeps: true }))).toEqual({ hint: true, back: { version: V, until: 1_800_000_000_000 } });
    expect(previousView(answer({ previous: { version: V, published_at: 5, until: 1_800_000_000_000 }, keeps: false }))).toEqual({ hint: false, back: { version: V, until: 1_800_000_000_000 } });
    expect(previousView({ status: 200, data: { published: false, steps: none, order: false, chapters: false, tour: [], previous: null, keeps: false } })).toEqual({ hint: false, back: null });
    // An older server says neither: no line, and no way back.
    expect(previousView(answer({}))).toEqual({ hint: false, back: null });
    expect(previousView(answer({ keeps: "yes" }))).toEqual({ hint: false, back: null });
  });

  it("a failed read, or a previous version of another shape, offers no way back", () => {
    for (const r of [null, { status: 0, data: null }, { status: 500, data: {} }]) expect(previousView(r), JSON.stringify(r)).toEqual({ hint: false, back: null });
    for (const p of [{ version: "pub_x", until: 5 }, { version: V, until: -1 }, { version: V, until: "5" }, { version: V }, "x", 5]) expect(previousView(answer({ previous: p })).back, JSON.stringify(p)).toBeNull();
  });

  it("each answer to Go back leads to one outcome", () => {
    const err = (status: number, error: string) => ({ status, data: { error } });
    expect(goBackOutcome({ status: 200, data: {} })).toBe("done");
    expect(goBackOutcome({ status: 202, data: { status: "in_progress", done: 3, total: 40 } })).toBe("checking");
    expect(goBackOutcome(err(409, "no_previous_version"))).toBe("gone");
    expect(goBackOutcome(err(409, "previous_incomplete"))).toBe("incomplete");
    expect(goBackOutcome(err(409, "publish_busy"))).toBe("busy");
    expect(goBackOutcome(err(409, "access_switching"))).toBe("busy");
    expect(goBackOutcome(err(402, "editor_not_in_plan"))).toBe("plan");
    expect(goBackOutcome(err(402, "subscription_ended"))).toBe("ended");
    expect(goBackOutcome({ status: 401, data: null })).toBe("signed_out");
    expect(goBackOutcome(err(403, "terms_required"))).toBe("terms");
    expect(goBackOutcome({ status: 404, data: { error: "not_found", detail: "no such tour" } })).toBe("gone_tour");
    for (const r of [{ status: 0, data: null }, { status: 500, data: {} }, { status: 404, data: {} }, err(409, "other")]) expect(goBackOutcome(r), JSON.stringify(r)).toBe("failed");
  });

  it("says what happened in plain words; the generic failure line is the page's own", () => {
    expect(goBackMessage("done")).toBe(GO_BACK.done);
    expect(goBackMessage("gone")).toBe(GO_BACK.gone);
    expect(goBackMessage("incomplete")).toBe(GO_BACK.incomplete);
    expect(goBackMessage("busy")).toBe(GO_BACK.busy);
    expect(goBackMessage("ended")).toBe(TEXT.ended);
    expect(goBackMessage("signed_out")).toBe(TEXT.signedOut);
    expect(goBackMessage("gone_tour")).toBe(TEXT.gone);
    expect(goBackMessage("failed")).toBeNull();
    expect(GO_BACK.done).toContain("Your draft keeps its newer edits");
  });

  it("the confirmation says what will happen and until when the previous version is there", () => {
    expect(goBackText("31 December 2026")).toBe(GO_BACK.text + " " + GO_BACK.untilBefore + "31 December 2026" + GO_BACK.untilAfter);
    expect(GO_BACK.text).toContain("Viewers see the previous version again");
    expect(GO_BACK.text).toContain("Your draft keeps its newer edits");
  });

  it("each answer to Remove the previous version now leads to one outcome", () => {
    expect(removeOutcome({ status: 204, data: null })).toBe("done");
    expect(removeOutcome({ status: 202, data: { status: "in_progress" } })).toBe("more");
    expect(removeOutcome({ status: 401, data: null })).toBe("signed_out");
    expect(removeOutcome({ status: 403, data: { error: "terms_required" } })).toBe("terms");
    expect(removeOutcome({ status: 404, data: { error: "not_found", detail: "no such tour" } })).toBe("gone_tour");
    // Removed, only some of its pictures not deleted yet (they go by themselves later): done.
    expect(removeOutcome({ status: 500, data: { error: "cleanup_pending" } })).toBe("done");
    for (const r of [{ status: 0, data: null }, { status: 500, data: { error: "internal" } }]) expect(removeOutcome(r)).toBe("failed");
  });

  it("polling backs off from 300 ms to at most 2 seconds, and gives up after its rounds with null, so the page says it is still working", async () => {
    expect([0, 1, 2, 3, 4, 5, 6, 20].map(pollDelay)).toEqual([300, 450, 675, 1013, 1519, 2000, 2000, 2000]);
    const waits: number[] = [];
    const wait = (ms: number) => (waits.push(ms), Promise.resolve());
    // Answers 202 twice, then 200: three requests, two waits, the 200 back.
    let n = 0;
    const done = await pollUntilDone(() => Promise.resolve(++n < 3 ? { status: 202 } : { status: 200 }), wait);
    expect([done, n, waits]).toEqual([{ status: 200 }, 3, [300, 450]]);
    // Always 202: POLL_ROUNDS requests, then null.
    let m = 0;
    waits.length = 0;
    expect(await pollUntilDone(() => (m++, Promise.resolve({ status: 202 })), wait)).toBeNull();
    expect(m).toBe(POLL_ROUNDS);
    expect(waits.length).toBe(POLL_ROUNDS - 1);
    // A refusal ends it at once.
    expect(await pollUntilDone(() => Promise.resolve({ status: 409 }), wait)).toEqual({ status: 409 });
    expect(GO_BACK.stillWorking).toContain("still going on");
  });

  it("the mockup's line names the 30 days the server keeps a version for", () => {
    expect(KEEP_MS).toBe(30 * 24 * 60 * 60 * 1000);
  });
});
