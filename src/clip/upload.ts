// Sending the new clip (card W4a), or the new picture of the image editor (card I1): the steps after
// the browser made it, as one function over the dashboard's request helper, so
// test/clip-upload.test.ts drives every path against a stand-in. Written for clips; an image takes
// the same steps with its own kind and type, no duration, and a preview only when it had one.
//
// "Replace this clip": POST /api/v1/media/{id}/replace, every part THROUGH THE SITE in 2 MB parts
// (PUT /api/v1/media/{rid}/parts/{n}), the preview, the commit with the replace's id: the clip counts as
// replaced only when its last_replace is the replace this run created, as the commit's answer says or,
// when that answer did not come, as the item read back says.
// "Save as a new clip": the same with POST /api/v1/media, the original's title, and who may view it
// kept no wider than the original (a public clip makes a public one, any other one only the owner's).
//
// Nothing is left half-done: a run that stops before its commit (Cancel, a refusal, a lost
// connection) deletes what it created; a commit whose answer was lost is sent again (it answers the
// same each time) and, failing that, decided by reading the item: replaced, or given up and deleted.

/** The dashboard's request helper (Dash.api in src/dash/script.ts): an answer, or a rejection when no answer came. */
export type Api = (method: string, path: string, body?: unknown) => Promise<{ status: number; data: unknown; retryAfter: string | null }>;

export type UploadInput = {
  mode: "replace" | "new";
  /** The item's kind: a clip (an MP4) or an image (a PNG or a JPEG). */
  kind: "clip" | "image";
  /** The new file's type, as POST /api/v1/media takes it. */
  contentType: string;
  /** The item being edited. */
  itemId: string;
  title: string | null;
  /** Who may view the item being edited ("public", "people" or "me"). */
  access: string;
  /** Whether the item being edited carries the trial stamp, which its pixels keep. */
  stamped: boolean;
  file: Blob;
  /** The new preview picture; null sends none (an item replaced without one then has none). */
  preview: Blob | null;
  width: number;
  height: number;
  /** A clip's length; null for an image. */
  durationMs: number | null;
  /**
   * For a replace: the item's last_replace as read when the editor opened it (null: never replaced),
   * sent with the commit (if_last_replace), so a file made from an older version never takes the place
   * of a newer one (409 changed, and the replace is given up). Left out, the commit has no body.
   */
  ifLastReplace?: string | null;
};

/** Why a run did not finish: each has its plain line on the page. */
export type UploadFailure =
  | "storage_full"
  | "too_large"
  | "too_large_to_restrict"
  | "too_many_replaces"
  | "changed"
  | "rate_limited"
  | "read_only"
  | "gone"
  | "signed_out"
  | "terms"
  | "unconfirmed"
  | "cancelled"
  | "failed";

/** `replaced`: for a replace, the replace now the item's last (the version a later save starts from). */
export type UploadResult = { ok: true; id: string; replaced?: string } | { ok: false; reason: UploadFailure; retryAfter: number | null };

export type UploadOptions = {
  /** Asked between steps; true stops the run before its commit (and deletes what it made). */
  cancelled?: () => boolean;
  /** Bytes sent so far and in all. */
  progress?: (sent: number, total: number) => void;
  /** Called once the commit is about to be sent: from then on the run cannot be cancelled. */
  committing?: () => void;
  /**
   * Asked once, right before the commit, after every part is sent: a reason to stop (the run is given
   * up, as for any refusal) or null to commit. "Save as a new …" reads the item again here.
   */
  beforeCommit?: () => Promise<UploadFailure | null>;
  /** Called with the id of what this run created, as soon as it exists: the page gives it up if the tab is closed mid-run. */
  created?: (id: string) => void;
  /** Waits between tries (tests pass one that does not wait). */
  sleep?: (ms: number) => Promise<void>;
};

/** The size of every part but the last (PART_BYTES in src/limits.ts). */
export const PART_SIZE = 2_000_000;
/** How many times a step is tried when no answer came or the server failed (5xx). The two creates are never tried again. */
export const TRIES = 3;
/** How many times a part or the preview is sent again after it lost its place to another send of itself (409 superseded). */
export const SUPERSEDED_TRIES = 3;

type Answer = { status: number; data: unknown; retryAfter: string | null };

const codeOf = (a: Answer) => (a.data !== null && typeof a.data === "object" && typeof (a.data as { error?: unknown }).error === "string" ? (a.data as { error: string }).error : "");

/** The failure an answer of a create, a part, the preview or the commit stands for. */
export function failureOf(a: Answer): UploadFailure {
  const code = codeOf(a);
  if (a.status === 401) return "signed_out";
  if (code === "terms_required") return "terms";
  if (code === "storage_full") return "storage_full";
  if (code === "media_too_large" || code === "too_large") return "too_large";
  if (code === "too_large_to_restrict") return "too_large_to_restrict";
  if (code === "too_many_replaces") return "too_many_replaces";
  if (code === "changed") return "changed";
  if (a.status === 429) return "rate_limited";
  if (code === "subscription_ended") return "read_only";
  if (a.status === 404) return "gone";
  return "failed";
}

function seconds(a: Answer): number | null {
  const n = a.retryAfter === null ? NaN : Number(a.retryAfter);
  return Number.isFinite(n) && n >= 0 ? Math.ceil(n) : null;
}

export async function upload(api: Api, input: UploadInput, opts: UploadOptions = {}): Promise<UploadResult> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const cancelled = opts.cancelled ?? (() => false);
  const fail = (reason: UploadFailure, a?: Answer): UploadResult => ({ ok: false, reason, retryAfter: a === undefined ? null : seconds(a) });

  /** One request, tried again after a pause when no answer came or the server failed; null when it never answered. */
  async function attempt(method: string, path: string, body?: unknown): Promise<Answer | null> {
    for (let i = 0; i < TRIES; i++) {
      try {
        const a = await api(method, path, body);
        if (a.status < 500 || i === TRIES - 1) return a;
      } catch {
        if (i === TRIES - 1) return null;
      }
      await sleep(1000 * (i + 1));
    }
    return null;
  }

  /** Deletes what this run created; best effort (an unfinished upload is swept by the site after a day anyway). */
  async function giveUp(id: string): Promise<void> {
    for (let i = 0; i < TRIES; i++) {
      const a = await attempt("DELETE", `/api/v1/media/${id}`);
      if (a !== null && (a.status === 204 || a.status === 404)) return;
      await sleep(1000 * (i + 1));
    }
  }

  const bytes = input.file.size;
  const file = { content_type: input.contentType, bytes, width: input.width, height: input.height, ...(input.durationMs === null ? {} : { duration_ms: Math.max(1, Math.round(input.durationMs)) }), stamped: input.stamped };
  // A create is sent once and never again: a lost answer may have made a row, and a second send would
  // make another (each counts against the storage and the open replaces until it is swept). No answer,
  // or a failure of the server, is "unconfirmed": what happened is not known.
  const [method, path, body] =
    input.mode === "replace"
      ? (["POST", `/api/v1/media/${input.itemId}/replace`, file] as const)
      : (["POST", "/api/v1/media", { kind: input.kind, ...file, ...(input.title === null ? {} : { title: input.title }), ...(input.access === "public" ? {} : { access: "me", viewers: [] }) }] as const);
  let create: Answer | null = null;
  try {
    create = await api(method, path, body);
  } catch {
    create = null;
  }
  if (create === null || create.status >= 500) return fail("unconfirmed");
  const rid = create.status === 201 && create.data !== null && typeof create.data === "object" ? (create.data as { id?: unknown }).id : undefined;
  if (typeof rid !== "string" || !/^med_[0-9a-f]{24}$/.test(rid)) return fail(failureOf(create), create);

  opts.created?.(rid);
  const stop = async (reason: UploadFailure, a?: Answer): Promise<UploadResult> => {
    // Signed out, or held for the terms: no request of this session can delete it now; the site sweeps it after a day.
    if (reason !== "signed_out" && reason !== "terms") await giveUp(rid);
    return fail(reason, a);
  };
  /** A part or the preview: sent again, at most SUPERSEDED_TRIES times, while it loses its place to another send of itself. */
  async function sendFile(path: string, data: Blob): Promise<Answer | null> {
    for (let i = 0; ; i++) {
      const a = await attempt("PUT", path, data);
      if (a === null || a.status === 204 || codeOf(a) !== "superseded" || i >= SUPERSEDED_TRIES) return a;
    }
  }

  const commitBody = input.mode === "replace" && input.ifLastReplace !== undefined ? { if_last_replace: input.ifLastReplace } : undefined;
  const parts = Math.ceil(bytes / PART_SIZE);
  opts.progress?.(0, bytes);
  for (let n = 0; n < parts; n++) {
    if (cancelled()) return stop("cancelled");
    const a = await sendFile(`/api/v1/media/${rid}/parts/${n}`, input.file.slice(n * PART_SIZE, Math.min(bytes, (n + 1) * PART_SIZE)));
    if (a === null) return stop("failed");
    if (a.status !== 204) return stop(failureOf(a), a);
    opts.progress?.(Math.min(bytes, (n + 1) * PART_SIZE), bytes);
  }
  if (cancelled()) return stop("cancelled");
  if (input.preview !== null) {
    const pv = await sendFile(`/api/v1/media/${rid}/preview`, input.preview);
    if (pv === null) return stop("failed");
    if (pv.status !== 204) return stop(failureOf(pv), pv);
    if (cancelled()) return stop("cancelled");
  }

  if (opts.beforeCommit !== undefined) {
    let why: UploadFailure | null;
    try {
      why = await opts.beforeCommit();
    } catch {
      why = "failed";
    }
    // Its own reasons, signed out or the terms waiting, included: what this run made is still given up if a
    // delete can be sent (one that fails is left to the site's sweep).
    if (why !== null) {
      await giveUp(rid);
      return fail(why);
    }
    // A Cancel pressed while it was asked (its read may take a while) is taken before the commit.
    if (cancelled()) return stop("cancelled");
  }
  opts.committing?.();
  let done: Answer | null = null;
  for (let i = 0; i < TRIES; i++) {
    done = await attempt("POST", `/api/v1/media/${rid}/commit`, commitBody);
    // A part sent again at that moment: the commit once more after a pause.
    if (done !== null && done.status === 409 && codeOf(done) === "incomplete" && i < TRIES - 1) {
      await sleep(1000);
      continue;
    }
    break;
  }
  if (input.mode === "new") {
    if (done !== null && done.status === 200) return { ok: true, id: rid };
    if (done === null || done.status >= 500) {
      // The answer was lost, or the server failed every try: the new item is there if the site knows it as finished.
      const seen = await attempt("GET", `/api/v1/media/${rid}`);
      if (seen !== null && seen.status === 200 && (seen.data as { state?: unknown } | null)?.state === "online") return { ok: true, id: rid };
      if (seen === null || seen.status >= 500) return fail("unconfirmed");
      if (seen.status === 401 || codeOf(seen) === "terms_required") return fail(failureOf(seen), seen);
      return stop("failed");
    }
    return stop(failureOf(done), done);
  }
  // A replace: confirmed only by the item naming this replace as its last, in the commit's own answer or, failing that, read back.
  if (done !== null && done.status === 200 && (done.data as { last_replace?: unknown } | null)?.last_replace === rid) return { ok: true, id: input.itemId, replaced: rid };
  if (done !== null && done.status !== 200 && !(done.status >= 500)) {
    if (done.status === 404) return fail("gone", done);
    return stop(failureOf(done), done);
  }
  const item = await attempt("GET", `/api/v1/media/${input.itemId}`);
  // No answer, or the server failing: whether it was saved is not known (never "nothing was changed").
  if (item === null || item.status >= 500) return fail("unconfirmed");
  if (item.status === 401 || codeOf(item) === "terms_required") return fail(failureOf(item), item);
  if (item.status === 200 && (item.data as { last_replace?: unknown } | null)?.last_replace === rid) return { ok: true, id: input.itemId, replaced: rid };
  if (item.status === 404) return fail("gone", item);
  // Not swapped in: the replace is given up, and the clip is as it was.
  return stop(done === null ? "failed" : failureOf(done), done ?? undefined);
}
