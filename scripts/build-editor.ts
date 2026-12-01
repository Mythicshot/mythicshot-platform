// npm run build:editor: regenerates src/editor/assets.ts (see scripts/editor-bundle.ts).
import { writeFileSync } from "node:fs";
import { EDITOR_ASSETS_MODULE, editorAssetsModule } from "./editor-bundle.ts";

writeFileSync(EDITOR_ASSETS_MODULE, await editorAssetsModule());
console.log("wrote src/editor/assets.ts");
