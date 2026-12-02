// The image editor's read of its file (src/image/read-file.ts, card I1) against a stand-in fetch: whole,
// by ranges, a file swapped between rounds, the refusals, and the time limit: a request or a body that
// never arrives is aborted and the read is "failed", so the page always gets an answer.
import { describe, expect, it } from "vitest";
import { readItemFile, type FetchLike } from "../src/image/read-file.ts";

const ID = `med_${"a".repeat(24)}`;
type Body = NonNullable<Awaited<ReturnType<FetchLike>>["body"]>;
type Answer = { status: number; headers?: Record<string, string>; bytes?: number; blob?: () => Promise<Blob>; body?: Body };

function stand(answers: (round: number, headers: Record<string, string>, signal: AbortSignal) => Answer | Promise<Answer>) {
  let round = 0;
  const seen: { headers: Record<string, string>; aborted: () => boolean }[] = [];
  const fetchFn: FetchLike = async (_url, init) => {
    seen.push({ headers: init.headers, aborted: () => init.signal.aborted });
    const a = await answers(round++, init.headers, init.signal);
    return { status: a.status, headers: { get: (k: string) => a.headers?.[k] ?? null }, body: a.body ?? null, blob: a.blob ?? (async () => new Blob([new Uint8Array(a.bytes ?? 0)])) };
  };
  return { fetchFn, seen };
}

/** A promise that settles only when `signal` aborts (then it rejects, as a fetch does). */
const never = (signal: AbortSignal) => new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));

describe("the image editor's read of its file", () => {
  it("takes a whole file in one answer, and a larger one by ranges with If-Range", async () => {
    const whole = stand(() => ({ status: 200, headers: { etag: '"a"' }, bytes: 50 }));
    expect(((await readItemFile(whole.fetchFn, ID)) as Blob).size).toBe(50);
    const parts = stand((round): Answer => (round === 0 ? { status: 206, headers: { etag: '"a"', "content-range": "bytes 0-9/20" }, bytes: 10 } : { status: 206, headers: { etag: '"a"', "content-range": "bytes 10-19/20" }, bytes: 10 }));
    expect(((await readItemFile(parts.fetchFn, ID)) as Blob).size).toBe(20);
    expect(parts.seen[1].headers).toEqual({ range: "bytes=10-", "if-range": '"a"' });
  });

  it("says a file swapped between rounds changed, and answers each refusal by its kind", async () => {
    const swapped = stand((round): Answer => (round === 0 ? { status: 206, headers: { etag: '"a"', "content-range": "bytes 0-9/20" }, bytes: 10 } : { status: 200, headers: { etag: '"b"' }, bytes: 30 }));
    expect(await readItemFile(swapped.fetchFn, ID)).toBe("changed");
    for (const [status, want] of [[401, "signed_out"], [402, "locked"], [404, "gone"], [500, "failed"]] as const) expect(await readItemFile(stand(() => ({ status })).fetchFn, ID), String(status)).toBe(want);
    // A body that cannot be read, and a request that fails outright: failed.
    expect(await readItemFile(stand(() => ({ status: 200, blob: () => Promise.reject(new TypeError("network")) })).fetchFn, ID)).toBe("failed");
    expect(await readItemFile(() => Promise.reject(new TypeError("network")), ID)).toBe("failed");
  });

  it("gives up a request whose answer never comes, or whose body stalls, within its time, and aborts it", async () => {
    const stalled = stand((_r, _h, signal) => never(signal));
    const t0 = Date.now();
    expect(await readItemFile(stalled.fetchFn, ID, 30)).toBe("failed");
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(stalled.seen[0].aborted()).toBe(true);
    let bodySignal: AbortSignal | null = null;
    const slowBody = stand((_r, _h, signal) => {
      bodySignal = signal;
      return { status: 200, headers: { etag: '"a"' }, blob: () => never(signal) };
    });
    expect(await readItemFile(slowBody.fetchFn, ID, 30)).toBe("failed");
    expect((bodySignal as AbortSignal | null)?.aborted).toBe(true);
  });

  /** A body of `n` chunks of 10 bytes, one every `gap` ms; with `stallAt`, that chunk never comes. Records whether it was cancelled. */
  const trickle = (n: number, gap: number, stallAt = -1) => {
    const state = { cancelled: false };
    let i = 0;
    const body: Body = {
      getReader: () => ({
        read: () => (i === stallAt ? new Promise<never>(() => {}) : i >= n ? Promise.resolve({ done: true }) : new Promise((r) => setTimeout(() => (i++, r({ done: false, value: new Uint8Array(10) })), gap))),
        cancel: async () => void (state.cancelled = true),
      }),
      cancel: async () => void (state.cancelled = true),
    };
    return { body, state };
  };

  it("lets a slow body take as long as its bytes keep coming, and gives up only on a pause longer than the limit", async () => {
    // Twelve chunks 20 ms apart: 240 ms in all, never 60 ms without a byte.
    const slow = trickle(12, 20);
    const ok = await readItemFile(stand(() => ({ status: 200, headers: { etag: '"a"' }, body: slow.body })).fetchFn, ID, 60);
    expect((ok as Blob).size).toBe(120);
    const stuck = trickle(12, 5, 3);
    expect(await readItemFile(stand(() => ({ status: 200, headers: { etag: '"a"' }, body: stuck.body })).fetchFn, ID, 60)).toBe("failed");
    expect(stuck.state.cancelled).toBe(true);
  });

  it("lets go of the body of an answer that carries no file, and never answers a short file when it runs out of rounds", async () => {
    const refused = trickle(1, 1);
    expect(await readItemFile(stand(() => ({ status: 404, body: refused.body })).fetchFn, ID)).toBe("gone");
    expect(refused.state.cancelled).toBe(true);
    // One byte an answer of a 1,000-byte file: out of rounds long before its end.
    const endless = stand((round): Answer => ({ status: 206, headers: { etag: '"a"', "content-range": `bytes ${round}-${round}/1000` }, bytes: 1 }));
    expect(await readItemFile(endless.fetchFn, ID)).toBe("failed");
    expect(endless.seen.length).toBe(100);
  });

  it("a later round that is not the rest of the same file is changed at once: its body is let go, never read", async () => {
    let read = false;
    const state = { cancelled: false };
    const body: Body = { getReader: () => ({ read: async () => ((read = true), { done: true }), cancel: async () => void (state.cancelled = true) }), cancel: async () => void (state.cancelled = true) };
    const swapped = stand((round): Answer => (round === 0 ? { status: 206, headers: { etag: '"a"', "content-range": "bytes 0-9/20" }, bytes: 10 } : { status: 200, headers: { etag: '"b"' }, body }));
    expect(await readItemFile(swapped.fetchFn, ID)).toBe("changed");
    expect([read, state.cancelled]).toEqual([false, true]);
  });
});
