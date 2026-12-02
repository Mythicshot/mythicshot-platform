// Reading the image's file for the editor (card I1), through the signed-in file route (src/media-file.ts),
// as one function over a fetch, so test/image-editor-read.test.ts drives it against a stand-in. A
// range at a time when the file is larger than one answer holds; every later round asks with If-Range
// and the first answer's ETag, so a file swapped meanwhile (another replace) is "changed", never a mix
// of two files. A request may go READ_IDLE_MS without progress (no answer yet, or no new bytes of its
// body): then it is aborted and the read is "failed", so the page never waits on it for good, while a
// large picture on a slow link still loads as long as its bytes keep coming.

export type Read = Blob | "locked" | "gone" | "signed_out" | "changed" | "failed";

type Body = { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> }; cancel(): Promise<void> };

/** What the reader needs of a fetch: the browser's own, or a stand-in. */
export type FetchLike = (
  url: string,
  init: { headers: Record<string, string>; credentials: "same-origin"; cache: "no-store"; redirect: "error"; referrerPolicy: "no-referrer"; signal: AbortSignal },
) => Promise<{ status: number; headers: { get(name: string): string | null }; body: Body | null; blob(): Promise<Blob> }>;

/** How long a request may go without progress: its answer, then each next chunk of its body. */
export const READ_IDLE_MS = 60_000;
/** The most rounds (answers) one read takes: a file needing more is a failure, never a short file. */
export const READ_ROUNDS = 100;

/** `p` within `ms`, else `onLate` runs and the promise rejects. */
function within<T>(p: Promise<T>, ms: number, onLate: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onLate();
      reject(new Error("no progress"));
    }, ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** A body read chunk by chunk, each chunk within `ms` of the last. */
async function readBody(r: Awaited<ReturnType<FetchLike>>, ms: number, abort: () => void): Promise<Blob> {
  if (r.body === null) return within(r.blob(), ms, abort);
  const reader = r.body.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await within(reader.read(), ms, () => {
      abort();
      void reader.cancel().catch(() => {});
    });
    if (done) break;
    if (value !== undefined) chunks.push(value);
  }
  return new Blob(chunks as unknown as ConstructorParameters<typeof Blob>[0]);
}

export async function readItemFile(fetchFn: FetchLike, id: string, idleMs = READ_IDLE_MS): Promise<Read> {
  const chunks: Blob[] = [];
  let from = 0;
  let etag: string | null = null;
  let total = -1;
  for (let round = 0; round < READ_ROUNDS; round++) {
    const headers: Record<string, string> = round === 0 ? {} : { range: `bytes=${from}-`, "if-range": etag ?? "" };
    const ctl = new AbortController();
    const abort = () => ctl.abort();
    let answer: { status: number; tag: string | null; range: string | null; body: Blob | null };
    try {
      const r = await within(fetchFn(`/api/v1/media/${id}/file`, { headers, credentials: "same-origin", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer", signal: ctl.signal }), idleMs, abort);
      const tag = r.headers.get("etag");
      // A later round that is not the rest of the same file (a whole answer, or another ETag): the file changed; its body is never read.
      const swapped = round > 0 && (r.status === 200 || r.status === 206) && (r.status !== 206 || tag !== etag);
      const ok = (r.status === 200 || r.status === 206) && !swapped;
      // An answer that carries no file to keep: its body is let go at once.
      if (!ok) await r.body?.cancel().catch(() => {});
      if (swapped) return "changed";
      answer = { status: r.status, tag, range: r.headers.get("content-range"), body: ok ? await readBody(r, idleMs, abort) : null };
    } catch {
      return "failed";
    }
    if (answer.status === 401) return "signed_out";
    if (answer.status === 402) return "locked";
    if (answer.status === 404) return "gone";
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
    if (from >= total) return new Blob(chunks);
  }
  // Out of rounds before the end of the file: never a short file.
  return "failed";
}
