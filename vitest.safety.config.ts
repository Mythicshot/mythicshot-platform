import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { unstable_readConfig } from "wrangler";
import { defineConfig } from "vitest/config";

// The safety copy's tests (safety/test/), on the Workers runtime with the three buckets of
// safety/wrangler.jsonc simulated locally, as vitest.cloudflare.config.ts does for the app.
// `npm run test:cf` runs this config after the app's.

const WRANGLER_CONFIG = fileURLToPath(new URL("./safety/wrangler.jsonc", import.meta.url));

/** The marker safety/test/harness.ts requires before it empties the three buckets. */
const LOCAL_STORAGE_MARKER = "local-simulated-storage";

/** True if any value anywhere under `node` is a `remote` setting other than false. */
function asksForRemote(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(asksForRemote);
  if (node === null || typeof node !== "object") return false;
  return Object.entries(node).some(([k, v]) => (k === "remote" && v !== false && v !== undefined) || asksForRemote(v));
}

export default defineConfig(() => {
  // The harness empties all three buckets before each test, which is only safe on the local
  // simulated bindings: remote bindings are switched off, and the marker is only handed over
  // if the Wrangler config asks for no remote binding either.
  const config = unstable_readConfig({ config: WRANGLER_CONFIG });
  const local = !asksForRemote(config);
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./safety/wrangler.jsonc" },
        remoteBindings: false,
        miniflare: {
          bindings: { ...(local ? { TEST_STORAGE_IS_LOCAL: LOCAL_STORAGE_MARKER } : {}) },
        },
      }),
    ],
    test: {
      include: ["safety/test/**/*.test.ts"],
      // The longest tests take about 10 s alone; with the self-test's suite beside them a run
      // of all seven files has taken 40 s for one of them.
      testTimeout: 90_000,
      // One temporary folder for the whole run, removed at its end (test/run-folder.ts).
      globalSetup: ["./test/run-folder.ts"],
    },
  };
});
