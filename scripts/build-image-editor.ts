// npm run build:image-editor: regenerates the image editor's files (see scripts/image-editor-bundle.ts):
// src/image/assets.ts, src/node/image-editor-files.ts and its four files in static/dash/, removing only
// older files of its own there (the clip editor's worker beside them is left alone).
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IMAGE_ASSETS_MODULE, IMAGE_FILES_MODULE, IMAGE_FILE_NAME, STATIC_DASH_DIR, allFiles, bundleImageEditor, fileName, imageAssetsModule, imageFilesModule } from "./image-editor-bundle.ts";

const b = await bundleImageEditor();
writeFileSync(IMAGE_ASSETS_MODULE, imageAssetsModule(b));
writeFileSync(IMAGE_FILES_MODULE, imageFilesModule(b));
mkdirSync(STATIC_DASH_DIR, { recursive: true });
const names = allFiles(b).map(fileName);
for (const f of readdirSync(STATIC_DASH_DIR)) if (IMAGE_FILE_NAME.test(f) && !names.includes(f)) rmSync(join(STATIC_DASH_DIR, f));
for (const f of allFiles(b)) writeFileSync(join(STATIC_DASH_DIR, fileName(f)), f.bytes);
console.log(`wrote src/image/assets.ts, src/node/image-editor-files.ts and static/dash/ ${names.join(", ")} (script ${b.js.bytes.length} bytes, stylesheet ${b.css.bytes.length} bytes)`);
