// The app's own static files on the Node server (card W4a): the clip editor's worker, carried in the
// build as a generated module (src/node/clip-worker-file.ts), so the server, its container and its
// cPanel archive have it inside dist/ with nothing more to copy. Answers it by its hashed path only.
import { CLIP_WORKER_PATH } from "../clip/assets.ts";
import type { StaticFiles } from "../ports.ts";
import { CLIP_WORKER_JS } from "./clip-worker-file.ts";

export function nodeStatics(): StaticFiles {
  const worker = new TextEncoder().encode(CLIP_WORKER_JS);
  return { get: async (path) => (path === CLIP_WORKER_PATH ? worker : null) };
}
