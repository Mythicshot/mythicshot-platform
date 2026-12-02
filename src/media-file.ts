// An item's own file for its signed-in owner (Plan 18b, card W4a; images from Plan 18c, card I1):
// GET /api/v1/media/{id}/file, which the clip editor (src/dash/clip.ts) reads a clip through to make
// it again in the browser, and the image editor (src/dash/image-editor.ts) reads an image through to
// draw on it. Before it no signed-in route answered an item's bytes, and the public file is on
// another address (the media address) whose cookies the dashboard does not have.
//
// Who may read it: a session of the item's own workspace, checked on every request exactly as the
// item's details are (requireAuth, then the item by its id AND the caller's workspace): another
// workspace's item and one that is not online (unfinished, a replace, closing) answer as an item that
// never existed. A token is refused (401): this is the dashboard's route; a program
// with a token has the item's link. On a site with billing it is part of the editor, so a workspace
// without a paid plan gets 402 editor_not_in_plan for its own clips; the plan is asked after the item,
// as the tour editor's routes ask it, so another workspace's id is 404 first, for everyone alike
// (editorStanding, the tour editor's one rule). A site without billing answers everyone.
//
// What it answers: the file from its current parts, never cached anywhere (private, no-store), read
// from the private store through the app (nothing here names a storage or public bucket address),
// with a policy that runs nothing and a resource policy that keeps other sites from embedding it.
// Range is honoured as on the public file route (src/media-serve.ts: one range, a 416 past the end, a
// list or a malformed header the whole file). One answer reads at most FILE_ANSWER_PARTS parts, so a
// request stays within the call budget (src/budget.ts) whatever the item's size: a longer range is
// shortened and its Content-Range says so, and a request without Range for an item of more parts is
// answered as the range from its first byte (206). Every answer carries an ETag naming this exact
// file (its type, size and the keys of its parts, which a replace's commit all changes), so a reader
// that asks for the rest with If-Range gets the rest of the same file, or the whole new one when a
// replace swapped it meanwhile; an If-Range that names no other validator asks for the whole file.
import type { Hono } from "hono";
import { requireAuth } from "./auth.ts";
import { editorStanding } from "./billing.ts";
import { SUBREQUEST_BUDGET } from "./budget.ts";
import { apiError } from "./http.ts";
import { ITEM_ID, objectKey } from "./media.ts";
import { at0041 } from "./media-replace.ts";
import { capRange, parseRange, partsCovered, rangeStream, type FilePart } from "./media-serve.ts";
import type { Deps } from "./ports.ts";

/**
 * Calls before any part, each at its worst: the session (up to 3, src/auth.ts), the item and its parts
 * (2 on a database before migration 0041), and the plan (editorStanding's one read, made again for each
 * of the two migrations it falls back across, 0044 and 0045: up to 4).
 */
export const FILE_LOOKUP_CALLS = 3 + 2 + 4;
/** The most parts one answer reads: the rest of the call budget. */
export const FILE_ANSWER_PARTS = SUBREQUEST_BUDGET - FILE_LOOKUP_CALLS;

/** The headers of every answer with or about the file. */
export const FILE_HEADERS = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
  "accept-ranges": "bytes",
} as const;

/** The types each kind answers, by the type its row holds (sniffed from its bytes at upload), with the name of the attachment. */
const TYPES: Record<string, { mime: string; name: string }> = {
  "video/mp4": { mime: "video/mp4", name: "clip.mp4" },
  "image/gif": { mime: "image/gif", name: "clip.gif" },
  "image/png": { mime: "image/png", name: "image.png" },
  "image/jpeg": { mime: "image/jpeg", name: "image.jpg" },
};

const noItem = () => apiError(404, "not_found", "no such item");

/** The online item (a clip or an image) of this workspace with this id and its current parts, in one statement, or null for anything else alike. */
async function itemFile(deps: Deps, workspaceId: string, id: string): Promise<{ contentType: string; bytes: number; parts: FilePart[] } | null> {
  const row = await at0041((has) =>
    deps.db.first<{ id: string; content_type: string; bytes: number; parts: number; objects: string }>(
      `SELECT m.id, m.content_type, m.bytes, m.parts,
              json((SELECT json_group_array(json_array(o.n, o.claim, o.bytes, ${has ? "o.home" : "NULL"})) FROM media_object o WHERE o.media_id = m.id AND o.current = 1 AND o.n >= 0)) AS objects
         FROM media m WHERE m.id = ? AND m.workspace_id = ? AND m.state = 'online' AND m.kind IN ('clip', 'image')`,
      [id, workspaceId],
    ),
  );
  if (row === null || TYPES[row.content_type] === undefined) return null;
  const parts = (JSON.parse(row.objects) as [number, string, number, string | null][]).map(([n, claim, bytes, home]) => ({ n, claim, bytes, home })).sort((a, b) => a.n - b.n);
  // Only a whole file: every part once, in order, adding up to the item's bytes (a part being swapped at that moment answers as no item for this one request).
  if (parts.length !== row.parts || parts.length === 0 || parts.some((p, i) => p.n !== i) || parts.reduce((s, p) => s + p.bytes, 0) !== row.bytes) return null;
  return { contentType: row.content_type, bytes: row.bytes, parts: parts.map((p) => ({ key: objectKey(row.id, { n: p.n, claim: p.claim, ext: null, home: p.home }), bytes: p.bytes })) };
}

/** The file's validator: a digest of its type, size and part keys, from which nothing of a key can be read back. */
async function fileTag(row: { contentType: string; bytes: number; parts: FilePart[] }): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`clip-file:${row.contentType}:${row.bytes}:${row.parts.map((p) => p.key).join(",")}`)));
  let hex = "";
  for (const b of digest.subarray(0, 16)) hex += b.toString(16).padStart(2, "0");
  return `"${hex}"`;
}

export function mediaFileRoutes(app: Hono, deps: Deps): void {
  app.get("/api/v1/media/:id/file", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    const id = c.req.param("id");
    if (!ITEM_ID.test(id)) return noItem();
    const row = await itemFile(deps, auth.workspaceId, id);
    if (row === null) return noItem();
    // The plan after the item, as the tour editor's routes have it: another workspace's id is no item for everyone alike.
    if ((await editorStanding(deps, auth.workspaceId, false)) !== "allowed") {
      return apiError(402, "editor_not_in_plan", "editing in the browser is part of a paid plan; this workspace has none (it is on its trial, or its subscription has ended)");
    }
    const type = TYPES[row.contentType];
    const size = row.bytes;
    const etag = await fileTag(row);
    const headers: Record<string, string> = { ...FILE_HEADERS, "content-type": type.mime, "content-disposition": `attachment; filename="${type.name}"`, etag };
    let ask = parseRange(c.req.header("range") ?? null, size);
    const ifRange = c.req.header("if-range");
    if (ifRange !== undefined && ifRange.trim() !== etag) ask = { kind: "full" };
    if (ask.kind === "unsatisfiable") return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${size}` } });
    const start = ask.kind === "range" ? ask.start : 0;
    const asked = ask.kind === "range" ? ask.end : size - 1;
    const end = capRange(row.parts, start, asked, FILE_ANSWER_PARTS);
    const partial = ask.kind === "range" || end < size - 1;
    if (partial) headers["content-range"] = `bytes ${start}-${end}/${size}`;
    headers["content-length"] = String(end - start + 1);
    const status = partial ? 206 : 200;
    if (c.req.method === "HEAD") return new Response(null, { status, headers });
    // The first part is read before answering, so a missing object is a failure, not a cut-off answer.
    const firstPart = row.parts[partsCovered(row.parts, start, end).first];
    const first = await deps.drafts.get(firstPart.key);
    if (first === null || first.size !== firstPart.bytes) {
      await first?.body.cancel().catch(() => {});
      console.error("media file: a part of an online item is missing or has the wrong length");
      return apiError(500, "file_unavailable", "the item's file cannot be read right now; try again later");
    }
    return new Response(rangeStream(deps.drafts, row.parts, start, end, first), { status, headers });
  });
}
