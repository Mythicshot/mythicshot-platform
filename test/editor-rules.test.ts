// The tour editor page's rules that need no document (src/editor/rules.ts): typing on a card
// (emptying it keeps it, and drops only its card typing), a request's timeout, what may still be
// kept alive as the page is left, the publish flow (cancel at any moment, a conflict stopping a
// waiting publish, a hold) and the pictures (each fetched once, a removed step's let go, a failed
// one fetched again on retry).
import { describe, expect, it } from "vitest";
import { KEEPALIVE_BUDGET, bytesOf, cardLeft, cardTyped, emptyNotes, keepalive, keepaliveFor, noteSlots, onStale, pictureStore, publisher, rebuildAfterResolve, releaseFocus, removeQuestionStands, resumeDecision, typedWaits, withTimeout, withoutField, withoutIndexes } from "../src/editor/rules.ts";
import { draftOf, type Card } from "../src/editor/model.ts";

const card: Card = { title: "T", body: "B", next_label: "Next", anchor: "point", point: { x: 10, y: 20 }, placement: "left" };
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("editor rules: typing on the card", () => {
  it("only the changed part is sent while the server has the card; a new card is sent whole", () => {
    expect(cardTyped(card, null, true, false, "title", "New", "B")).toEqual({ kind: "send", body: { card: { title: "New" } }, card: { ...card, title: "New" } });
    const made = cardTyped(null, { x: 1, y: 2 }, false, false, "body", "Hello", "");
    expect(made.kind === "send" && made.body.card).toMatchObject({ body: "Hello", anchor: "hotspot", next_label: "Next" });
  });

  it("every word gone while typed on sends nothing and keeps the card; words typed again send it whole, its pointing kept", () => {
    expect(cardTyped(card, null, true, false, "title", "", "  ")).toEqual({ kind: "hold" });
    const back = cardTyped(card, null, true, true, "body", "Again", "");
    expect(back).toEqual({ kind: "send", body: { card: { ...card, title: "", body: "Again" } }, card: { ...card, title: "", body: "Again" } });
  });

  it("leaving it: removed once when every word is gone, an empty label is Next again, otherwise nothing", () => {
    expect(cardLeft(card, true)).toEqual({ card: null });
    expect(cardLeft({ ...card, next_label: " " }, false)).toEqual({ card: { next_label: "Next" } });
    expect(cardLeft(card, false)).toBeNull();
    expect(cardLeft(null, true)).toBeNull();
  });

  it("emptying the card drops only its card typing, never the step's notes or other fields", () => {
    expect(withoutField({ card: { title: "x" }, notes: [1], zoom: true }, "card")).toEqual({ notes: [1], zoom: true });
    expect(withoutField({ card: { title: "x" } }, "card")).toBeNull();
  });
});

describe("editor rules: requests", () => {
  it("a request that takes too long counts as no answer, also where fetch cannot be given a timeout", async () => {
    const waits: (() => void)[] = [];
    const wait = (_ms: number, then: () => void) => void waits.push(then);
    const never = new Promise<{ status: number }>(() => {});
    const p = withTimeout(never, 20_000, { status: 0 }, wait);
    waits[0]();
    expect(await p).toEqual({ status: 0 });
    const fast = withTimeout(Promise.resolve({ status: 200 }), 20_000, { status: 0 }, wait);
    expect(await fast).toEqual({ status: 200 });
    waits[1]();
    expect(await withTimeout(Promise.reject(new Error("offline")), 1, { status: 0 }, wait)).toEqual({ status: 0 });
  });

  it("what is kept alive as the page is left is counted in bytes, within the browser's budget", () => {
    const smile = String.fromCodePoint(0x1f600);
    expect(bytesOf({ t: smile })).toBe(JSON.stringify({ t: "" }).length + 4);
    const big = { notes: "x".repeat(KEEPALIVE_BUDGET) };
    expect(keepalive(KEEPALIVE_BUDGET, big).fits).toBe(false);
    const first = keepalive(KEEPALIVE_BUDGET, { zoom: true });
    expect(first.fits).toBe(true);
    expect(first.left).toBe(KEEPALIVE_BUDGET - bytesOf({ zoom: true }));
  });
});

function publishRig(idle: "idle" | "held" = "idle") {
  const ui = { busy: [] as boolean[], said: [] as string[], closed: 0 };
  let idleNow: (v: "idle" | "held") => void = () => {};
  let runNow: (v: { ok: boolean; problem: string } | null) => void = () => {};
  const holds: boolean[] = [];
  let alive: () => boolean = () => true;
  let done = 0;
  const p = publisher(
    { busy: (on) => ui.busy.push(on), say: (t) => ui.said.push(t), close: () => ui.closed++ },
    {
      whenIdle: () => new Promise((r) => (idleNow = r)),
      hold: (on) => holds.push(on),
      run: (a) => {
        alive = a;
        return new Promise((r) => (runNow = r));
      },
      heldText: () => "Not saved.",
      done: () => done++,
    },
  );
  return { p, ui, holds, idle: () => idleNow(idle), finish: (v: { ok: boolean; problem: string } | null) => runNow(v), alive: () => alive(), done: () => done };
}

describe("editor rules: publishing", () => {
  it("waits for the saves, holds new writes while it runs, and closes once published", async () => {
    const r = publishRig();
    r.p.start();
    expect([r.p.phase(), r.ui.busy]).toEqual(["waiting", [true]]);
    r.idle();
    await tick();
    expect([r.p.phase(), r.holds]).toEqual(["publishing", [true]]);
    r.finish({ ok: true, problem: "" });
    await tick();
    expect([r.p.phase(), r.holds, r.ui.closed, r.done(), r.ui.busy]).toEqual(["", [true, false], 1, 1, [true, false]]);
  });

  it("Keep editing cancels it while it waits or runs; the dialog is never left busy, and a late answer changes nothing", async () => {
    const a = publishRig();
    a.p.start();
    a.p.cancel();
    expect([a.p.phase(), a.ui.busy, a.ui.closed]).toEqual(["", [true, false], 1]);
    a.idle();
    await tick();
    expect(a.holds).toEqual([]);
    const b = publishRig();
    b.p.start();
    b.idle();
    await tick();
    b.p.cancel();
    expect([b.holds, b.alive()]).toEqual([[true, false], false]);
    b.finish({ ok: true, problem: "" });
    await tick();
    expect([b.done(), b.ui.closed]).toEqual([0, 1]);
  });

  it("a conflict while it waits stops it with the conflict's words; saves that hold say so; a refusal is said", async () => {
    const a = publishRig();
    a.p.start();
    a.p.conflict("This tour was changed somewhere else.");
    expect([a.p.phase(), a.ui.said.at(-1), a.ui.busy.at(-1)]).toEqual(["", "This tour was changed somewhere else.", false]);
    const b = publishRig("held");
    b.p.start();
    b.idle();
    await tick();
    expect([b.p.phase(), b.ui.said.at(-1)]).toEqual(["", "Not saved."]);
    const c = publishRig();
    c.p.start();
    c.idle();
    await tick();
    c.finish({ ok: false, problem: "This tour has no steps, so it cannot be published." });
    await tick();
    expect([c.ui.said.at(-1), c.ui.closed]).toEqual(["This tour has no steps, so it cannot be published.", 0]);
  });
});

describe("editor rules: pictures", () => {
  it("each step's picture is one element whose address is set once, when it is first to be seen", () => {
    const made: { id: string; srcs: string[] }[] = [];
    const store = pictureStore((id) => {
      const p = { id, srcs: [] as string[], setAttribute: (n: string, v: string) => void (n === "src" && p.srcs.push(v)) };
      made.push(p);
      return p;
    });
    const a = store.get("s1", "/a");
    expect(a.srcs).toEqual([]);
    store.show("s1", "/a");
    store.show("s1", "/a");
    store.get("s1", "/a");
    store.show("s2", "/b");
    expect(made.map((p) => [p.id, p.srcs])).toEqual([["s1", ["/a"]], ["s2", ["/b"]]]);
    // A removed step's picture is let go.
    store.release("s2");
    expect(store.has("s2")).toBe(false);
    // A failed one is made again on retry, and fetched again once shown.
    store.fail("s1");
    expect(store.retry()).toEqual(["s1"]);
    store.show("s1", "/a");
    expect(made.map((p) => [p.id, p.srcs.length])).toEqual([["s1", 1], ["s2", 1], ["s1", 1]]);
  });
});

describe("editor rules: the third re-check", () => {
  const who = { accountId: "u_1", workspaceId: "w_1" };

  it("resuming compares the account and workspace before any retry; terms and a signed-out session hold, never navigate", () => {
    expect(resumeDecision({ status: 200, error: "", accountId: "u_1", workspaceId: "w_1" }, who)).toBe("resume");
    expect(resumeDecision({ status: 200, error: "", accountId: "u_2", workspaceId: "w_1" }, who)).toBe("other_account");
    expect(resumeDecision({ status: 200, error: "", accountId: "u_1", workspaceId: "w_2" }, who)).toBe("other_account");
    expect(resumeDecision({ status: 401, error: "unauthorized", accountId: "", workspaceId: "" }, who)).toBe("signed_out");
    expect(resumeDecision({ status: 403, error: "terms_required", accountId: "", workspaceId: "" }, who)).toBe("terms");
    expect(resumeDecision({ status: 0, error: "", accountId: "", workspaceId: "" }, who)).toBe("wait");
  });

  it("a stale session is refreshed once; the second time the page says so and waits for Try again", () => {
    expect(onStale(false)).toEqual({ refresh: true, tried: true });
    expect(onStale(true)).toEqual({ refresh: false, tried: true });
  });

  it("as the page is left, what goes out is kept alive while the byte budget lasts", () => {
    expect(keepaliveFor(false, KEEPALIVE_BUDGET, { zoom: true })).toEqual({ keep: false, left: KEEPALIVE_BUDGET });
    const first = keepaliveFor(true, KEEPALIVE_BUDGET, { zoom: true });
    expect(first.keep).toBe(true);
    expect(keepaliveFor(true, 3, { zoom: true })).toEqual({ keep: false, left: 3 });
  });

  const TOUR = "tour_" + "a".repeat(24);
  const S1 = "st_" + "1".repeat(24);
  const S2 = "st_" + "2".repeat(24);
  const CH = "ch_" + "c".repeat(24);
  const note = (text: string) => ({ kind: "text", x: 1, y: 1, text, size: 3, color: "#ffffff" });
  const settings = { spotlight_dim: 60, theme: { card_style: "dark", accent: "#5dcaa5", hotspot: "pulse", progress_bar: true, backdrop: "auto", spotlight_soft: true }, zoom: { enabled: true, percent: 118 }, cover: null, cta: { label: "Theirs", url: "https://example.com/" }, end: null, autoplay: { enabled: false, seconds: 5 } };
  const step = (id: string, notes: unknown[]) => ({ id, width: 10, height: 10, image: `/api/v1/tours/${TOUR}/steps/${id}/image`, recorded_click: null, click: null, spotlight: null, notes, card: null, advance: "hotspot", zoom: null });
  const fresh = (steps: unknown[]) => draftOf(TOUR, { revision: 9, title: "t", logo: null, settings, chapters: [{ id: CH, title: "c", steps }] })!;

  it("after a resolve the page is rebuilt from the draft read again plus what is still on its way, never from what it held", () => {
    // The other editor deleted the note before the one being typed in: the page shows their list, with ours put back only through a kept write.
    const before = fresh([step(S1, [note("first"), note("mine")]), step(S2, [])]);
    const after = fresh([step(S1, [note("mine")]), step(S2, [])]);
    const typed = { target: { kind: "step" as const, stepId: S1 }, body: { notes: [note("mine, edited")] } };
    const r = rebuildAfterResolve(before, after, [typed], [], S1);
    expect(r.draft.chapters[0].steps[0].notes.map((n) => n.text)).toEqual(["mine, edited"]);
    expect(r.draft).not.toBe(after);
    // Nothing shared with the kept write's body or the draft read again.
    r.draft.chapters[0].steps[0].notes[0].text = "changed here";
    expect((typed.body.notes[0] as { text: string }).text).toBe("mine, edited");
    expect(after.chapters[0].steps[0].notes[0].text).toBe("mine");
    expect(r.currentId).toBe(S1);
    expect(r.removedStep).toBe(0);
  });

  it("a dropped Tour-tab field shows the server's value; a step removed elsewhere moves the page on and is named by its number", () => {
    const before = fresh([step(S1, []), step(S2, [])]);
    before.settings.cta = { label: "Mine", url: "https://example.com/" };
    const after = fresh([step(S1, [])]);
    const r = rebuildAfterResolve(before, after, [], [], S2);
    expect(r.draft.settings.cta).toEqual({ label: "Theirs", url: "https://example.com/" });
    expect([r.currentId, r.removedStep]).toEqual([S1, 2]);
  });
});

describe("editor rules: the fourth review", () => {
  const TOUR = "tour_" + "a".repeat(24);
  const S1 = "st_" + "1".repeat(24);
  const S2 = "st_" + "2".repeat(24);
  const CH = "ch_" + "c".repeat(24);
  const note = (text: string) => ({ kind: "text", x: 1, y: 1, text, size: 3, color: "#ffffff" });
  const settings = { spotlight_dim: 60, theme: { card_style: "dark", accent: "#5dcaa5", hotspot: "pulse", progress_bar: true, backdrop: "auto", spotlight_soft: true }, zoom: { enabled: true, percent: 118 }, cover: null, cta: null, end: null, autoplay: { enabled: false, seconds: 5 } };
  const step = (id: string, notes: unknown[], c: unknown = null) => ({ id, width: 10, height: 10, image: `/api/v1/tours/${TOUR}/steps/${id}/image`, recorded_click: null, click: null, spotlight: null, notes, card: c, advance: "hotspot", zoom: null });
  const draft = (steps: unknown[]) => draftOf(TOUR, { revision: 9, title: "t", logo: null, settings, chapters: [{ id: CH, title: "c", steps }] })!;

  it("a rebuild letting go of an emptied card or an emptied note queues its removal first, then blurs; never over what another editor changed there", () => {
    const page = () => {
      const d = draft([step(S1, [note("keep"), note("x")], card), step(S2, [])]);
      // The note's text emptied on the page (typing an empty note saves nothing, so the draft read again still has "x").
      d.chapters[0].steps[0].notes[1].text = "";
      return d;
    };
    const same = () => draft([step(S1, [note("keep"), note("x")], card), step(S2, [])]);
    const theirs = () => draft([step(S1, [note("theirs"), note("x")], { ...card, placement: "right" }), step(S2, [])]);
    for (const [focus, rebuilt, want] of [
      [{ kind: "card", stepId: S1, emptied: true }, same, [{ target: { kind: "step", stepId: S1 }, body: { card: null } }]],
      [{ kind: "card", stepId: S1, emptied: true }, theirs, []],
      [{ kind: "card", stepId: S1, emptied: false }, same, []],
      [{ kind: "note", stepId: S1, index: 1 }, same, [{ target: { kind: "step", stepId: S1 }, body: { notes: [note("keep")] } }]],
      [{ kind: "note", stepId: S1, index: 1 }, theirs, []],
      [{ kind: "note", stepId: S1, index: 0 }, same, []],
      [{ kind: "note", stepId: S1, index: -1 }, same, []],
      [null, same, []],
    ] as const) {
      const log: string[] = [];
      const r = rebuilt();
      const got = releaseFocus(page(), r, focus, (w) => log.push("add " + JSON.stringify(w.body)), () => log.push("blur"));
      const what = JSON.stringify(focus) + (rebuilt === theirs ? " theirs" : "");
      expect(got, what).toEqual(want);
      expect(log, what).toEqual([...want.map((w) => "add " + JSON.stringify(w.body)), "blur"]);
      // The removal is on the rebuilt draft too.
      if (want.length > 0 && focus?.kind === "card") expect(r.chapters[0].steps[0].card, what).toBeNull();
      if (want.length > 0 && focus?.kind === "note") expect(r.chapters[0].steps[0].notes.map((n) => n.text), what).toEqual(["keep"]);
    }
    // A card the step no longer has is not removed again.
    expect(releaseFocus(page(), draft([step(S1, []), step(S2, [])]), { kind: "card", stepId: S1, emptied: true }, () => {}, () => {})).toEqual([]);
  });

  it("a note's index is worked out when it is used, from its element's place among the step's notes; an emptied note is removed, never the one being typed in", () => {
    const [a, b, c] = [{ n: "a" }, { n: "b" }, { n: "c" }];
    // Note 1 has no element (its text is empty, so the player draws none).
    const slots = noteSlots([{ index: 0, el: a }, { index: 2, el: c }], 3);
    expect(slots).toEqual([a, null, c]);
    expect(slots.indexOf(c)).toBe(2);
    // Note a emptied and left while c is typed in: a (and the drawn-less empty note) go; c is now note 0.
    const texts = ["", "", "typing"];
    const gone = emptyNotes(texts, slots, c);
    expect(gone).toEqual([0, 1]);
    const after = withoutIndexes(slots, gone);
    expect(after.indexOf(c)).toBe(0);
    expect(after.indexOf(a)).toBe(-1);
    // The note being typed in is never removed, even emptied.
    expect(emptyNotes(["", "x"], [a, b], a)).toEqual([]);
    expect(emptyNotes(["", "x"], [a, b], null)).toEqual([0]);
    expect(withoutIndexes(["p", "q", "r"], [1])).toEqual(["p", "r"]);
  });

  it("the Remove this step? question stands only while the step it asked about is still there and still the one shown", () => {
    expect(removeQuestionStands(S1, S1, true)).toBe(true);
    expect(removeQuestionStands(S1, S2, true)).toBe(false);
    expect(removeQuestionStands(S1, S1, false)).toBe(false);
    expect(removeQuestionStands("", S1, true)).toBe(false);
  });

  it("what is typed while the draft is read again goes to the queue at once, not to the typing that waits", () => {
    expect(typedWaits(true, false)).toBe(true);
    expect(typedWaits(true, true)).toBe(false);
    expect(typedWaits(false, false)).toBe(false);
  });
});

describe("editor rules: the fifth re-check", () => {
  const TOUR = "tour_" + "a".repeat(24);
  const S1 = "st_" + "1".repeat(24);
  const CH = "ch_" + "c".repeat(24);
  const note = (text: string) => ({ kind: "text", x: 1, y: 1, text, size: 3, color: "#ffffff" });
  const settings = { spotlight_dim: 60, theme: { card_style: "dark", accent: "#5dcaa5", hotspot: "pulse", progress_bar: true, backdrop: "auto", spotlight_soft: true }, zoom: { enabled: true, percent: 118 }, cover: null, cta: null, end: null, autoplay: { enabled: false, seconds: 5 } };
  const draft = (notes: unknown[], c: unknown) => draftOf(TOUR, { revision: 9, title: "t", logo: null, settings, chapters: [{ id: CH, title: "c", steps: [{ id: S1, width: 10, height: 10, image: `/api/v1/tours/${TOUR}/steps/${S1}/image`, recorded_click: null, click: null, spotlight: null, notes, card: c, advance: "hotspot", zoom: null }] }] })!;

  it("the removals queued as the draft is read are put on the page's own draft too, so page and queue agree and leaving the card later sends nothing more", () => {
    const d = draft([note("keep"), note("x")], card);
    d.chapters[0].steps[0].notes[1].text = "";
    releaseFocus(d, d, { kind: "card", stepId: S1, emptied: true }, () => {}, () => {});
    expect(d.chapters[0].steps[0].card).toBeNull();
    expect(cardLeft(d.chapters[0].steps[0].card, true)).toBeNull();
    releaseFocus(d, d, { kind: "note", stepId: S1, index: 1 }, () => {}, () => {});
    expect(d.chapters[0].steps[0].notes.map((n) => n.text)).toEqual(["keep"]);
  });

  it("only notes this page emptied are removed: an empty note another editor is in the middle of typing stays", () => {
    const [a, b] = [{ n: "a" }, { n: "b" }];
    expect(emptyNotes(["", "x"], [a, b], null, [false, false])).toEqual([]);
    expect(emptyNotes(["", ""], [a, null], null, [true, false])).toEqual([0]);
    expect(emptyNotes(["", "x"], [a, b], a, [true, false])).toEqual([]);
  });
});
