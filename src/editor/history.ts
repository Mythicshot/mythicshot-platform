// The tour editor's Undo and Redo (Plan 18, card W1c): a history of the author's own edits in this
// page session, in memory only. Pure: nothing here touches the document or sends anything.
//
// What is recorded: every edit the author makes to the draft through the save queue (a step's
// card, pulse, spotlight, notes, zoom and "continue on a click anywhere"; the tour's settings; the
// order of a chapter's steps), as the whole value of each field it changed before and after it
// (src/editor/main.ts records it where every edit joins the queue). Edits of the same fields of the
// same thing that follow each other within MERGE_MS are one entry (typing a word, dragging a
// slider); edits made together (Copy to all steps, a first spotlight with the tour's darkening) are
// one entry by `batch`.
//
// An undo is a new edit: the page sets the entry's values from before and sends them through the
// same queue as any edit, so it is revision-checked and can itself conflict; a redo sets the values
// from after. A new edit clears what could be redone.
//
// What cuts it: removing a step deletes its picture on the server, so it cannot be undone, and the
// whole history before it goes with it (`cut`). After the draft is read again for a conflict, the
// entries that no longer apply are dropped (`prune`): an entry applies while every field it touches
// still holds the value the history expects (the value the latest entry touching it left), so no
// undo ever puts an old value over a change made somewhere else; dropping an entry drops every
// entry beneath it that touches its fields too, since their values would no longer chain. What
// could be redone is dropped then as well. The page goes further: once anything was dropped it cuts
// the whole history (src/editor/decide.ts, cutAfter), so the next Undo never jumps back to an older,
// unrelated edit, and says so once.
import { keyOf, same, type Target } from "./queue.ts";

/** One thing changed: the whole value of each field before and after, by field name ("steps" for a chapter's order). */
export type Part = { target: Target; before: Record<string, unknown>; after: Record<string, unknown> };
/** One step of the history: what changed together. */
export type Entry = { parts: Part[]; at: number; label?: string };

/** Edits of the same fields within this many milliseconds of each other are one entry. */
export const MERGE_MS = 1000;
/** The most entries kept; the oldest go first. */
export const MAX_ENTRIES = 200;

const copy = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));

/** The key of one field of a part, as the queue names it ("step:<id>.card", "settings.theme", "steps:<chapter id>"). */
export function fieldKey(t: Target, field: string): string {
  return t.kind === "steps" ? keyOf(t) : `${keyOf(t)}.${field}`;
}

const keysOf = (e: Entry) => e.parts.flatMap((p) => Object.keys(p.after).map((f) => fieldKey(p.target, f)));
const unchanged = (p: Part) => Object.keys(p.after).every((f) => same(p.before[f], p.after[f]));

export function createHistory(opts: { mergeMs?: number; max?: number } = {}) {
  const mergeMs = opts.mergeMs ?? MERGE_MS;
  const max = opts.max ?? MAX_ENTRIES;
  let undos: Entry[] = [];
  let redos: Entry[] = [];
  /** The parts of a batch being recorded, or null. */
  let open: Part[] | null = null;

  function push(e: Entry): void {
    redos = [];
    e.parts = e.parts.filter((p) => !unchanged(p));
    if (e.parts.length === 0) return;
    undos.push(e);
    if (undos.length > max) undos = undos.slice(undos.length - max);
  }

  return {
    /**
     * An edit: the whole value of each field it changed before and after. It joins the last entry
     * when that was an edit of the same fields of the same thing made less than mergeMs before,
     * and nothing was undone since; an edit that changes nothing records nothing.
     */
    record(target: Target, before: Record<string, unknown>, after: Record<string, unknown>, now: number): void {
      const part: Part = { target, before: copy(before), after: copy(after) };
      if (open !== null) {
        const same = open.find((p) => keyOf(p.target) === keyOf(target));
        if (same) {
          for (const f of Object.keys(part.after)) {
            if (!Object.hasOwn(same.after, f)) same.before[f] = part.before[f];
            same.after[f] = part.after[f];
          }
        } else open.push(part);
        return;
      }
      const last = undos[undos.length - 1];
      const fields = Object.keys(part.after).sort().join(",");
      if (redos.length === 0 && last && last.parts.length === 1 && now - last.at <= mergeMs) {
        const p = last.parts[0];
        if (keyOf(p.target) === keyOf(target) && Object.keys(p.after).sort().join(",") === fields) {
          p.after = part.after;
          last.at = now;
          if (unchanged(p)) undos.pop();
          return;
        }
      }
      push({ parts: [part], at: now });
    },
    /** Records every edit `run` makes as one entry, by `label` when it has one (the control that made it, "Copy to all steps"). */
    batch(run: () => void, now: number, label?: string): void {
      if (open !== null) return run();
      open = [];
      try {
        run();
      } finally {
        const parts = open;
        open = null;
        push({ parts, at: now, ...(label !== undefined ? { label } : {}) });
      }
    },
    canUndo: () => undos.length > 0,
    canRedo: () => redos.length > 0,
    /** The entry to undo (the page sets each part's `before`), moved to what can be redone; null when there is none. */
    undo(): Entry | null {
      const e = undos.pop();
      if (!e) return null;
      redos.push(e);
      return { parts: e.parts.map((p) => ({ target: p.target, before: copy(p.before), after: copy(p.after) })), at: e.at, ...(e.label !== undefined ? { label: e.label } : {}) };
    },
    /** The entry to redo (the page sets each part's `after`), moved back; null when there is none. */
    redo(): Entry | null {
      const e = redos.pop();
      if (!e) return null;
      undos.push(e);
      return { parts: e.parts.map((p) => ({ target: p.target, before: copy(p.before), after: copy(p.after) })), at: e.at, ...(e.label !== undefined ? { label: e.label } : {}) };
    },
    /** Forgets everything: what came before cannot be undone (a step was removed). */
    cut(): void {
      undos = [];
      redos = [];
      open = null;
    },
    /**
     * Keeps only the entries that still apply to the draft as it is now (`values`, every field's
     * value by key): every field an entry touches must hold what the history expects, else it goes,
     * with every entry beneath it touching its fields. What could be redone goes. Answers how many
     * entries went.
     */
    prune(values: ReadonlyMap<string, unknown>): number {
      const was = undos.length + redos.length;
      redos = [];
      for (;;) {
        const expected = new Map<string, unknown>();
        for (const e of undos) for (const p of e.parts) for (const f of Object.keys(p.after)) expected.set(fieldKey(p.target, f), p.after[f]);
        const broken = new Set<string>();
        for (const [k, v] of expected) if (!values.has(k) || !same(values.get(k), v)) broken.add(k);
        if (broken.size === 0) break;
        undos = undos.filter((e) => !keysOf(e).some((k) => broken.has(k)));
      }
      return was - undos.length;
    },
    /**
     * Whether an entry that could be undone no longer applies to the draft as it is (`values`): a
     * field it touches no longer holds what the history expects. Changes nothing.
     */
    undoBroken(values: ReadonlyMap<string, unknown>): boolean {
      const expected = new Map<string, unknown>();
      for (const e of undos) for (const p of e.parts) for (const f of Object.keys(p.after)) expected.set(fieldKey(p.target, f), p.after[f]);
      for (const [k, v] of expected) if (!values.has(k) || !same(values.get(k), v)) return true;
      return false;
    },
    /** What could be redone goes, silently, unless every field it touches still holds the value it would be redone from. */
    dropStaleRedos(values: ReadonlyMap<string, unknown>): void {
      const expected = new Map<string, unknown>();
      // The next redo is the last one: its values before are what the fields hold now.
      for (const e of redos) for (const p of e.parts) for (const f of Object.keys(p.before)) expected.set(fieldKey(p.target, f), p.before[f]);
      for (const [k, v] of expected) if (!values.has(k) || !same(values.get(k), v)) {
        redos = [];
        return;
      }
    },
    size: () => ({ undo: undos.length, redo: redos.length }),
  };
}

export type History = ReturnType<typeof createHistory>;

/** Whether an element types text of its own (and so has the browser's own undo): a text-like input, a text area, or a part typed on in place. */
export function typesText(e: { tagName?: string; type?: string; isContentEditable?: boolean } | null): boolean {
  if (e === null) return false;
  if (e.isContentEditable === true) return true;
  const tag = (e.tagName ?? "").toUpperCase();
  if (tag === "TEXTAREA") return true;
  if (tag !== "INPUT") return false;
  return ["text", "search", "url", "email", "tel", "password", "number", ""].includes((e.type ?? "text").toLowerCase());
}
