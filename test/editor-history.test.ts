// The tour editor's Undo and Redo (src/editor/history.ts, card W1c), with no document: what is
// recorded and merged, what an undo and a redo give back, what cuts the history, what a draft read
// again for a conflict drops, and the keyboard rule.
import { describe, expect, it } from "vitest";
import { MAX_ENTRIES, MERGE_MS, createHistory, fieldKey, shortcutOf, typesText } from "../src/editor/history.ts";
import type { Target } from "../src/editor/queue.ts";
import { changesText } from "../src/editor/words.ts";

const S1 = `st_${"1".repeat(24)}`;
const S2 = `st_${"2".repeat(24)}`;
const CH = `ch_${"a".repeat(24)}`;
const step = (id = S1): Target => ({ kind: "step", stepId: id });
const SETTINGS: Target = { kind: "settings" };
const order: Target = { kind: "steps", chapterId: CH };

describe("history: recording", () => {
  it("records each edit's whole values before and after; an undo gives the values to set back, a redo the values again", () => {
    const h = createHistory();
    expect([h.canUndo(), h.canRedo()]).toEqual([false, false]);
    h.record(step(), { card: { title: "Old", body: "" } }, { card: { title: "New", body: "" } }, 0);
    h.record(SETTINGS, { theme: { accent: "#000000" } }, { theme: { accent: "#ffffff" } }, 5000);
    expect(h.size()).toEqual({ undo: 2, redo: 0 });
    const u1 = h.undo()!;
    expect(u1.parts).toEqual([{ target: SETTINGS, before: { theme: { accent: "#000000" } }, after: { theme: { accent: "#ffffff" } } }]);
    const u2 = h.undo()!;
    expect(u2.parts[0].before).toEqual({ card: { title: "Old", body: "" } });
    expect(h.undo()).toBeNull();
    expect([h.canUndo(), h.canRedo()]).toEqual([false, true]);
    expect(h.redo()!.parts[0].after).toEqual({ card: { title: "New", body: "" } });
    expect(h.redo()!.parts[0].target).toEqual(SETTINGS);
    expect(h.redo()).toBeNull();
  });

  it("keeps copies: changing a value after it was recorded, or what an undo gave, changes nothing recorded", () => {
    const h = createHistory();
    const notes = [{ text: "a" }];
    h.record(step(), { notes: [] }, { notes }, 0);
    notes[0].text = "changed in place";
    const u = h.undo()!;
    expect(u.parts[0].after).toEqual({ notes: [{ text: "a" }] });
    (u.parts[0].after.notes as { text: string }[])[0].text = "x";
    expect(h.redo()!.parts[0].after).toEqual({ notes: [{ text: "a" }] });
  });

  it("merges edits of the same fields of the same thing within MERGE_MS (typing, a slider), never across another field or thing", () => {
    const h = createHistory();
    h.record(SETTINGS, { spotlight_dim: 40 }, { spotlight_dim: 41 }, 0);
    h.record(SETTINGS, { spotlight_dim: 41 }, { spotlight_dim: 45 }, MERGE_MS - 1);
    h.record(SETTINGS, { spotlight_dim: 45 }, { spotlight_dim: 50 }, 2 * MERGE_MS - 2);
    expect(h.size().undo).toBe(1);
    // Another field, another step, or a pause: a new entry.
    h.record(SETTINGS, { zoom: { enabled: true } }, { zoom: { enabled: false } }, 2 * MERGE_MS);
    h.record(step(S1), { zoom: null }, { zoom: true }, 2 * MERGE_MS + 1);
    h.record(step(S2), { zoom: null }, { zoom: true }, 2 * MERGE_MS + 2);
    h.record(step(S2), { zoom: true }, { zoom: false }, 4 * MERGE_MS);
    expect(h.size().undo).toBe(5);
    h.undo();
    h.undo();
    h.undo();
    h.undo();
    expect(h.undo()!.parts[0]).toEqual({ target: SETTINGS, before: { spotlight_dim: 40 }, after: { spotlight_dim: 50 } });
  });

  it("an edit that changes nothing, or merged edits that end where they started, record nothing", () => {
    const h = createHistory();
    h.record(step(), { advance: "hotspot" }, { advance: "hotspot" }, 0);
    expect(h.canUndo()).toBe(false);
    h.record(step(), { advance: "hotspot" }, { advance: "anywhere" }, 10);
    h.record(step(), { advance: "anywhere" }, { advance: "hotspot" }, 20);
    expect(h.canUndo()).toBe(false);
    // Text that differs only by the spaces the server trims is the same.
    h.record(step(), { card: { title: "Hi" } }, { card: { title: "Hi " } }, 5000);
    expect(h.canUndo()).toBe(false);
  });

  it("a new edit clears what could be redone, and does not merge into an entry that was undone and redone", () => {
    const h = createHistory();
    h.record(step(), { zoom: null }, { zoom: true }, 0);
    h.undo();
    h.record(step(), { zoom: null }, { zoom: false }, 10);
    expect([h.canUndo(), h.canRedo()]).toEqual([true, false]);
    expect(h.size().undo).toBe(1);
  });

  it("a batch is one entry, whatever it changed (Copy to all steps; a spotlight with the tour's darkening), each thing's first value kept", () => {
    const h = createHistory();
    h.batch(() => {
      h.record(SETTINGS, { spotlight_dim: null }, { spotlight_dim: 60 }, 0);
      h.record(step(S1), { spotlight: null }, { spotlight: { x: 1, y: 1, w: 10, h: 10 } }, 0);
      h.record(step(S2), { zoom: null }, { zoom: true }, 0);
      h.record(step(S2), { zoom: true, advance: "hotspot" }, { zoom: false, advance: "anywhere" }, 0);
    }, 0);
    expect(h.size().undo).toBe(1);
    const e = h.undo()!;
    expect(e.parts).toEqual([
      { target: SETTINGS, before: { spotlight_dim: null }, after: { spotlight_dim: 60 } },
      { target: step(S1), before: { spotlight: null }, after: { spotlight: { x: 1, y: 1, w: 10, h: 10 } } },
      { target: step(S2), before: { zoom: null, advance: "hotspot" }, after: { zoom: false, advance: "anywhere" } },
    ]);
    // An empty batch records nothing.
    h.cut();
    h.batch(() => undefined, 0);
    expect(h.canUndo()).toBe(false);
  });

  it("keeps at most MAX_ENTRIES, the oldest going first", () => {
    const h = createHistory();
    for (let i = 0; i < MAX_ENTRIES + 5; i++) h.record(step(), { zoom: i }, { zoom: i + 1 }, i * 10 * MERGE_MS);
    expect(h.size().undo).toBe(MAX_ENTRIES);
    let last = null;
    while (h.canUndo()) last = h.undo();
    expect(last!.parts[0].before).toEqual({ zoom: 5 });
  });
});

describe("history: what cuts it", () => {
  it("removing a step cuts the history: nothing before it can be undone or redone", () => {
    const h = createHistory();
    h.record(step(), { zoom: null }, { zoom: true }, 0);
    h.record(order, { steps: [S1, S2] }, { steps: [S2, S1] }, 5000);
    h.undo();
    h.cut();
    expect([h.canUndo(), h.canRedo()]).toEqual([false, false]);
  });

  it("after a conflict, an entry whose field another editor changed is dropped with everything beneath it that touches the field; the rest stay; nothing can be redone", () => {
    const h = createHistory();
    h.record(step(S1), { card: { title: "A" } }, { card: { title: "B" } }, 0);
    h.record(step(S2), { zoom: null }, { zoom: true }, 5000);
    h.record(step(S1), { card: { title: "B" } }, { card: { title: "C" } }, 10_000);
    h.record(SETTINGS, { theme: { accent: "#000000" } }, { theme: { accent: "#111111" } }, 15_000);
    h.undo();
    const values = new Map<string, unknown>([
      [fieldKey(step(S1), "card"), { title: "Theirs" }],
      [fieldKey(step(S2), "zoom"), true],
      [fieldKey(SETTINGS, "theme"), { accent: "#000000" }],
    ]);
    // The card was changed elsewhere: both card entries go; the zoom stays; the undone theme cannot be redone.
    expect(h.prune(values)).toBe(3);
    expect([h.size(), h.canRedo()]).toEqual([{ undo: 1, redo: 0 }, false]);
    expect(h.undo()!.parts[0].target).toEqual(step(S2));
  });

  it("an entry of a step that is gone, or of a chapter whose order changed (a copy put in it), is dropped", () => {
    const h = createHistory();
    h.record(order, { steps: [S1, S2] }, { steps: [S2, S1] }, 0);
    h.record(step(S2), { zoom: null }, { zoom: true }, 5000);
    const values = new Map<string, unknown>([[fieldKey(order, "steps"), [S2, `st_${"3".repeat(24)}`, S1]]]);
    expect(h.prune(values)).toBe(2);
    expect(h.canUndo()).toBe(false);
  });

  it("dropping an entry of two fields drops the entries beneath it touching either, so what is left still chains", () => {
    const h = createHistory();
    h.record(step(S1), { zoom: null }, { zoom: true }, 0);
    h.record(step(S2), { zoom: null }, { zoom: true }, 5000);
    h.batch(() => {
      h.record(step(S1), { zoom: true }, { zoom: false }, 10_000);
      h.record(SETTINGS, { cta: null }, { cta: { label: "x", url: "https://x.example" } }, 10_000);
    }, 10_000);
    const values = new Map<string, unknown>([
      [fieldKey(step(S1), "zoom"), false],
      [fieldKey(step(S2), "zoom"), true],
      [fieldKey(SETTINGS, "cta"), null],
    ]);
    expect(h.prune(values)).toBe(2);
    expect(h.undo()!.parts[0].target).toEqual(step(S2));
  });

  it("everything still as expected keeps everything", () => {
    const h = createHistory();
    h.record(step(S1), { zoom: null }, { zoom: true }, 0);
    h.record(order, { steps: [S1, S2] }, { steps: [S2, S1] }, 5000);
    expect(h.prune(new Map<string, unknown>([[fieldKey(step(S1), "zoom"), true], [fieldKey(order, "steps"), [S2, S1]]]))).toBe(0);
    expect(h.size().undo).toBe(2);
  });
});

describe("the Publish dialog's list of changes, in words", () => {
  const none = { text: 0, card: 0, pulse: 0, spotlight: 0, notes: 0, settings: 0, added: 0, removed: 0 };
  it("says the mockup's phrases, one line per kind, the step counts as the Tours page writes them, and the tour's settings on one line", () => {
    expect(changesText({ published: true, steps: { ...none, text: 3 }, order: false, chapters: false, tour: ["theme.accent", "end"] })).toEqual(["3 steps: text changed", "Tour: accent colour, end card"]);
    expect(changesText({ published: true, steps: { text: 1, card: 2, pulse: 1, spotlight: 4, notes: 1, settings: 2, added: 1, removed: 2 }, order: true, chapters: true, tour: ["spotlight_dim", "cta"] })).toEqual([
      "1 step: text changed",
      "2 steps: card changed",
      "1 step: pulse moved",
      "4 steps: spotlight changed",
      "1 step: notes changed",
      "2 steps: settings changed",
      "1 step added",
      "2 steps removed",
      "Steps: order changed",
      "Chapters: names changed",
      "Tour: darken, always-on button",
    ]);
  });

  it("a tour never published says so; nothing changed lists nothing; an answer of another shape, or a setting it does not know, is not shown", () => {
    expect(changesText({ published: false, steps: none, order: false, chapters: false, tour: [] })).toEqual(["Not published"]);
    expect(changesText({ published: true, steps: none, order: false, chapters: false, tour: [] })).toEqual([]);
    for (const bad of [null, [], "x", { published: "yes", steps: none, tour: [] }, { published: true, tour: [] }, { published: true, steps: none }]) expect(changesText(bad), JSON.stringify(bad)).toBeNull();
    expect(changesText({ published: true, steps: { ...none, text: -1, card: 1.5, notes: "2" }, order: "yes", chapters: 1, tour: ["__proto__", "theme.accent", 7] })).toEqual(["Tour: accent colour"]);
  });
});

describe("history: the keyboard rule", () => {
  const key = (k: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean; isComposing: boolean; repeat: boolean }> = {}) => ({ key: k, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods });

  it("Ctrl or Cmd with Z undoes; with Shift and Z, or Y, redoes", () => {
    expect(shortcutOf(key("z", { ctrlKey: true }), false)).toBe("undo");
    expect(shortcutOf(key("Z", { metaKey: true }), false)).toBe("undo");
    expect(shortcutOf(key("Z", { ctrlKey: true, shiftKey: true }), false)).toBe("redo");
    expect(shortcutOf(key("y", { ctrlKey: true }), false)).toBe("redo");
    expect(shortcutOf(key("Y", { metaKey: true }), false)).toBe("redo");
  });

  it("nothing in a field that types text (its own undo first), with Alt, while composing, held down, or without Ctrl or Cmd", () => {
    expect(shortcutOf(key("z", { ctrlKey: true }), true)).toBeNull();
    expect(shortcutOf(key("z", { ctrlKey: true, altKey: true }), false)).toBeNull();
    expect(shortcutOf(key("z", { ctrlKey: true, isComposing: true }), false)).toBeNull();
    expect(shortcutOf(key("z", { ctrlKey: true, repeat: true }), false)).toBeNull();
    expect(shortcutOf(key("z"), false)).toBeNull();
    expect(shortcutOf(key("y", { ctrlKey: true, shiftKey: true }), false)).toBeNull();
    expect(shortcutOf(key("x", { ctrlKey: true }), false)).toBeNull();
  });

  it("text boxes, text areas and parts typed on in place type text; sliders, boxes to tick, lists, colours and buttons do not", () => {
    for (const e of [{ tagName: "INPUT", type: "text" }, { tagName: "input", type: "URL" }, { tagName: "INPUT" }, { tagName: "TEXTAREA" }, { tagName: "DIV", isContentEditable: true }]) expect(typesText(e), JSON.stringify(e)).toBe(true);
    for (const e of [{ tagName: "INPUT", type: "range" }, { tagName: "INPUT", type: "checkbox" }, { tagName: "INPUT", type: "color" }, { tagName: "SELECT" }, { tagName: "BUTTON" }, { tagName: "DIV", isContentEditable: false }, null]) expect(typesText(e), JSON.stringify(e)).toBe(false);
  });
});
