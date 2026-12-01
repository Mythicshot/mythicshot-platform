// The web editor's saving queue (src/editor/queue.ts), with a stand-in for the network and the
// clock: one write in flight at a time, later edits merged, the revision chained from each
// answer, and what each kind of answer does to the queue.
import { describe, expect, it } from "vitest";
import { MAX_TRIES, createSaver, enqueue, keyOf, outcomeOf, requestOf, retryDelay, type Answer, type Request, type SaveState, type Write } from "../src/editor/queue.ts";

const TOUR = "tour_" + "a".repeat(24);
const S1 = "st_" + "1".repeat(24);
const S2 = "st_" + "2".repeat(24);
const S3 = "st_" + "3".repeat(24);
const CH = "ch_" + "c".repeat(24);

const step = (stepId: string, body: Record<string, unknown>): Write => ({ target: { kind: "step", stepId }, body });
const settings = (body: Record<string, unknown>): Write => ({ target: { kind: "settings" }, body });

/** A stand-in network: each request waits until the test answers it. */
function network() {
  const sent: { req: Request; answer: (a: Answer) => void; fail: () => void }[] = [];
  const send = (req: Request) =>
    new Promise<Answer>((resolve, reject) => {
      sent.push({ req, answer: resolve, fail: () => reject(new Error("offline")) });
    });
  return { sent, send };
}

/** A stand-in clock: waits are kept until the test runs them. */
function clock() {
  const waits: { ms: number; then: () => void }[] = [];
  return { waits, wait: (ms: number, then: () => void) => void waits.push({ ms, then }) };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

function saver(revision = 5) {
  const net = network();
  const time = clock();
  const states: SaveState[] = [];
  const saved: Write[] = [];
  const stops: string[] = [];
  const s = createSaver(TOUR, revision, {
    send: net.send,
    wait: time.wait,
    saved: (w) => saved.push(w),
    stopped: (why) => stops.push(why),
    state: (st) => states.push(st),
  });
  return { s, net, time, states, saved, stops };
}

describe("editor queue: the pure parts", () => {
  it("merges two writes of the same thing into one, which keeps its place; a later field replaces the earlier one", () => {
    let q: Write[] = [];
    q = enqueue(q, step(S1, { card: { title: "A" } }));
    q = enqueue(q, settings({ theme: { accent: "#111111" } }));
    q = enqueue(q, step(S1, { card: { title: "B" }, zoom: true }));
    expect(q).toEqual([step(S1, { card: { title: "B" }, zoom: true }), settings({ theme: { accent: "#111111" } })]);
    expect(keyOf(q[0].target)).toBe(`step:${S1}`);
  });

  it("a new list of a chapter's steps drops the waiting writes of the steps it removes", () => {
    let q: Write[] = [step(S1, { zoom: true }), step(S2, { zoom: false })];
    q = enqueue(q, { target: { kind: "steps", chapterId: CH }, body: { steps: [S1, S3], known: [S1, S2, S3] } });
    expect(q.map((w) => keyOf(w.target))).toEqual([`step:${S1}`, `steps:${CH}`]);
  });

  it("makes each request with the revision it is sent at, and never a path of anything but the ids' own shapes", () => {
    expect(requestOf(TOUR, step(S1, { zoom: true }), 7)).toEqual({ method: "PATCH", path: `/api/v1/tours/${TOUR}/steps/${S1}`, body: { revision: 7, zoom: true } });
    expect(requestOf(TOUR, settings({ autoplay: { enabled: true, seconds: 5 } }), 8)).toEqual({ method: "PATCH", path: `/api/v1/tours/${TOUR}/settings`, body: { revision: 8, autoplay: { enabled: true, seconds: 5 } } });
    expect(requestOf(TOUR, { target: { kind: "steps", chapterId: CH }, body: { steps: [S2, S1], known: [S1, S2] } }, 9)).toEqual({ method: "PUT", path: `/api/v1/tours/${TOUR}/chapters/${CH}/steps`, body: { revision: 9, steps: [S2, S1] } });
    expect(() => requestOf("../x", step(S1, {}), 1)).toThrow();
    expect(() => requestOf(TOUR, step("st_../../evil", {}), 1)).toThrow();
    expect(() => requestOf(TOUR, { target: { kind: "steps", chapterId: "ch_?x" }, body: { steps: [] } }, 1)).toThrow();
  });

  it("reads each answer as the API gives it", () => {
    expect(outcomeOf({ status: 200, data: { revision: 2 } })).toBe("saved");
    expect(outcomeOf({ status: 409, data: { error: "tour_changed" } })).toBe("conflict");
    expect(outcomeOf({ status: 404, data: { error: "not_found" } })).toBe("gone");
    expect(outcomeOf({ status: 402, data: { error: "editor_not_in_plan" } })).toBe("plan");
    expect(outcomeOf({ status: 402, data: { error: "subscription_ended" } })).toBe("plan");
    expect(outcomeOf({ status: 401, data: null })).toBe("signed_out");
    for (const status of [0, 429, 500, 503]) expect(outcomeOf({ status, data: null })).toBe("retry");
    for (const status of [400, 403, 413]) expect(outcomeOf({ status, data: { error: "bad_field" } })).toBe("refused");
    expect([1, 2, 3, 4, 5, 6].map(retryDelay)).toEqual([1000, 2000, 4000, 8000, 15000, 15000]);
  });
});

describe("editor queue: one write at a time, with the revision chain", () => {
  it("sends one write, holds and merges the edits made meanwhile, then sends them at the answer's revision", async () => {
    const { s, net, saved, states } = saver(5);
    s.add(step(S1, { card: { title: "One" } }));
    expect(net.sent).toHaveLength(1);
    expect(net.sent[0].req.body).toEqual({ revision: 5, card: { title: "One" } });
    s.add(step(S1, { card: { title: "Two" } }));
    s.add(settings({ theme: { accent: "#222222" } }));
    s.add(step(S1, { card: { title: "Three" } }));
    expect(net.sent).toHaveLength(1);
    expect(s.busy()).toBe(true);
    net.sent[0].answer({ status: 200, data: { revision: 6 } });
    await tick();
    expect(net.sent).toHaveLength(2);
    expect(net.sent[1].req).toEqual({ method: "PATCH", path: `/api/v1/tours/${TOUR}/steps/${S1}`, body: { revision: 6, card: { title: "Three" } } });
    net.sent[1].answer({ status: 200, data: { revision: 7 } });
    await tick();
    expect(net.sent[2].req.body).toEqual({ revision: 7, theme: { accent: "#222222" } });
    // A change that changed nothing answers at the same revision: the chain takes it as it is.
    net.sent[2].answer({ status: 200, data: { revision: 7 } });
    await tick();
    expect(s.busy()).toBe(false);
    expect(s.revision()).toBe(7);
    expect(saved).toHaveLength(3);
    expect(states[0]).toBe("saving");
    expect(states[states.length - 1]).toBe("idle");
  });

  it("a stale revision stops the queue, drops what waits and says so; nothing more is sent until it starts over", async () => {
    const { s, net, stops } = saver(5);
    s.add(step(S1, { zoom: true }));
    s.add(step(S2, { zoom: false }));
    net.sent[0].answer({ status: 409, data: { error: "tour_changed" } });
    await tick();
    expect(stops).toEqual(["conflict"]);
    expect(s.pending()).toEqual([]);
    expect(s.state()).toBe("stopped");
    s.add(step(S1, { zoom: false }));
    expect(net.sent).toHaveLength(1);
    s.reset(12);
    s.add(step(S1, { zoom: false }));
    expect(net.sent).toHaveLength(2);
    expect(net.sent[1].req.body).toEqual({ revision: 12, zoom: false });
  });

  it("no answer or a passing failure tries the same write again after a growing pause, keeping everything after it; it stops after MAX_TRIES and retry() goes on", async () => {
    const { s, net, time, states } = saver(3);
    s.add(step(S1, { zoom: true }));
    s.add(step(S2, { zoom: true }));
    net.sent[0].fail();
    await tick();
    expect(states).toContain("retrying");
    expect(time.waits.map((w) => w.ms)).toEqual([1000]);
    time.waits[0].then();
    expect(net.sent).toHaveLength(2);
    expect(net.sent[1].req.body).toEqual({ revision: 3, zoom: true });
    for (let i = 1; i < MAX_TRIES; i++) {
      net.sent[net.sent.length - 1].answer({ status: i % 2 === 0 ? 503 : 0, data: null });
      await tick();
      if (i < MAX_TRIES - 1) time.waits[time.waits.length - 1].then();
    }
    expect(s.state()).toBe("stopped");
    expect(s.busy()).toBe(true);
    expect(s.pending().map((w) => keyOf(w.target))).toEqual([`step:${S1}`, `step:${S2}`]);
    const before = net.sent.length;
    s.retry();
    expect(net.sent).toHaveLength(before + 1);
    expect(net.sent[before].req.path).toContain(S1);
    net.sent[before].answer({ status: 200, data: { revision: 4 } });
    await tick();
    expect(net.sent[before + 1].req.body).toEqual({ revision: 4, zoom: true });
  });

  it("a gone tour, the paid-plan rule and a signed-out session each stop the queue and keep what waits", async () => {
    for (const [answer, why] of [
      [{ status: 404, data: { error: "not_found" } }, "gone"],
      [{ status: 402, data: { error: "editor_not_in_plan" } }, "plan"],
      [{ status: 401, data: { error: "unauthorized" } }, "signed_out"],
      [{ status: 400, data: { error: "bad_field" } }, "refused"],
    ] as const) {
      const { s, net, stops } = saver(1);
      s.add(step(S1, { zoom: true }));
      s.add(step(S2, { zoom: true }));
      net.sent[0].answer(answer);
      await tick();
      expect(stops).toEqual([why]);
      expect(s.state()).toBe("stopped");
      expect(s.pending()).toHaveLength(1);
      expect(net.sent).toHaveLength(1);
    }
  });

  it("an answer to a request sent before a reset changes nothing", async () => {
    const { s, net, saved } = saver(1);
    s.add(step(S1, { zoom: true }));
    s.reset(9);
    net.sent[0].answer({ status: 200, data: { revision: 2 } });
    await tick();
    expect(saved).toEqual([]);
    expect(s.revision()).toBe(9);
  });

  it("holds new writes while a publish runs and sends them after", async () => {
    const { s, net } = saver(1);
    s.hold(true);
    s.add(step(S1, { zoom: true }));
    expect(net.sent).toHaveLength(0);
    expect(s.busy()).toBe(true);
    s.hold(false);
    expect(net.sent).toHaveLength(1);
  });
});
