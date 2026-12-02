// The app's own static files on the Node server (card W4a): the clip editor's worker and the image
// editor's files (card I1), carried in the build as generated modules (src/node/clip-worker-file.ts,
// src/node/image-editor-files.ts), so the server, its container and its cPanel archive have them
// inside dist/ with nothing more to copy. Answers each by its hashed path only.
import { CLIP_WORKER_PATH } from "../clip/assets.ts";
import type { StaticFiles } from "../ports.ts";
import { CLIP_WORKER_JS } from "./clip-worker-file.ts";
import { IMAGE_EDITOR_FILES } from "./image-editor-files.ts";

export function nodeStatics(): StaticFiles {
  const files = new Map<string, Uint8Array>([[CLIP_WORKER_PATH, new TextEncoder().encode(CLIP_WORKER_JS)]]);
  for (const [path, b64] of Object.entries(IMAGE_EDITOR_FILES)) files.set(path, new Uint8Array(Buffer.from(b64, "base64")));
  return { get: async (path) => files.get(path) ?? null };
}
