// A small run for test/node-run-folder.test.ts: the probe, once in a forked worker and once in a
// thread, under the same globalSetup as the real configs. Not a suite of its own: started only by
// that test, with TEMP, TMP and TMPDIR pointing at a folder of the test's own.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["./test/run-folder.ts"],
    // The probe starts Node and Bash; under the full suite's load that took more than 5 s.
    testTimeout: 60_000,
    projects: [
      { extends: true, test: { name: "forks", include: ["test/fixtures/run-folder/*.fixture.ts"], pool: "forks" } },
      { extends: true, test: { name: "threads", include: ["test/fixtures/run-folder/*.fixture.ts"], pool: "threads" } },
    ],
  },
});
