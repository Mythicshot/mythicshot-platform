// The image editor's read of its file (src/image/read-file.ts, card I1) against a stand-in fetch: whole,
// by ranges, a file swapped between rounds, the refusals, and the time limit: a request or a body that
// never arrives is aborted and the read is "failed", so the page always gets an answer.
import { describe, expect, it } from "vitest";
import { readItemFile, type FetchLike } from "../src/image/read-file.ts";

const ID = `med_${"a".repeat(24)}`;
type Answer = { status: number; headers?: Record<string, string>; bytes?: number; blob?: () => Promise<Blob> };

function stand(answers: (round: number, headers: Record<string, string>, signal: AbortSignal) => Answer | Promise<Answer>) {
  let round = 0;
  const seen: { headers: Record<string, string>; aborted: () => boolean }[] = [];
  const fetchFn: FetchLike = async (_url, init) => {
    seen.push({ headers: init.headers, aborted: () => init.signal.aborted });
    const a = await answers(round++, init.headers, init.signal);
    return { status: a.status, headers: { get: (k: string) => a.headers?.[k] ?? null }, blob: a.blob ?? (async () => new Blob([new Uint8Array(a.bytes ?? 0)])) };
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
});
