// The tour editor's build (scripts/editor-bundle.ts): the committed module carrying its script and
// stylesheet is what the sources build to, so the page always serves what the sources say.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EDITOR_ASSETS_MODULE, STAGE_FROM, STAGE_UNTIL, bundleEditor, editorAssetsModule, stageCss } from "../scripts/editor-bundle.ts";

describe("the editor build", () => {
  it("the committed editor module is what the sources build to", async () => {
    expect(readFileSync(EDITOR_ASSETS_MODULE, "utf8").replace(/\r\n/g, "\n"), "run npm run build:editor").toBe(await editorAssetsModule());
  }, 30_000);

  it("the bundle carries the player's own drawing and rules, and exposes no global", async () => {
    const { js } = await bundleEditor();
    expect(js.startsWith('"use strict";(()=>{') || js.startsWith("(()=>{")).toBe(true);
    // The shared rules (src/player/vendor/tour-core.js) by the names their callers reach them by, and the player's own parts.
    for (const name of ["placeCard", "cleanText", "parseBold", "dp-c-foot", "dp-notch", "dp-bubble", "200vmax"]) expect(js, name).toContain(name);
  }, 30_000);

  it("takes the player stylesheet's stage section only, and fails loudly when its markers move", () => {
    const css = readFileSync(new URL("../src/player/player.css", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const stage = stageCss(css);
    expect(stage).toContain(".dp-hole {");
    expect(stage).not.toContain(".dp-head {");
    expect(stage).not.toContain("html.dp-embed");
    expect(() => stageCss(css.replace(STAGE_FROM, ""))).toThrow();
    expect(() => stageCss(css.replace(STAGE_UNTIL, ""))).toThrow();
  });
});
