// Reading the image's file for the editor (card I1), through the signed-in file route (src/media-file.ts),
// as one function over a fetch, so test/image-editor-read.test.ts drives it against a stand-in. A
// range at a time when the file is larger than one answer holds; every later round asks with If-Range
// and the first answer's ETag, so a file swapped meanwhile (another replace) is "changed", never a mix
// of two files. Every request and every body has READ_TIMEOUT_MS to arrive: a stalled one is aborted
// and the read is "failed", so the page never waits on it for good.

export type Read = Blob | "locked" | "gone" | "signed_out" | "changed" | "failed";

/** What the reader needs of a fetch: the browser's own, or a stand-in. */
export type FetchLike = (url: string, init: { headers: Record<string, string>; credentials: "same-origin"; cache: "no-store"; redirect: "error"; referrerPolicy: "no-referrer"; signal: AbortSignal }) => Promise<{ status: number; headers: { get(name: string): string | null }; blob(): Promise<Blob> }>;

/** How long one request (its answer and its body) may take. */
export const READ_TIMEOUT_MS = 60_000;

/** `work` within `ms`, else the controller is aborted and the promise rejects. */
function within<T>(work: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctl.abort();
      reject(new Error("timed out"));
    }, ms);
  });
  return Promise.race([work(ctl.signal), late]).finally(() => clearTimeout(timer));
}

export async function readItemFile(fetchFn: FetchLike, id: string, timeoutMs = READ_TIMEOUT_MS): Promise<Read> {
  const chunks: Blob[] = [];
  let from = 0;
  let etag: string | null = null;
  let total = -1;
  for (let round = 0; round < 100; round++) {
    const headers: Record<string, string> = round === 0 ? {} : { range: `bytes=${from}-`, "if-range": etag ?? "" };
    let answer: { status: number; tag: string | null; range: string | null; body: Blob | null };
    try {
      answer = await within(async (signal) => {
        const r = await fetchFn(`/api/v1/media/${id}/file`, { headers, credentials: "same-origin", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer", signal });
        const ok = r.status === 200 || r.status === 206;
        return { status: r.status, tag: r.headers.get("etag"), range: r.headers.get("content-range"), body: ok ? await r.blob() : null };
      }, timeoutMs);
    } catch {
      return "failed";
    }
    if (answer.status === 401) return "signed_out";
    if (answer.status === 402) return "locked";
    if (answer.status === 404) return "gone";
    if (round > 0 && (answer.status !== 206 || answer.tag !== etag)) return "changed";
    if (answer.status === 200 && round === 0 && answer.body !== null) return answer.body;
    if (answer.status !== 206 || answer.body === null) return "failed";
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(answer.range ?? "");
    if (range === null || Number(range[1]) !== from || Number(range[2]) < from) return "failed";
    if (total >= 0 && Number(range[3]) !== total) return "changed";
    total = Number(range[3]);
    etag = answer.tag;
    if (answer.body.size !== Number(range[2]) - from + 1) return "failed";
    chunks.push(answer.body);
    from = Number(range[2]) + 1;
    if (from >= total) break;
  }
  return new Blob(chunks);
}
