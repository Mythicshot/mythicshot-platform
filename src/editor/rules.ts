// The tour editor page's rules that need no document, so they are tested on their own
// (test/editor-rules.test.ts): what typing on a step's card sends, a request's timeout, what may
// still be sent as the page is left, the publish flow (waiting for the saves, cancelling it, a
// conflict stopping it), and the pictures (each fetched once, when it comes into view).
import { LIMITS, allSteps, applyWrite, cardWith, multiLine, oneLine, stepNumber, type Card, type Draft, type Point } from "./model.ts";

// ---- Typing on the card ---------------------------------------------------------------------------

/** What one change of a card's title or body does: wait (every word gone while it is typed on), or send this body, with the card the page now shows. */
export type CardTyped = { kind: "hold" } | { kind: "send"; body: { card: Partial<Card> | Card }; card: Card };

/**
 * A card's title or body typed. Every word gone while the card is typed on sends nothing and keeps
 * the card as it is (where it points, sits, its label) until the card is left. Otherwise only the
 * changed part is sent while the server has a card (it merges it into its own); a card the server
 * does not have, or one whose words came back after they had all gone, is sent whole.
 */
export function cardTyped(local: Card | null, click: Point | null, serverHasCard: boolean, wasEmptied: boolean, field: "title" | "body", value: string, other: string): CardTyped {
  const text = field === "title" ? oneLine(value, LIMITS.cardTitle) : multiLine(value, LIMITS.cardBody);
  if (text.trim() === "" && other.trim() === "") return { kind: "hold" };
  if (local === null) {
    const made = cardWith(null, click, { [field]: text });
    return made === null ? { kind: "hold" } : { kind: "send", body: { card: made }, card: made };
  }
  const card: Card = { ...local, [field]: text };
  if (wasEmptied) {
    // The other part is as it shows now (it was emptied too, or typed again).
    if (field === "title") card.body = multiLine(other, LIMITS.cardBody);
    else card.title = oneLine(other, LIMITS.cardTitle);
  }
  return { kind: "send", body: { card: serverHasCard && !wasEmptied ? { [field]: text } : { ...card } }, card };
}

/** What leaving the card sends: its removal once every word is gone, "Next" for an empty label, else nothing. */
export function cardLeft(local: Card | null, emptied: boolean): { card: null } | { card: { next_label: string } } | null {
  if (local === null) return null;
  if (emptied) return { card: null };
  if (local.next_label.trim() === "") return { card: { next_label: "Next" } };
  return null;
}

/** The typing waiting for a step with one field taken out (emptying the card drops its card typing only): null when nothing is left. */
export function withoutField(body: Record<string, unknown>, field: string): Record<string, unknown> | null {
  const rest = { ...body };
  delete rest[field];
  return Object.keys(rest).length > 0 ? rest : null;
}

// ---- Requests -----------------------------------------------------------------------------------

/** The request's answer, or `fallback` once `ms` have passed (for browsers whose fetch cannot be given a timeout). */
export function withTimeout<T>(p: Promise<T>, ms: number, fallback: T, wait: (ms: number, then: () => void) => void): Promise<T> {
  return new Promise((resolve) => {
    let done = false;
    wait(ms, () => {
      if (!done) {
        done = true;
        resolve(fallback);
      }
    });
    p.then(
      (v) => {
        if (!done) {
          done = true;
          resolve(v);
        }
      },
      () => {
        if (!done) {
          done = true;
          resolve(fallback);
        }
      },
    );
  });
}

/** A body's size in bytes as sent (UTF-8). */
export function bytesOf(body: unknown): number {
  return new TextEncoder().encode(JSON.stringify(body)).length;
}

/** All the bodies kept alive past a page together may be at most 64 KB; the editor keeps some room under it. */
export const KEEPALIVE_BUDGET = 60_000;

/** Whether a body still fits what may be kept alive, and what is left after it. */
export function keepalive(budget: number, body: unknown): { fits: boolean; left: number } {
  const n = bytesOf(body);
  return n <= budget ? { fits: true, left: budget - n } : { fits: false, left: budget };
}

// ---- Publishing ---------------------------------------------------------------------------------

export type PublishUi = {
  busy: (on: boolean) => void;
  say: (text: string) => void;
  close: () => void;
};

export type PublishSteps = {
  /** Resolves "idle" once nothing waits, or "held" when the saves cannot go on. */
  whenIdle: () => Promise<"idle" | "held">;
  /** Holds new writes back while the publish runs. */
  hold: (on: boolean) => void;
  /** Drives the publish; `alive()` turns false once it was cancelled. Resolves with the last answer's status and the sentence for a failure, or null when it was cancelled. */
  run: (alive: () => boolean) => Promise<{ ok: boolean; problem: string } | null>;
  /** What to say when the saves hold. */
  heldText: () => string;
  done: () => void;
};

/**
 * "Publish changes": wait for the saves, then publish, holding new writes meanwhile. Keep editing
 * cancels it at any moment (the page stops driving it; the dialog is never stuck busy), and a
 * conflict while it waits stops it with the conflict's sentence, so the author sees what changed.
 */
export function publisher(ui: PublishUi, steps: PublishSteps) {
  let run = 0;
  let phase: "" | "waiting" | "publishing" = "";
  return {
    phase: () => phase,
    start(): void {
      if (phase !== "") return;
      const mine = ++run;
      phase = "waiting";
      ui.say("");
      ui.busy(true);
      void steps.whenIdle().then((got) => {
        if (mine !== run) return;
        if (got === "held") {
          phase = "";
          ui.busy(false);
          ui.say(steps.heldText());
          return;
        }
        phase = "publishing";
        steps.hold(true);
        return steps.run(() => mine === run).then((res) => {
          if (mine !== run) return;
          steps.hold(false);
          phase = "";
          ui.busy(false);
          if (res === null) return;
          if (!res.ok) return ui.say(res.problem);
          ui.close();
          steps.done();
        });
      });
    },
    cancel(): void {
      if (phase === "publishing") steps.hold(false);
      if (phase !== "") {
        run++;
        phase = "";
        ui.busy(false);
      }
      ui.close();
    },
    /** A conflict was resolved: a publish still waiting stops and says it. */
    conflict(text: string): void {
      if (phase === "waiting") {
        run++;
        phase = "";
        ui.busy(false);
      }
      ui.say(text);
    },
  };
}

// ---- Pictures -----------------------------------------------------------------------------------

/** A picture element as the store needs it. */
export type Picture = { setAttribute(name: string, value: string): void };

/**
 * Each step's picture: one element, made when first asked for, its address set only once it is to
 * be seen (its strip item or the stage came into view), so a step's picture is fetched once. A
 * removed step's is let go; one that failed is made again (fetched again) when asked to retry.
 */
export function pictureStore<P extends Picture>(make: (stepId: string) => P) {
  const els = new Map<string, P>();
  const shown = new Set<string>();
  const failed = new Set<string>();
  const srcs = new Map<string, string>();
  const get = (id: string, src: string): P => {
    let p = els.get(id);
    if (!p) {
      p = make(id);
      els.set(id, p);
      srcs.set(id, src);
    }
    return p;
  };
  return {
    get,
    /** Sets the picture's address, once: it is now to be seen. */
    show(id: string, src: string): P {
      const p = get(id, src);
      if (!shown.has(id)) {
        shown.add(id);
        p.setAttribute("src", srcs.get(id) ?? src);
      }
      return p;
    },
    has: (id: string) => els.has(id),
    shown: (id: string) => shown.has(id),
    failed: (id: string) => failed.has(id),
    fail(id: string): void {
      failed.add(id);
    },
    release(id: string): void {
      els.delete(id);
      shown.delete(id);
      failed.delete(id);
      srcs.delete(id);
    },
    /** The pictures that failed, made again: each is fetched again when next shown. */
    retry(): string[] {
      const again = [...failed];
      for (const id of again) {
        els.delete(id);
        shown.delete(id);
        failed.delete(id);
      }
      return again;
    },
  };
}

// ---- After a resolve, a new sign-in, a stale session, leaving the page ------------------------------

/**
 * The page after a resolve, rebuilt from the draft read again with every write still on its way and
 * what is being typed put back on it, all as copies: nothing the page held before is kept. The
 * current step stays when the draft still has it; one removed elsewhere moves the page to the first
 * step, and `removedStep` is its number before (0 when it was not removed).
 */
export function rebuildAfterResolve(before: Draft | null, fresh: Draft, kept: readonly { target: { kind: string; stepId?: string; chapterId?: string }; body: Record<string, unknown> }[], typing: readonly { target: { kind: string; stepId?: string; chapterId?: string }; body: Record<string, unknown> }[], currentId: string): { draft: Draft; currentId: string; removedStep: number } {
  const draft = JSON.parse(JSON.stringify(fresh)) as Draft;
  for (const w of kept) applyWrite(draft, w);
  for (const t of typing) applyWrite(draft, t);
  const all = allSteps(draft);
  if (all.some((s) => s.step.id === currentId)) return { draft, currentId, removedStep: 0 };
  return { draft, currentId: all[0]?.step.id ?? "", removedStep: before !== null ? stepNumber(before, currentId) : 0 };
}

/** What Dash.refresh answered. */
export type Refreshed = { status: number; error: string; accountId: string; workspaceId: string };

/** What a refreshed session means for held saves: go on only for the same account and workspace; hold, never navigate, otherwise. */
export function resumeDecision(r: Refreshed, who: { accountId: string; workspaceId: string }): "resume" | "other_account" | "signed_out" | "terms" | "wait" {
  if (r.status === 200) return r.accountId === who.accountId && r.workspaceId === who.workspaceId ? "resume" : "other_account";
  if (r.status === 401) return "signed_out";
  if (r.status === 403 && r.error === "terms_required") return "terms";
  return "wait";
}

/** A stale session: refreshed once for the writes held now; the second time the page says so and waits for Try again. */
export function onStale(tried: boolean): { refresh: boolean; tried: true } {
  return { refresh: !tried, tried: true };
}

/** Whether a request goes with keepalive as the page is left, while the byte budget lasts, and what is left. */
export function keepaliveFor(leaving: boolean, budget: number, body: unknown): { keep: boolean; left: number } {
  if (!leaving || body === undefined) return { keep: false, left: budget };
  const k = keepalive(budget, body);
  return { keep: k.fits, left: k.left };
}

// ---- Letting go of the focus for a rebuild, the notes' indexes, the remove question --------------------

/** What has the focus as a rebuild lets go of it: a step's card (with its `emptied` mark), one of a step's notes by index (-1: not found), or nothing that matters. */
export type Focused = { kind: "card"; stepId: string; emptied: boolean } | { kind: "note"; stepId: string; index: number } | null;

type StepWrite = { target: { kind: "step"; stepId: string }; body: Record<string, unknown> };

/**
 * A rebuild lets go of the focus without the leave handlers, which are the only place an emptied
 * card or an emptied note turns into its removal. So first the removal is queued as a normal write
 * (`add`) and put on the rebuilt draft, and only then the focus is let go (`blur`). The removal is
 * made from the rebuilt draft (the draft read again plus what is on its way), and only where that
 * still has the card or the notes as the page had them: what another editor changed there is shown,
 * never removed over. Answers what was queued.
 */
export function releaseFocus(page: Draft, rebuilt: Draft, focus: Focused, add: (w: StepWrite) => void, blur: () => void): StepWrite[] {
  const out: StepWrite[] = [];
  const find = (d: Draft, id: string) => allSteps(d).find((s) => s.step.id === id)?.step ?? null;
  const mine = focus === null ? null : find(page, focus.stepId);
  const now = focus === null ? null : find(rebuilt, focus.stepId);
  if (focus !== null && mine !== null && now !== null) {
    if (focus.kind === "card" && focus.emptied && mine.card !== null && now.card !== null && sameJson(mine.card, now.card)) out.push({ target: { kind: "step", stepId: now.id }, body: { card: null } });
    const i = focus.kind === "note" ? focus.index : -1;
    if (i >= 0 && i < mine.notes.length && mine.notes[i].text.trim() === "" && now.notes.length === mine.notes.length && now.notes.every((n, k) => k === i || sameJson(n, mine.notes[k]))) {
      out.push({ target: { kind: "step", stepId: now.id }, body: { notes: JSON.parse(JSON.stringify(now.notes.filter((_, k) => k !== i))) } });
    }
  }
  for (const w of out) {
    add(JSON.parse(JSON.stringify(w)));
    applyWrite(rebuilt, w);
  }
  blur();
  return out;
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Each of a step's notes' elements by the note's index, as drawn (null where the player drew none: an empty or unreadable note). */
export function noteSlots<E>(texts: readonly { index: number; el: E }[], count: number): (E | null)[] {
  const out: (E | null)[] = Array.from({ length: count }, () => null);
  for (const t of texts) if (t.index >= 0 && t.index < count) out[t.index] = t.el;
  return out;
}

/**
 * The notes to remove as a note is left: every one whose text is empty, except the one being typed
 * in (`keep`) and, when `mine` is given, any this page did not empty itself (an empty note another
 * editor is in the middle of typing stays). Ascending.
 */
export function emptyNotes<E>(texts: readonly string[], slots: readonly (E | null)[], keep: E | null, mine?: readonly boolean[]): number[] {
  const out: number[] = [];
  texts.forEach((t, i) => {
    if (t.trim() !== "") return;
    if (mine !== undefined && !mine[i]) return;
    if (keep !== null && slots[i] === keep) return;
    out.push(i);
  });
  return out;
}

/** A list without the given indexes. */
export function withoutIndexes<T>(list: readonly T[], gone: readonly number[]): T[] {
  return list.filter((_, i) => !gone.includes(i));
}

/** Whether "Remove this step?" still stands: the step it asked about is still there and is still the one shown. */
export function removeQuestionStands(asked: string, currentId: string, stillThere: boolean): boolean {
  return asked !== "" && asked === currentId && stillThere;
}

/** Whether a typed change waits for a pause in typing: not while the draft is read again (it joins the queue at once, so it is judged against that draft). */
export function typedWaits(typed: boolean, reading: boolean): boolean {
  return typed && !reading;
}
