// The safety copy's Worker (docs/runbook-cloudflare.md, "A safety copy of the files"). It has
// no address and serves nothing: every request gets the same empty 404, whatever its path,
// even if someone gives the Worker a route. All its work is the scheduled run in run.ts.
import { readSettings, runSafetyCopy, type Buckets, type RunResult } from "./run.ts";

/** The bindings of safety/wrangler.jsonc. */
export type SafetyEnv = {
  LIVE_PRIVATE: R2Bucket;
  LIVE_PUBLIC: R2Bucket;
  COPY: R2Bucket;
  SAFETY_RETENTION_DAYS?: string;
  SAFETY_MAX_NEW_MISSING_PERCENT?: string;
  SAFETY_MIN_NEW_MISSING?: string;
  SAFETY_MAX_MARKED_PERCENT?: string;
  SAFETY_ALLOW_MASS_MISSING?: string;
  SAFETY_RELEASE_COUNT?: string;
  SAFETY_CALL_BUDGET?: string;
  SAFETY_SELF_TEST?: string;
};

/** The one line a run logs: counts only, and a key only for the first few failures. */
export function logLine(r: RunResult): string {
  if (r.outcome === "ran") return JSON.stringify({ ...r.summary, ...(r.leaseLost ? { leaseLost: true } : {}) });
  if (r.outcome === "busy") return JSON.stringify({ event: "safety-copy", busy: true, calls: r.calls });
  if (r.outcome === "misconfigured") return JSON.stringify({ event: "safety-copy", misconfigured: r.setting, calls: r.calls });
  return JSON.stringify({ event: "safety-copy", error: r.error, calls: r.calls });
}

/** One scheduled run on the given bindings and clock. */
export async function scheduledRun(env: SafetyEnv, now: () => number = Date.now): Promise<RunResult> {
  const settings = readSettings({
    SAFETY_RETENTION_DAYS: env.SAFETY_RETENTION_DAYS,
    SAFETY_MAX_NEW_MISSING_PERCENT: env.SAFETY_MAX_NEW_MISSING_PERCENT,
    SAFETY_MIN_NEW_MISSING: env.SAFETY_MIN_NEW_MISSING,
    SAFETY_MAX_MARKED_PERCENT: env.SAFETY_MAX_MARKED_PERCENT,
    SAFETY_ALLOW_MASS_MISSING: env.SAFETY_ALLOW_MASS_MISSING,
    SAFETY_RELEASE_COUNT: env.SAFETY_RELEASE_COUNT,
    SAFETY_CALL_BUDGET: env.SAFETY_CALL_BUDGET,
    SAFETY_SELF_TEST: env.SAFETY_SELF_TEST,
  });
  const buckets: Buckets = { livePrivate: env.LIVE_PRIVATE, livePublic: env.LIVE_PUBLIC, copy: env.COPY };
  const result = await runSafetyCopy(buckets, settings, now);
  const line = logLine(result);
  const loud = result.outcome !== "ran" || result.summary.failed > 0 || result.summary.suspicious.length > 0 || result.leaseLost;
  // console.error for anything that needs a look, so it stands out in the Worker's log.
  if (loud) console.error(line);
  else console.log(line);
  return result;
}

export default {
  async fetch(): Promise<Response> {
    return new Response(null, { status: 404 });
  },
  async scheduled(_controller: ScheduledController, env: SafetyEnv): Promise<void> {
    await scheduledRun(env);
  },
} satisfies ExportedHandler<SafetyEnv>;
