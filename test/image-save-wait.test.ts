// Save and Download waiting for the touch-ups' fills (Plan 21, round 2: src/image/save-wait.ts, the code the
// page runs): one wait per attempt with one state, Cancel working at any moment, nothing saved after it, the
// buttons never live while the line says the touch-ups are being finished, and a refusal when the fills are
// not ready when the wait ends. Driven with a fake clock.
import { describe, expect, it } from "vitest";
import { SAVE_WAIT_MS, attemptSave, type AttemptSteps } from "../src/image/save-wait.ts";

/** A fake clock, fills that finish at `doneAt` seconds (or never), and the page's steps recorded. */
function world(doneAt: number | null, pending = true) {
  let now = 0;
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  const waiters: (() => void)[] = [];
  let ready = !pending;
  const log: string[] = [];
  const steps: AttemptSteps = {
    pending: () => !ready,
    ready: () => ready,
    idle: () => new Promise<void>((r) => (ready ? r() : waiters.push(r))),
    later: (fn, ms) => {
      const t = { at: now + ms, fn, live: true };
      timers.push(t);
      return () => (t.live = false);
    },
    say: (line) => log.push(`say ${line}`),
    waiting: (on) => log.push(`buttons ${on ? "off" : "on"}`),
    close: () => log.push("close"),
    go: () => log.push("save"),
    blocked: () => log.push("blocked"),
  };
  /** Moves the clock to `t` seconds, firing what falls due (the fills finishing at doneAt). */
  const to = async (t: number) => {
    for (const s of [...timers].sort((a, b) => a.at - b.at)) {
      if (s.at > t * 1000) break;
      if (doneAt !== null && doneAt * 1000 <= s.at && !ready) {
        now = doneAt * 1000;
        ready = true;
        for (const w of waiters.splice(0)) w();
        await flush();
      }
      now = s.at;
      if (s.live) {
        s.live = false;
        s.fn();
      }
      await flush();
    }
    if (doneAt !== null && doneAt <= t && !ready) {
      ready = true;
      for (const w of waiters.splice(0)) w();
    }
    now = t * 1000;
    await flush();
  };
  return { steps, log, to };
}
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe("waiting for the fills before a save", () => {
  it("nothing pending: saved at once, no waiting line", async () => {
    const w = world(null, false);
    const a = attemptSave(w.steps);
    await w.to(0);
    expect([await a.done, w.log]).toEqual(["saved", ["close", "save"]]);
  });

  for (const doneAt of [59, 61, null]) {
    for (const cancelAt of [10, 61, 125, null]) {
      it(`fills ${doneAt === null ? "never finishing" : `finishing at ${doneAt} s`}, Cancel ${cancelAt === null ? "never" : `at ${cancelAt} s`}`, async () => {
        expect(SAVE_WAIT_MS).toBe(60_000);
        const w = world(doneAt);
        const a = attemptSave(w.steps);
        await w.to(0);
        expect(w.log.slice(0, 2)).toEqual(["buttons off", "say Finishing the touch-ups before saving…"]);
        let result: string;
        if (cancelAt !== null) {
          await w.to(Math.min(cancelAt, 200) - 0.001);
          a.cancel();
          await w.to(200);
        } else await w.to(200);
        result = await a.done;
        const cancelledFirst = cancelAt !== null && cancelAt < Math.min(doneAt ?? Infinity, 60);
        const want = cancelledFirst ? "cancelled" : doneAt !== null && doneAt < 60 ? "saved" : "blocked";
        expect(result).toBe(want);
        // Nothing is saved after a Cancel; the dialog is left to Cancel; the buttons come back only with the line gone.
        if (want === "cancelled") expect(w.log.filter((l) => l === "save" || l === "close" || l === "blocked")).toEqual([]);
        if (want === "saved") expect(w.log.slice(2)).toEqual(["say ", "buttons on", "close", "save"]);
        if (want === "blocked") expect(w.log.slice(2)).toEqual(["say ", "buttons on", "close", "blocked"]);
        expect(w.log.filter((l) => l === "save").length).toBeLessThanOrEqual(1);
      });
    }
  }

  it("Download goes the same way (the same steps, its own go)", async () => {
    const w = world(30);
    const a = attemptSave(w.steps);
    await w.to(20);
    a.cancel();
    await w.to(100);
    expect(await a.done).toBe("cancelled");
    expect(w.log).not.toContain("save");
  });
});

describe("an attempt that throws (round 3, minor 5)", () => {
  for (const where of ["pending", "ready"] as const) {
    it(`a throw in ${where}() leaves no attempt hanging: closed and refused with the save-blocked line`, async () => {
      const log: string[] = [];
      const a = attemptSave({
        pending: () => {
          if (where === "pending") throw new Error("x");
          return false;
        },
        ready: () => {
          throw new Error("y");
        },
        idle: () => Promise.resolve(),
        later: () => () => {},
        say: (l) => log.push(`say ${l}`),
        waiting: (on) => log.push(`buttons ${on ? "off" : "on"}`),
        close: () => log.push("close"),
        go: () => log.push("save"),
        blocked: () => log.push("blocked"),
      });
      expect(await a.done).toBe("blocked");
      expect(log).toEqual(["say ", "buttons on", "close", "blocked"]);
    });
  }
});
