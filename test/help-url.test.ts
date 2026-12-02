// The HELP_URL setting (src/https-address.ts): the Help item of the account menu in the dashboard's
// bar. Read as DOWNLOAD_URL is, handed to the page in the session's answer only when set, and on the
// Workers runtime from the Worker's vars. Runs on both targets.
import { describe, expect, it } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { HELP_URL_UNUSABLE, helpUrlSetting } from "../src/https-address.ts";
import type { Config } from "../src/ports.ts";
import { send } from "./bundle.ts";
import { sessionOf } from "./fake-stripe.ts";

const HELP = "https://www.example.com/help/faq";

describe("the HELP_URL setting", () => {
  it("takes a strict https address of at most 300 characters; anything else is off, with one line that never holds the value", () => {
    expect(helpUrlSetting(undefined)).toEqual({ url: null, problem: null });
    expect(helpUrlSetting(" ")).toEqual({ url: null, problem: null });
    expect(helpUrlSetting(HELP)).toEqual({ url: HELP, problem: null });
    for (const bad of ["http://www.example.com/help", "javascript:alert(1)", "https://user:pw@www.example.com/", "https://www.example.com/a#b", `https://www.example.com/${"a".repeat(300)}`, 7]) {
      expect(helpUrlSetting(bad), String(bad)).toEqual({ url: null, problem: HELP_URL_UNUSABLE });
    }
    expect(HELP_URL_UNUSABLE).toContain("HELP_URL");
    expect(HELP_URL_UNUSABLE).not.toContain("example");
  });

  it("the session's answer carries help_url only when the setting is set", async () => {
    for (const [config, want] of [[{}, undefined], [{ helpUrl: HELP }, HELP]] as [Partial<Config>, string | undefined][]) {
      const { deps } = await makeDeps(config);
      const a = await seedAccount(deps, { admin: true, username: "boss" });
      const s = await sessionOf(deps, a.userId);
      const r = await send(deps, "GET", "/api/v1/session", { headers: { cookie: s.headers.cookie } });
      expect(r.status).toBe(200);
      expect(r.json.help_url).toBe(want);
      expect("help_url" in r.json).toBe(want !== undefined);
    }
  });

  it("the Worker's var reaches the config; one that cannot be used is left out, and the entry says it once per instance", async () => {
    const load = import.meta.glob("../src/cloudflare/entry.ts");
    const entry = (await load["../src/cloudflare/entry.ts"]()) as { depsFromEnv(env: Record<string, unknown>, hosts: null): { config: Record<string, unknown> } };
    const config = (env: Record<string, unknown>) => entry.depsFromEnv({ DB: {}, DRAFTS: {}, PUB: {}, ...env }, null).config;
    expect(config({ HELP_URL: HELP }).helpUrl).toBe(HELP);
    expect("helpUrl" in config({})).toBe(false);
    expect("helpUrl" in config({ HELP_URL: "http://www.example.com/" })).toBe(false);
    const source = (import.meta.glob("../src/cloudflare/entry.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>)["../src/cloudflare/entry.ts"];
    expect(source).toContain("    if (!helpSaid) {\n      const help = helpUrlSetting(env.HELP_URL);\n      if (help.problem !== null) {\n        helpSaid = true;\n        console.error(help.problem);\n      }\n    }");
  });
});
