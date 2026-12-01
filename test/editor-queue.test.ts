// The web editor's saving queue (src/editor/queue.ts), with stand-ins for the network, the clock and
// the draft read: one write in flight, later edits merged (one level for the fields the server
// merges), dependent writes after what they need, the revision chained, and every sequence of
// answers the review named: a retry that landed, real conflicts resolved field by field, removed
// steps, a missing step against a gone tour, 429 with retry-after, refusals of one write, a
// signed-out session held and resumed, and paced writes.
import { describe, expect, it } from "vitest";
import { MAX_RESOLVES, MAX_TRIES, PACE_MS, busyDelay, createSaver, enqueue, keyOf, mergeBodies, outcomeOf, requestOf, resolve, retryDelay, same, type Answer, type Dropped, type Hold, type ReadResult, type Request, type SaveState, type Snapshot, type Write } from "../src/editor/queue.ts";

const TOUR = "tour_" + "a".repeat(24);
const S1 = "st_" + "1".repeat(24);
const S2 = "st_" + "2".repeat(24);
const S3 = "st_" + "3".repeat(24);
const CH = "ch_" + "c".repeat(24);

const step = (stepId: string, body: Record<string, unknown>, extra: Partial<Write> = {}): Write => ({ target: { kind: "step", stepId }, body, ...extra });
const settings = (body: Record<string, unknown>): Write => ({ target: { kind: "settings" }, body });
const card = { title: "T", body: "B", next_label: "Next", anchor: "hotspot", point: null, placement: "auto" };

function snap(revision: number, values: Record<string, unknown> = {}, steps = [S1, S2, S3]): Snapshot {
  return { revision, values: new Map(Object.entries(values)), steps: new Set(steps), chapters: new Set([CH]) };
}

function network() {
  const sent: { req: Request; answer: (a: Answer) => void; fail: () => void }[] = [];
  const send = (req: Request) => new Promise<Answer>((resolve, reject) => void sent.push({ req, answer: resolve, fail: () => reject(new Error("offline")) }));
  return { sent, send };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

function saver(first: Snapshot = snap(5), onResolved?: (s: ReturnType<typeof createSaver>) => void) {
  const net = network();
  const waits: { ms: number; then: () => void }[] = [];
  const reads: ((s: ReadResult) => void)[] = [];
  const states: SaveState[] = [];
  const saved: Write[] = [];
  const holds: Hold[] = [];
  const lost: number[] = [];
  const busyWaits: number[] = [];
  const resolved: { kept: readonly Write[]; dropped: readonly Dropped[]; why: string; revision: number; rebuild: boolean }[] = [];
  const refused: Dropped[] = [];
  const s = createSaver(TOUR, first, {
    send: net.send,
    wait: (ms, then) => void waits.push({ ms, then }),
    read: () => new Promise((r) => void reads.push(r)),
    saved: (w) => saved.push(w),
    resolved: (kept, dropped, sn, why, rebuild) => {
      resolved.push({ kept, dropped, why, revision: sn.revision, rebuild });
      onResolved?.(s);
    },
    refused: (d) => refused.push(d),
    held: (h, _a, n) => {
      holds.push(h);
      lost.push(n);
    },
    waiting: (ms) => busyWaits.push(ms),
    state: (st) => states.push(st),
  });
  return { s, net, waits, reads, states, saved, holds, lost, busyWaits, resolved, refused };
}

describe("editor queue: the pure parts", () => {
  it("merges writes of the same thing, one level for the fields the server merges, and keeps its place", () => {
    let q: Write[] = [];
    q = enqueue(q, step(S1, { card: { title: "A" } }));
    q = enqueue(q, settings({ theme: { accent: "#111111" } }));
    q = enqueue(q, step(S1, { card: { body: "B" }, zoom: true }));
    q = enqueue(q, settings({ theme: { hotspot: "dot" }, cta: { label: "x", url: "https://a.example" } }));
    expect(q).toEqual([step(S1, { card: { title: "A", body: "B" }, zoom: true }), settings({ theme: { accent: "#111111", hotspot: "dot" }, cta: { label: "x", url: "https://a.example" } })]);
    // A field that is not merged, or a null, replaces; a whole card after a removal replaces the null.
    expect(mergeBodies({ kind: "step", stepId: S1 }, { card: { title: "A" }, notes: [1] }, { card: null, notes: [2] })).toEqual({ card: null, notes: [2] });
    expect(mergeBodies({ kind: "step", stepId: S1 }, { card: null }, { card })).toEqual({ card });
  });

  it("a write that needs another is placed after it, also when merged into a write that was waiting before it", () => {
    let q: Write[] = [step(S1, { zoom: true })];
    q = enqueue(q, settings({ spotlight_dim: 60 }));
    q = enqueue(q, step(S1, { spotlight: { x: 1, y: 1, w: 10, h: 10 } }, { after: ["settings"] }));
    expect(q.map((w) => keyOf(w.target))).toEqual(["settings", `step:${S1}`]);
    expect(q[1].body).toEqual({ zoom: true, spotlight: { x: 1, y: 1, w: 10, h: 10 } });
  });

  it("a new list of a chapter's steps drops the waiting writes of the steps it removes", () => {
    let q: Write[] = [step(S1, { zoom: true }), step(S2, { zoom: false })];
    q = enqueue(q, { target: { kind: "steps", chapterId: CH }, body: { steps: [S1, S3], known: [S1, S2, S3] } });
    expect(q.map((w) => keyOf(w.target))).toEqual([`step:${S1}`, `steps:${CH}`]);
  });

  it("makes each request at its revision and never a path of anything but the ids' own shapes", () => {
    expect(requestOf(TOUR, step(S1, { zoom: true }), 7)).toEqual({ method: "PATCH", path: `/api/v1/tours/${TOUR}/steps/${S1}`, body: { revision: 7, zoom: true } });
    expect(requestOf(TOUR, { target: { kind: "steps", chapterId: CH }, body: { steps: [S2, S1], known: [S1, S2] } }, 9)).toEqual({ method: "PUT", path: `/api/v1/tours/${TOUR}/chapters/${CH}/steps`, body: { revision: 9, steps: [S2, S1] } });
    expect(() => requestOf("../x", step(S1, {}), 1)).toThrow();
    expect(() => requestOf(TOUR, step("st_../../evil", {}), 1)).toThrow();
  });

  it("reads each answer, telling a gone tour from a missing step and a retry's 409 from a conflict", () => {
    expect(outcomeOf({ status: 200, data: { revision: 2 } })).toBe("saved");
    expect(outcomeOf({ status: 200, data: {} })).toBe("verify");
    expect(outcomeOf({ status: 409, data: { error: "tour_changed" } })).toBe("conflict");
    expect(outcomeOf({ status: 409, data: { error: "tour_changed" } }, true)).toBe("verify");
    expect(outcomeOf({ status: 404, data: { error: "not_found", detail: "no such tour" } })).toBe("gone");
    expect(outcomeOf({ status: 404, data: { error: "not_found", detail: "no such step" } })).toBe("missing");
    expect(outcomeOf({ status: 404, data: { error: "not_found", detail: "no such chapter" } })).toBe("missing");
    expect(outcomeOf({ status: 402, data: { error: "editor_not_in_plan" } })).toBe("plan");
    expect(outcomeOf({ status: 401, data: null })).toBe("signed_out");
    expect(outcomeOf({ status: 403, data: { error: "terms_required" } })).toBe("terms");
    expect(outcomeOf({ status: 403, data: { error: "bad_csrf" } })).toBe("stale_session");
    expect(outcomeOf({ status: 429, data: { error: "too_many_changes" } })).toBe("busy");
    for (const status of [0, 500, 503]) expect(outcomeOf({ status, data: null })).toBe("retry");
    for (const status of [400, 413]) expect(outcomeOf({ status, data: { error: "bad_field" } })).toBe("refused");
    expect([1, 2, 3, 4, 5, 6].map(retryDelay)).toEqual([1000, 2000, 4000, 8000, 15000, 15000]);
    expect(busyDelay({ status: 429, data: null, retryAfter: "120" })).toBe(120_000);
    expect(busyDelay({ status: 429, data: null, retryAfter: "soon" })).toBe(1000);
    expect(same({ a: " x " }, { a: "x" })).toBe(true);
  });

  it("resolves a conflict field by field: unchanged on the server kept, changed elsewhere dropped, already there done", () => {
    const base = new Map<string, unknown>([[`step:${S1}.zoom`, null], [`step:${S1}.advance`, "hotspot"], [`step:${S1}.card`, card], ["settings.theme", { accent: "#000000" }]]);
    const server = snap(9, { [`step:${S1}.zoom`]: null, [`step:${S1}.advance`]: "anywhere", [`step:${S1}.card`]: { ...card, title: "Mine" }, "settings.theme": { accent: "#000000" } });
    const { kept, dropped } = resolve([step(S1, { zoom: true, advance: "hotspot", card: { title: "Mine" } }), settings({ theme: { accent: "#ffffff" } })], base, server, new Set());
    expect(kept).toEqual([step(S1, { zoom: true }), settings({ theme: { accent: "#ffffff" } })]);
    expect(dropped).toEqual([{ target: { kind: "step", stepId: S1 }, fields: ["advance"], why: "conflict" }]);
  });
});

describe("editor queue: sequences", () => {
  it("one write at a time; edits made meanwhile merge and go at the answer's revision", async () => {
    const { s, net, saved } = saver();
    s.add(step(S1, { card: { title: "One" } }));
    s.add(step(S1, { card: { body: "Two" } }));
    s.add(settings({ theme: { accent: "#222222" } }));
    expect(net.sent).toHaveLength(1);
    net.sent[0].answer({ status: 200, data: { revision: 6, step: { card: { ...card, title: "One" } } } });
    await tick();
    expect(net.sent[1].req.body).toEqual({ revision: 6, card: { body: "Two" } });
    net.sent[1].answer({ status: 200, data: { revision: 7 } });
    await tick();
    expect(net.sent[2].req.body).toEqual({ revision: 7, theme: { accent: "#222222" } });
    net.sent[2].answer({ status: 200, data: { revision: 7 } });
    await tick();
    expect([s.busy(), s.revision(), saved.length, s.state()]).toEqual([false, 7, 3, "idle"]);
    expect(s.base(`step:${S1}.card`)).toEqual({ ...card, title: "One" });
  });

  it("a retry whose first try landed gets 409: the draft at the sent revision + 1 with the fields as sent counts as saved", async () => {
    const { s, net, waits, reads, saved, resolved } = saver(snap(5, { [`step:${S1}.zoom`]: null }));
    s.add(step(S1, { zoom: true }));
    s.add(step(S2, { zoom: false }));
    net.sent[0].fail();
    await tick();
    waits[0].then();
    net.sent[1].answer({ status: 409, data: { error: "tour_changed" } });
    await tick();
    expect(reads).toHaveLength(1);
    reads[0](snap(6, { [`step:${S1}.zoom`]: true, [`step:${S2}.zoom`]: null }));
    await tick();
    expect(saved.map((w) => keyOf(w.target))).toEqual([`step:${S1}`]);
    // The page is shown that draft, and the waiting write, unchanged there, goes on.
    expect(resolved.map((r) => [r.why, r.dropped, r.rebuild])).toEqual([["landed", [], false]]);
    expect(net.sent[2].req.body).toEqual({ revision: 6, zoom: false });
  });

  it("a 200 with no revision is checked the same way; when the draft says otherwise the writes are resolved", async () => {
    const { s, net, reads, saved, resolved } = saver(snap(5, { [`step:${S1}.zoom`]: null }));
    s.add(step(S1, { zoom: true }));
    net.sent[0].answer({ status: 200, data: {} });
    await tick();
    reads[0](snap(8, { [`step:${S1}.zoom`]: null }));
    await tick();
    expect(saved).toEqual([]);
    expect(resolved[0].kept).toEqual([step(S1, { zoom: true })]);
    expect(net.sent[1].req.body).toEqual({ revision: 8, zoom: true });
  });

  it("a real conflict re-reads, sends again what the server still has as it was, and says exactly what was dropped", async () => {
    const { s, net, reads, resolved } = saver(snap(5, { [`step:${S1}.zoom`]: null, [`step:${S2}.card`]: card }));
    s.add(step(S1, { zoom: true }));
    s.add(step(S2, { card: { title: "Mine" } }));
    net.sent[0].answer({ status: 409, data: { error: "tour_changed" } });
    await tick();
    reads[0](snap(9, { [`step:${S1}.zoom`]: null, [`step:${S2}.card`]: { ...card, title: "Theirs" } }));
    await tick();
    expect(resolved[0].dropped).toEqual([{ target: { kind: "step", stepId: S2 }, fields: ["card.title"], why: "conflict" }]);
    expect(net.sent[1].req).toEqual({ method: "PATCH", path: `/api/v1/tours/${TOUR}/steps/${S1}`, body: { revision: 9, zoom: true } });
    net.sent[1].answer({ status: 200, data: { revision: 10 } });
    await tick();
    expect(s.busy()).toBe(false);
  });

  it("a removed step: its waiting writes go, later ones are ignored, and nothing about it is reported after a conflict", async () => {
    const { s, net, reads, resolved } = saver();
    s.add(settings({ autoplay: { enabled: true } }));
    s.add(step(S2, { zoom: true }));
    s.removeStep(S2);
    s.add(step(S2, { zoom: false }));
    expect(s.pending()).toEqual([]);
    net.sent[0].answer({ status: 409, data: { error: "tour_changed" } });
    await tick();
    reads[0](snap(7, { "settings.autoplay": { enabled: false } }, [S1, S3]));
    await tick();
    expect(resolved[0].dropped).toEqual([]);
  });

  it("a 404 for a step drops that write and re-reads, keeping the rest; a 404 for the tour closes the queue", async () => {
    const a = saver(snap(5, { [`step:${S1}.zoom`]: null }));
    a.s.add(step(S2, { zoom: true }));
    a.s.add(step(S1, { zoom: true }));
    a.net.sent[0].answer({ status: 404, data: { error: "not_found", detail: "no such step" } });
    await tick();
    a.reads[0](snap(6, { [`step:${S1}.zoom`]: null }, [S1, S3]));
    await tick();
    expect(a.resolved[0].dropped).toEqual([{ target: { kind: "step", stepId: S2 }, fields: ["zoom"], why: "missing" }]);
    expect(a.net.sent[1].req.body).toEqual({ revision: 6, zoom: true });
    expect(a.s.why()).toBe("");

    const b = saver();
    b.s.add(step(S1, { zoom: true }));
    b.net.sent[0].answer({ status: 404, data: { error: "not_found", detail: "no such tour" } });
    await tick();
    expect([b.s.state(), b.s.why(), b.holds]).toEqual(["closed", "gone", ["gone"]]);
    b.s.add(step(S1, { zoom: false }));
    b.s.retry();
    expect(b.net.sent).toHaveLength(1);
  });

  it("429 waits at least its retry-after and never counts toward giving up", async () => {
    const { s, net, waits } = saver();
    s.add(step(S1, { zoom: true }));
    for (let i = 0; i < MAX_TRIES + 3; i++) {
      net.sent[i].answer({ status: 429, data: { error: "too_many_changes" }, retryAfter: "30" });
      await tick();
      expect(waits[i].ms).toBe(30_000);
      waits[i].then();
    }
    expect(s.state()).toBe("retrying");
    expect(net.sent).toHaveLength(MAX_TRIES + 4);
  });

  it("no answer is tried again with a growing pause; after MAX_TRIES it holds, and retry() goes on from that write", async () => {
    const { s, net, waits, holds } = saver();
    s.add(step(S1, { zoom: true }));
    s.add(step(S2, { zoom: true }));
    for (let i = 0; i < MAX_TRIES; i++) {
      net.sent[i].answer({ status: 0, data: null });
      await tick();
      if (i < MAX_TRIES - 1) waits[i].then();
    }
    expect([s.state(), holds]).toEqual(["stopped", ["failures"]]);
    expect(s.pending().map((w) => keyOf(w.target))).toEqual([`step:${S1}`, `step:${S2}`]);
    s.retry();
    expect(net.sent[MAX_TRIES].req.path).toContain(S1);
  });

  it("a refused write is dropped alone and reported; the rest of the queue goes on", async () => {
    const { s, net, refused } = saver();
    s.add(step(S1, { card: { title: "x" } }));
    s.add(step(S2, { zoom: true }));
    net.sent[0].answer({ status: 400, data: { error: "bad_field", detail: "card.title: must be at most 80 characters" } });
    await tick();
    expect(refused).toEqual([{ target: { kind: "step", stepId: S1 }, fields: ["card"], why: "refused", error: "card.title: must be at most 80 characters" }]);
    expect(net.sent[1].req.path).toContain(S2);
  });

  it("signed out, the terms waiting and another session each hold the queue with the write kept first; retry() goes on", async () => {
    for (const [answer, why] of [
      [{ status: 401, data: { error: "unauthorized" } }, "signed_out"],
      [{ status: 403, data: { error: "terms_required" } }, "terms"],
      [{ status: 403, data: { error: "bad_csrf" } }, "stale_session"],
    ] as const) {
      const { s, net, holds } = saver();
      s.add(step(S1, { zoom: true }));
      s.add(step(S2, { zoom: true }));
      net.sent[0].answer(answer);
      await tick();
      expect([s.state(), holds, s.pending().length]).toEqual(["held", [why], 2]);
      s.add(step(S3, { zoom: true }));
      expect(net.sent).toHaveLength(1);
      s.retry();
      expect(net.sent[1].req.path).toContain(S1);
    }
  });

  it("the paid-plan rule closes the queue for good", async () => {
    const { s, net } = saver();
    s.add(step(S1, { zoom: true }));
    net.sent[0].answer({ status: 402, data: { error: "editor_not_in_plan" } });
    await tick();
    expect([s.state(), s.why()]).toEqual(["closed", "plan"]);
  });

  it("paced writes wait a moment between them", async () => {
    const { s, net, waits } = saver();
    s.add(step(S1, { zoom: true }, { paced: true }));
    s.add(step(S2, { zoom: true }, { paced: true }));
    net.sent[0].answer({ status: 200, data: { revision: 6 } });
    await tick();
    expect(net.sent).toHaveLength(1);
    expect(waits.map((w) => w.ms)).toEqual([PACE_MS]);
    waits[0].then();
    expect(net.sent[1].req.body).toEqual({ revision: 6, zoom: true });
  });

  it("holds new writes while a publish runs; an answer from before a reset changes nothing", async () => {
    const { s, net, saved } = saver();
    s.hold(true);
    s.add(step(S1, { zoom: true }));
    expect([net.sent.length, s.busy()]).toEqual([0, true]);
    s.hold(false);
    s.reset(snap(9));
    net.sent[0].answer({ status: 200, data: { revision: 2 } });
    await tick();
    expect([saved.length, s.revision()]).toEqual([0, 9]);
  });
});

describe("editor queue: the re-check's sequences", () => {
  it("a write counted as landed still resolves the waiting writes against that draft, and the page is shown it", async () => {
    const { s, net, waits, reads, saved, resolved } = saver(snap(5, { [`step:${S1}.zoom`]: null, [`step:${S2}.advance`]: "hotspot" }));
    s.add(step(S1, { zoom: true }));
    s.add(step(S2, { advance: "anywhere" }));
    net.sent[0].fail();
    await tick();
    waits[0].then();
    net.sent[1].answer({ status: 409, data: { error: "tour_changed" } });
    await tick();
    // The +1 holds our zoom, and the step 2 field already as the waiting write has it: that write is done (nothing sent over it), and the page, which shows both, is left as it is.
    reads[0](snap(6, { [`step:${S1}.zoom`]: true, [`step:${S2}.advance`]: "anywhere" }));
    await tick();
    expect(saved.map((w) => keyOf(w.target))).toEqual([`step:${S1}`]);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ why: "landed", revision: 6, kept: [], dropped: [], rebuild: false });
    expect(net.sent).toHaveLength(2);
    expect(s.busy()).toBe(false);
  });

  it("a step removed here but kept by a conflict is forgotten as removed, so later edits to it go out again", async () => {
    const { s, net, reads, resolved } = saver(snap(5, { [`steps:${CH}`]: [S1, S2, S3] }));
    s.add({ target: { kind: "steps", chapterId: CH }, body: { steps: [S1, S3], known: [S1, S2, S3] } });
    s.removeStep(S2);
    net.sent[0].answer({ status: 409, data: { error: "tour_changed" } });
    await tick();
    // Elsewhere the chapter changed too: the removal loses, and step 2 is still there.
    reads[0](snap(6, { [`steps:${CH}`]: [S2, S1, S3] }));
    await tick();
    // The lost removal names the step it removed.
    expect(resolved[0].dropped).toEqual([{ target: { kind: "steps", chapterId: CH }, fields: [S2], why: "conflict" }]);
    s.add(step(S2, { zoom: true }));
    expect(net.sent[1].req.path).toContain(S2);
  });

  it("a partial write of a merged object conflicts per key: another key changed elsewhere is no conflict", async () => {
    const card = { title: "A", body: "B", next_label: "Next", anchor: "hotspot", point: null, placement: "auto" };
    const base = new Map<string, unknown>([[`step:${S1}.card`, card]]);
    const ok = resolve([step(S1, { card: { title: "Mine" } })], base, snap(9, { [`step:${S1}.card`]: { ...card, body: "Theirs" } }), new Set());
    expect(ok).toEqual({ kept: [step(S1, { card: { title: "Mine" } })], dropped: [] });
    const lost = resolve([step(S1, { card: { title: "Mine", placement: "left" } })], base, snap(9, { [`step:${S1}.card`]: { ...card, title: "Theirs" } }), new Set());
    expect(lost).toEqual({ kept: [step(S1, { card: { placement: "left" } })], dropped: [{ target: { kind: "step", stepId: S1 }, fields: ["card.title"], why: "conflict" }] });
  });

  it("a draft read refused for the session, the terms or the plan goes to the matching hold, keeping the write", async () => {
    for (const hold of ["signed_out", "terms", "plan"] as const) {
      const { s, net, reads, holds } = saver();
      s.add(step(S1, { zoom: true }));
      net.sent[0].answer({ status: 409, data: { error: "tour_changed" } });
      await tick();
      reads[0]({ hold, answer: null });
      await tick();
      expect(holds).toEqual([hold]);
      expect(s.pending().length).toBe(1);
    }
  });

  it("conflicts that keep coming are re-applied a bounded number of times, then the queue holds", async () => {
    const { s, net, reads, holds } = saver(snap(5, { [`step:${S1}.zoom`]: null }));
    s.add(step(S1, { zoom: true }));
    for (let i = 0; i < MAX_RESOLVES; i++) {
      net.sent[i].answer({ status: 409, data: { error: "tour_changed" } });
      await tick();
      reads[i](snap(6 + i, { [`step:${S1}.zoom`]: null }));
      await tick();
    }
    expect(holds).toEqual(["failures"]);
    expect(s.pending().length).toBe(1);
    expect(net.sent).toHaveLength(MAX_RESOLVES);
  });

  it("a long wait for a 429 is told to the page; the plan or a gone tour mid-queue says how many changes were not saved", async () => {
    const a = saver();
    a.s.add(step(S1, { zoom: true }));
    a.net.sent[0].answer({ status: 429, data: { error: "too_many_changes" }, retryAfter: "900" });
    await tick();
    expect(a.busyWaits).toEqual([900_000]);
    const b = saver();
    b.s.add(step(S1, { zoom: true }));
    b.s.add(step(S2, { zoom: true }));
    b.net.sent[0].answer({ status: 402, data: { error: "subscription_ended" } });
    await tick();
    expect([b.holds, b.lost]).toEqual([["plan"], [2]]);
  });

  it("a refused write that carried several fields names each of them", async () => {
    const { s, net, refused } = saver();
    s.hold(true);
    s.add(step(S1, { zoom: true }));
    s.add(step(S1, { advance: "anywhere", card: { title: "x" } }));
    s.hold(false);
    net.sent[0].answer({ status: 400, data: { error: "bad_field", detail: "card.title: must be at most 80 characters" } });
    await tick();
    expect(refused[0].fields).toEqual(["zoom", "advance", "card"]);
  });

  it("what is added while the draft is read again joins the writes checked against it", async () => {
    const { s, net, reads, resolved } = saver(snap(5, { [`step:${S1}.zoom`]: null, [`step:${S2}.zoom`]: null }));
    s.add(step(S1, { zoom: true }));
    net.sent[0].answer({ status: 409, data: { error: "tour_changed" } });
    await tick();
    expect(s.reading()).toBe(true);
    s.add(step(S2, { zoom: true }));
    reads[0](snap(6, { [`step:${S1}.zoom`]: null, [`step:${S2}.zoom`]: false }));
    await tick();
    expect(resolved[0].dropped).toEqual([{ target: { kind: "step", stepId: S2 }, fields: ["zoom"], why: "conflict" }]);
  });
});

describe("editor queue: the third re-check", () => {
  const retried = async (r: ReturnType<typeof saver>) => {
    r.net.sent[0].fail();
    await tick();
    r.waits[0].then();
    r.net.sent[1].answer({ status: 409, data: { error: "tour_changed" } });
    await tick();
  };

  it("a body is copied as it is added: the page changing its own array afterwards never makes a landed retry look like someone else's change", async () => {
    const r = saver(snap(5, { [`step:${S1}.notes`]: [] }));
    const notes = [{ kind: "text", x: 1, y: 1, text: "typed", size: 3, color: "#ffffff" }];
    r.s.add(step(S1, { notes }));
    // The page goes on typing in its own array.
    notes[0].text = "typed more";
    expect(r.net.sent[0].req.body).toEqual({ revision: 5, notes: [{ kind: "text", x: 1, y: 1, text: "typed", size: 3, color: "#ffffff" }] });
    await retried(r);
    r.reads[0](snap(6, { [`step:${S1}.notes`]: [{ kind: "text", x: 1, y: 1, text: "typed", size: 3, color: "#ffffff" }] }));
    await tick();
    expect(r.saved).toHaveLength(1);
    expect(r.resolved.map((x) => [x.why, x.dropped, x.rebuild])).toEqual([["landed", [], false]]);
  });

  it("a retried write found as sent at a later revision is saved and the page rebuilt; one found changed by them is saved, named as replaced, and the page rebuilt", async () => {
    for (const ours of [true, "theirs"]) {
      const r = saver(snap(5, { [`step:${S1}.zoom`]: null, [`step:${S2}.zoom`]: null }));
      r.s.add(step(S1, { zoom: true }));
      await retried(r);
      r.reads[0](snap(7, { [`step:${S1}.zoom`]: ours === true ? true : false, [`step:${S2}.zoom`]: true }));
      await tick();
      expect(r.saved, String(ours)).toHaveLength(1);
      expect(r.resolved[0].dropped, String(ours)).toEqual(ours === true ? [] : [{ target: { kind: "step", stepId: S1 }, fields: ["zoom"], why: "replaced" }]);
      expect(r.resolved[0].rebuild, String(ours)).toBe(true);
      expect(r.net.sent, String(ours)).toHaveLength(2);
    }
  });

  it("a retried write that did not land, while another editor changed something else, is sent again", async () => {
    const r = saver(snap(5, { [`step:${S1}.zoom`]: null, [`step:${S2}.zoom`]: null }));
    r.s.add(step(S1, { zoom: true }));
    await retried(r);
    r.reads[0](snap(6, { [`step:${S1}.zoom`]: null, [`step:${S2}.zoom`]: true }));
    await tick();
    expect(r.saved).toHaveLength(0);
    expect(r.net.sent[2].req.body).toEqual({ revision: 6, zoom: true });
  });

  it("Try again after the bound starts the count again, and a conflict that dropped everything does not count", async () => {
    const r = saver(snap(5, { [`step:${S1}.zoom`]: null }));
    r.s.add(step(S1, { zoom: true }));
    for (let i = 0; i < MAX_RESOLVES; i++) {
      r.net.sent[i].answer({ status: 409, data: { error: "tour_changed" } });
      await tick();
      r.reads[i](snap(6 + i, { [`step:${S1}.zoom`]: null }));
      await tick();
    }
    expect(r.holds).toEqual(["failures"]);
    r.s.retry();
    r.net.sent[MAX_RESOLVES].answer({ status: 409, data: { error: "tour_changed" } });
    await tick();
    r.reads[MAX_RESOLVES](snap(20, { [`step:${S1}.zoom`]: null }));
    await tick();
    expect(r.holds).toEqual(["failures"]);
    expect(r.net.sent).toHaveLength(MAX_RESOLVES + 2);
    // Conflicts that dropped everything: the queue is empty afterwards, and they are not counted.
    const q = saver(snap(5, { [`step:${S1}.zoom`]: null }));
    for (let i = 0; i < MAX_RESOLVES + 1; i++) {
      q.s.add(step(S1, { zoom: true }));
      q.net.sent[i].answer({ status: 409, data: { error: "tour_changed" } });
      await tick();
      // Each time the other editor has set something else again: our change is dropped, nothing is kept.
      q.reads[i](snap(6 + i, { [`step:${S1}.zoom`]: i % 2 === 0 ? false : null }));
      await tick();
      expect(q.s.pending()).toEqual([]);
    }
    expect(q.holds).toEqual([]);
  });

  it("a draft read refused with a 404 that is not the tour's own holds (the queue stops, the write kept); only 'no such tour' is gone", async () => {
    const r = saver();
    r.s.add(step(S1, { zoom: true }));
    r.net.sent[0].answer({ status: 409, data: { error: "tour_changed" } });
    await tick();
    r.reads[0]({ hold: "failures", answer: null });
    await tick();
    expect([r.holds, r.s.pending().length]).toEqual([["failures"], 1]);
  });

  it("as the page is left nothing goes out twice: one write at a time, the rest waiting", async () => {
    const r = saver();
    r.s.add(step(S1, { zoom: true }));
    r.s.add(step(S2, { zoom: true }));
    r.s.add(settings({ autoplay: { enabled: true, seconds: 5 } }));
    expect(r.net.sent).toHaveLength(1);
    r.s.add(step(S1, { zoom: false }));
    expect(r.net.sent).toHaveLength(1);
  });
});

describe("editor queue: the fourth review (one judging path for a write sent before)", () => {
  const retried = async (r: ReturnType<typeof saver>) => {
    r.net.sent[0].fail();
    await tick();
    r.waits[0].then();
    r.net.sent[1].answer({ status: 409, data: { error: "tour_changed" } });
    await tick();
  };
  const C0 = { title: "T0", body: "B0", next_label: "Next", anchor: "hotspot", point: null, placement: "auto" };
  const A = { kind: "text", x: 1, y: 1, text: "A", size: 3, color: "#ffffff" };
  const MINE = { kind: "text", x: 5, y: 5, text: "mine", size: 3, color: "#ffffff" };
  const X = { kind: "text", x: 9, y: 9, text: "X", size: 3, color: "#ffffff" };

  for (const plus of [1, 2]) {
    it(`card, partial (rev+${plus}): the title never landed while another editor changed the body: the title is sent again, not counted as saved, and the page rebuilt`, async () => {
      const r = saver(snap(5, { [`step:${S1}.card`]: C0 }));
      r.s.add(step(S1, { card: { title: "T1" } }));
      await retried(r);
      r.reads[0](snap(5 + plus, { [`step:${S1}.card`]: { ...C0, body: "B1" } }));
      await tick();
      expect(r.saved).toEqual([]);
      expect(r.resolved[0]).toMatchObject({ dropped: [], rebuild: true, kept: [step(S1, { card: { title: "T1" } })] });
      expect(r.net.sent[2].req.body).toEqual({ revision: 5 + plus, card: { title: "T1" } });
    });

    it(`card, partial (rev+${plus}): the title found as sent is saved; the page is left as it is only at rev+1`, async () => {
      const r = saver(snap(5, { [`step:${S1}.card`]: C0 }));
      r.s.add(step(S1, { card: { title: "T1" } }));
      await retried(r);
      r.reads[0](snap(5 + plus, { [`step:${S1}.card`]: { ...C0, title: "T1" } }));
      await tick();
      expect(r.saved).toHaveLength(1);
      expect(r.resolved[0]).toMatchObject({ dropped: [], kept: [], rebuild: plus !== 1 });
      expect(r.net.sent).toHaveLength(2);
    });

    it(`card, partial (rev+${plus}): the title replaced by another editor's is named as replaced and the page rebuilt`, async () => {
      const r = saver(snap(5, { [`step:${S1}.card`]: C0 }));
      r.s.add(step(S1, { card: { title: "T1" } }));
      await retried(r);
      r.reads[0](snap(5 + plus, { [`step:${S1}.card`]: { ...C0, title: "Theirs" } }));
      await tick();
      expect(r.saved).toHaveLength(1);
      expect(r.resolved[0]).toMatchObject({ kept: [], rebuild: true, dropped: [{ target: { kind: "step", stepId: S1 }, fields: ["card.title"], why: "replaced" }] });
      expect(r.net.sent).toHaveLength(2);
    });

    it(`notes (rev+${plus}): another editor's list where ours never landed is named as replaced and the page rebuilt, so the next keystroke cannot overwrite it`, async () => {
      const r = saver(snap(5, { [`step:${S1}.notes`]: [A] }));
      r.s.add(step(S1, { notes: [A, MINE] }));
      await retried(r);
      r.reads[0](snap(5 + plus, { [`step:${S1}.notes`]: [X] }));
      await tick();
      expect(r.resolved[0]).toMatchObject({ kept: [], rebuild: true, dropped: [{ target: { kind: "step", stepId: S1 }, fields: ["notes"], why: "replaced" }] });
      expect(r.net.sent).toHaveLength(2);
      expect(r.s.base(`step:${S1}.notes`)).toEqual([X]);
    });

    it(`notes (rev+${plus}): found as sent is saved; rebuilt only past rev+1`, async () => {
      const r = saver(snap(5, { [`step:${S1}.notes`]: [A] }));
      r.s.add(step(S1, { notes: [A, MINE] }));
      await retried(r);
      r.reads[0](snap(5 + plus, { [`step:${S1}.notes`]: [A, MINE] }));
      await tick();
      expect(r.saved).toHaveLength(1);
      expect(r.resolved[0]).toMatchObject({ kept: [], dropped: [], rebuild: plus !== 1 });
    });

    it(`notes (rev+${plus}): still as before is sent again (kept), not saved, and the page rebuilt`, async () => {
      const r = saver(snap(5, { [`step:${S1}.notes`]: [A] }));
      r.s.add(step(S1, { notes: [A, MINE] }));
      await retried(r);
      r.reads[0](snap(5 + plus, { [`step:${S1}.notes`]: [A] }));
      await tick();
      expect(r.saved).toEqual([]);
      expect(r.resolved[0]).toMatchObject({ dropped: [], rebuild: true });
      expect(r.net.sent[2].req.body).toEqual({ revision: 5 + plus, notes: [A, MINE] });
    });

    it(`a chapter's steps (rev+${plus}): another order where our removal never landed is named by the step it removed, as replaced; as sent is saved; as before is sent again`, async () => {
      const list = (steps: string[]) => ({ target: { kind: "steps" as const, chapterId: CH }, body: { steps, known: [S1, S2, S3] } });
      for (const [server, expectSaved, expectDropped, expectSent, expectRebuild] of [
        [[S3, S1, S2], 1, [{ target: { kind: "steps", chapterId: CH }, fields: [S2], why: "replaced" }], 2, true],
        [[S1, S3], 1, [], 2, plus !== 1],
        [[S1, S2, S3], 0, [], 3, true],
      ] as const) {
        const r = saver(snap(5, { [`steps:${CH}`]: [S1, S2, S3] }));
        r.s.add(list([S1, S3]));
        await retried(r);
        r.reads[0](snap(5 + plus, { [`steps:${CH}`]: [...server] }));
        await tick();
        const what = server.join(",");
        expect(r.saved, what).toHaveLength(expectSaved);
        expect(r.resolved[0].dropped, what).toEqual(expectDropped);
        expect(r.resolved[0].rebuild, what).toBe(expectRebuild);
        expect(r.net.sent, what).toHaveLength(expectSent);
      }
    });
  }

  it("the checked write and the waiting writes are judged together: a waiting write dropped rebuilds the page even when the checked one landed at rev+1", async () => {
    const r = saver(snap(5, { [`step:${S1}.zoom`]: null, [`step:${S2}.zoom`]: null }));
    r.s.add(step(S1, { zoom: true }));
    r.s.add(step(S2, { zoom: true }));
    await retried(r);
    r.reads[0](snap(6, { [`step:${S1}.zoom`]: true, [`step:${S2}.zoom`]: false }));
    await tick();
    expect(r.saved).toHaveLength(1);
    expect(r.resolved[0]).toMatchObject({ rebuild: true, dropped: [{ target: { kind: "step", stepId: S2 }, fields: ["zoom"], why: "conflict" }] });
  });

  it("a real conflict and a missing step always rebuild the page", async () => {
    const r = saver(snap(5, { [`step:${S1}.zoom`]: null }));
    r.s.add(step(S1, { zoom: true }));
    r.net.sent[0].answer({ status: 409, data: { error: "tour_changed" } });
    await tick();
    r.reads[0](snap(6, { [`step:${S1}.zoom`]: null }));
    await tick();
    expect(r.resolved[0].rebuild).toBe(true);
    const m = saver(snap(5, { [`step:${S1}.zoom`]: null }));
    m.s.add(step(S2, { zoom: true }));
    m.net.sent[0].answer({ status: 404, data: { error: "not_found", detail: "no such step" } });
    await tick();
    m.reads[0](snap(6, { [`step:${S1}.zoom`]: null }, [S1, S3]));
    await tick();
    expect(m.resolved[0].rebuild).toBe(true);
  });

  it("a write added from inside the resolved hook (an emptied card let go by the rebuild) waits for the hook to end, then goes out once", async () => {
    let inside = -1;
    const r = saver(snap(5, { [`step:${S1}.zoom`]: null, [`step:${S2}.card`]: card }), (s) => {
      s.add(step(S2, { card: null }));
      inside = r.net.sent.length;
    });
    r.s.add(step(S1, { zoom: true }));
    r.net.sent[0].answer({ status: 409, data: { error: "tour_changed" } });
    await tick();
    r.reads[0](snap(6, { [`step:${S1}.zoom`]: null, [`step:${S2}.card`]: card }));
    await tick();
    expect(inside).toBe(1);
    expect(r.net.sent).toHaveLength(2);
    expect(r.net.sent[1].req.path).toContain(S1);
    r.net.sent[1].answer({ status: 200, data: { revision: 7 } });
    await tick();
    expect(r.net.sent[2].req).toEqual({ method: "PATCH", path: `/api/v1/tours/${TOUR}/steps/${S2}`, body: { revision: 7, card: null } });
  });

  it("base() gives a copy: the page changing it never changes the queue's record", () => {
    const r = saver(snap(5, { [`step:${S1}.card`]: { ...C0 } }));
    (r.s.base(`step:${S1}.card`) as { title: string }).title = "changed";
    expect(r.s.base(`step:${S1}.card`)).toEqual(C0);
  });

  it("a 404 without the API's own 'no such step' or 'no such chapter' holds the queue with the write kept, for Try again", async () => {
    expect(outcomeOf({ status: 404, data: { error: "not_found" } })).toBe("hold");
    expect(outcomeOf({ status: 404, data: null })).toBe("hold");
    const r = saver();
    r.s.add(step(S1, { zoom: true }));
    r.net.sent[0].answer({ status: 404, data: { error: "not_found", detail: "something else" } });
    await tick();
    expect([r.s.state(), r.s.why(), r.s.pending().length, r.reads.length]).toEqual(["stopped", "failures", 1, 0]);
    r.s.retry();
    expect(r.net.sent[1].req.path).toContain(S1);
  });
});

describe("editor queue: the fifth re-check", () => {
  it("the HIGH case: a retry that landed with newer typing of the same field waiting keeps the typing, sends it at the fresh revision, names nothing, and needs no rebuild", async () => {
    const C = { title: "T", body: "B", next_label: "Next", anchor: "hotspot", point: null, placement: "auto" };
    const r = saver(snap(5, { [`step:${S1}.card`]: C }));
    r.s.add(step(S1, { card: { title: "X" } }));
    r.s.add(step(S1, { card: { title: "XY" } }));
    r.net.sent[0].fail();
    await tick();
    r.waits[0].then();
    r.net.sent[1].answer({ status: 409, data: { error: "tour_changed" } });
    await tick();
    r.reads[0](snap(6, { [`step:${S1}.card`]: { ...C, title: "X" } }));
    await tick();
    expect(r.saved).toHaveLength(1);
    expect(r.resolved[0]).toMatchObject({ dropped: [], rebuild: false, kept: [step(S1, { card: { title: "XY" } })] });
    expect(r.net.sent[2].req.body).toEqual({ revision: 6, card: { title: "XY" } });
  });

  it("the MEDIUM case: a removal refused with 409 while the chapter's list is unchanged but the removed step was edited elsewhere is dropped and named, never re-sent", async () => {
    const r = saver(snap(5, { [`steps:${CH}`]: [S1, S2, S3], [`step:${S2}.zoom`]: null }));
    r.s.add({ target: { kind: "steps", chapterId: CH }, body: { steps: [S1, S3], known: [S1, S2, S3] } });
    r.s.removeStep(S2);
    r.net.sent[0].answer({ status: 409, data: { error: "tour_changed" } });
    await tick();
    r.reads[0](snap(6, { [`steps:${CH}`]: [S1, S2, S3], [`step:${S2}.zoom`]: true }));
    await tick();
    expect(r.resolved[0].dropped).toEqual([{ target: { kind: "steps", chapterId: CH }, fields: [S2], why: "conflict" }]);
    expect(r.net.sent).toHaveLength(1);
    // The step is a step again: edits to it go out.
    r.s.add(step(S2, { zoom: false }));
    expect(r.net.sent[1].req.path).toContain(S2);
  });

  it("an exception thrown inside the resolved hook is caught: the queue holds with its writes kept, the page is told, and Try again goes on", async () => {
    const r = saver(snap(5, { [`step:${S1}.zoom`]: null }), () => {
      throw new Error("page broke");
    });
    r.s.add(step(S1, { zoom: true }));
    r.net.sent[0].answer({ status: 409, data: { error: "tour_changed" } });
    await tick();
    r.reads[0](snap(6, { [`step:${S1}.zoom`]: null }));
    await tick();
    expect([r.s.state(), r.s.why(), r.holds, r.s.pending().length, r.s.reading()]).toEqual(["stopped", "failures", ["failures"], 1, false]);
    r.s.retry();
    expect(r.net.sent[1].req.body).toEqual({ revision: 6, zoom: true });
  });
});
