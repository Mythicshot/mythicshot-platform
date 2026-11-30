// The DIRECT_UPLOADS switch (src/direct.ts) as both targets read it (Node only, where the Worker's
// reader can be called directly): exactly `on` is on; unset, empty and `off` are off without a word;
// anything else is off with the one line, never on, and never stops the site.
import { afterEach, describe, expect, it, vi } from "vitest";
import { DIRECT_UPLOADS_PROBLEM, directUploadsFromWorkerEnv } from "../src/direct.ts";
import { configFromEnv } from "../src/node/config.ts";

afterEach(() => vi.restoreAllMocks());

describe("DIRECT_UPLOADS", () => {
  it("on the Node target: on only for exactly on, and nothing stops the start", () => {
    expect(configFromEnv({ DIRECT_UPLOADS: "on" }).directUploads).toBe(true);
    for (const v of [undefined, "", "off", "On", "ON", " on", "yes", "true"]) {
      const env = v === undefined ? {} : { DIRECT_UPLOADS: v };
      expect(configFromEnv(env), String(v)).not.toHaveProperty("directUploads");
    }
  });

  it("on the Worker: on only for exactly on; a value of another kind is said once per isolate, and never repeated in the line", () => {
    const said: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void said.push(a.map(String).join(" ")));
    expect(directUploadsFromWorkerEnv({ DIRECT_UPLOADS: "on" })).toBe(true);
    expect(directUploadsFromWorkerEnv({})).toBe(false);
    expect(directUploadsFromWorkerEnv({ DIRECT_UPLOADS: "off" })).toBe(false);
    expect(said).toEqual([]);
    expect(directUploadsFromWorkerEnv({ DIRECT_UPLOADS: "enabled" })).toBe(false);
    expect(directUploadsFromWorkerEnv({ DIRECT_UPLOADS: "yes please" })).toBe(false);
    expect(said).toEqual([DIRECT_UPLOADS_PROBLEM]);
    expect(said.join("")).not.toMatch(/enabled|please/);
  });
});
