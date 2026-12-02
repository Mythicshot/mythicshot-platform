// The app's own static files on Cloudflare (card W4a): Workers Static Assets uploads static/ with
// each deploy (wrangler.jsonc "assets", run_worker_first), and the Worker reads a file through the
// ASSETS binding here, so every answer still goes through the app and carries its headers. Only a
// path of the shape the app names is asked for; anything else is no file.
import type { StaticFiles } from "../ports.ts";

/** A file under /dash/ named by its content: the clip editor's worker, and the image editor's script, stylesheet, font and font licence. */
const PATH = /^\/dash\/[a-z][a-z0-9-]*\.[0-9a-f]{16}\.(?:js|css|ttf|txt)$/;

export class AssetStatics implements StaticFiles {
  constructor(private readonly assets: Fetcher) {}

  async get(path: string): Promise<Uint8Array | null> {
    if (!PATH.test(path)) return null;
    const r = await this.assets.fetch(new Request(`https://assets.invalid${path}`));
    if (!r.ok) {
      await r.body?.cancel();
      return null;
    }
    return new Uint8Array(await r.arrayBuffer());
  }
}
