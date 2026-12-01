// The tour editor page's rules that need no document (src/editor/rules.ts): typing on a card
// (emptying it keeps it, and drops only its card typing), a request's timeout, what may still be
// kept alive as the page is left, the publish flow (cancel at any moment, a conflict stopping a
// waiting publish, a hold) and the pictures (each fetched once, a removed step's let go, a failed
// one fetched again on retry).
import { describe, expect, it } from "vitest";
import { KEEPALIVE_BUDGET, bytesOf, cardLeft, cardTyped, keepalive, pictureStore, publisher, withTimeout, withoutField } from "../src/editor/rules.ts";
import type { Card } from "../src/editor/model.ts";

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
