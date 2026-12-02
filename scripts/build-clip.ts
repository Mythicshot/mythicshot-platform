// npm run build:clip: regenerates the clip editor's files (see scripts/clip-bundle.ts): src/clip/assets.ts,
// src/node/clip-worker-file.ts and static/dash/clip-worker.<hash>.js, removing any older worker file there
// (only its own: the image editor's files beside it are another build's, scripts/build-image-editor.ts).
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLIP_ASSETS_MODULE, CLIP_WORKER_MODULE, STATIC_DASH_DIR, bundleClip, clipAssetsModule, clipWorkerModule, workerFileName } from "./clip-bundle.ts";

const b = await bundleClip();
writeFileSync(CLIP_ASSETS_MODULE, clipAssetsModule(b));
writeFileSync(CLIP_WORKER_MODULE, clipWorkerModule(b));
mkdirSync(STATIC_DASH_DIR, { recursive: true });
const name = workerFileName(b);
for (const f of readdirSync(STATIC_DASH_DIR)) if (/^clip-worker\.[0-9a-f]{16}\.js$/.test(f) && f !== name) rmSync(join(STATIC_DASH_DIR, f));
writeFileSync(join(STATIC_DASH_DIR, name), b.worker);
console.log(`wrote src/clip/assets.ts, src/node/clip-worker-file.ts and static/dash/${name} (${Buffer.byteLength(b.worker)} bytes)`);
