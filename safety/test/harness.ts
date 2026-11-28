// Test only: the three local buckets of safety/wrangler.jsonc, and wrappers that count, fail
// or hold up calls, as test/harness.cloudflare.ts and test/counting.ts do for the app.
import { env } from "cloudflare:workers";
import { expect } from "vitest";
import { SENTINEL_KEY, STATE_KEY, STATUS_KEY, installMarkerKey, installMarkerText, runSafetyCopy, sentinelText, type Bucket, type Buckets, type RunResult, type Settings, type Summary } from "../run.ts";
import type { SafetyEnv } from "../entry.ts";

export const testEnv = env as unknown as SafetyEnv & { TEST_STORAGE_IS_LOCAL?: unknown };

/** The install id the tests' buckets are marked with. */
export const INSTALL_ID = "0123456789abcdef0123456789abcdef";

/** Writes the three install markers, as the operator does at setup. */
export async function markInstall(b: Buckets, id = INSTALL_ID): Promise<void> {
  await b.copy.put(SENTINEL_KEY, sentinelText(id));
  await b.livePrivate.put(installMarkerKey("private"), installMarkerText("private", id));
  await b.livePublic.put(installMarkerKey("public"), installMarkerText("public", id));
}

/**
 * Empties the three buckets, then writes the install markers as the operator does at setup
 * (`markers: false` leaves them out). Pointed at real buckets that would destroy an install's
 * copy, so it runs only when vitest.safety.config.ts has switched remote bindings off, found
 * no `remote` setting in safety/wrangler.jsonc and handed over the marker.
 */
export async function fresh(opts: { markers?: boolean } = {}): Promise<Buckets> {
  if (testEnv.TEST_STORAGE_IS_LOCAL !== "local-simulated-storage") {
    throw new Error("refusing to reset storage: the bindings are not known to be the local simulated ones");
  }
  const b = real();
  for (const bucket of [b.livePrivate, b.livePublic, b.copy]) {
    const keys = await keysOf(bucket, "", true);
    for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000));
  }
  if (opts.markers !== false) await markInstall(b);
  return b;
}

/**
 * Whether the self-test is on in the suites run both ways (describe.each([false, true])): it
 * sets DEFAULTS.selfTest, and keysOf and contents then leave the test's own objects out (their
 * keys hold r2-check/safety-test/), so those suites check the customers' files alike either way.
 * selftest.test.ts never sets it and sees every key.
 */
let selfTestShown = true;
export function useSelfTest(on: boolean): void {
  DEFAULTS.selfTest = on;
  selfTestShown = !on;
}
/**
 * True for the self-test's own objects only, by exact name and in their own bucket: a side's
 * test file in that side's live bucket, and in the copy bucket its copy, its restore request and
 * its answer. Never a marker under missing/, a test file in the wrong live bucket, or a customer
 * key that merely holds the text.
 */
function hidden(bucket: Bucket, k: string): boolean {
  if (selfTestShown) return false;
  return (["private", "public"] as const).some((side) => {
    const file = String.raw`r2-check/safety-test/\d{4}-\d{2}-\d{2}-${side}\.txt`;
    const live = side === "private" ? testEnv.LIVE_PRIVATE : testEnv.LIVE_PUBLIC;
    if (bucket === live) return new RegExp(`^${file}$`).test(k);
    if (bucket === testEnv.COPY) return new RegExp(`^(?:${side}|restore/${side}|restored/${side})/${file}$`).test(k);
    return false;
  });
}

/** A live bucket's keys other than the install marker's (r2-check/). */
export async function appKeysOf(bucket: Bucket): Promise<string[]> {
  return (await keysOf(bucket)).filter((k) => !k.startsWith("r2-check/"));
}

/** The buckets as bound. */
export function real(): Buckets {
  return { livePrivate: testEnv.LIVE_PRIVATE, livePublic: testEnv.LIVE_PUBLIC, copy: testEnv.COPY };
}

/** Every key in a bucket, under a prefix, sorted; `all` shows the self-test's too, whatever the suite. */
export async function keysOf(bucket: Bucket, prefix = "", all = false): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor });
    out.push(...page.objects.map((o) => o.key).filter((k) => all || !hidden(bucket, k)));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out.sort();
}

/**
 * Every object of a bucket as key, body text, content type, cache control and etag, but the
 * status file in the private live bucket, which every run rewrites on purpose (selftest.test.ts
 * checks it): a status file anywhere else is shown, and fails a comparison.
 */
export async function contents(bucket: Bucket, prefix = ""): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const k of await keysOf(bucket, prefix)) {
    if (k === STATUS_KEY && bucket === testEnv.LIVE_PRIVATE) continue;
    const o = await bucket.get(k);
    out[k] = `${await o!.text()}|${o!.httpMetadata?.contentType ?? ""}|${o!.httpMetadata?.cacheControl ?? ""}|${o!.etag}`;
  }
  return out;
}

export type BucketName = "livePrivate" | "livePublic" | "copy";

export type Hooks = {
  /**
   * Called before each call; may throw to make it fail, or return a promise to hold it up.
   * `options` is what a list call was given.
   */
  before?: (bucket: BucketName, method: keyof Bucket, key: string, options?: R2ListOptions) => void | Promise<void>;
};

/**
 * The buckets wrapped so every call is counted, independently of the run's own count, and
 * may be failed or held up by `hooks`. `log` names every call; `writes` only puts and deletes.
 */
export function wrapped(b: Buckets, hooks: Hooks = {}) {
  let n = 0;
  const log: string[] = [];
  const wrap = (name: BucketName, bucket: Bucket): Bucket => {
    const call = async <T>(method: keyof Bucket, key: string, go: () => Promise<T>, options?: R2ListOptions): Promise<T> => {
      n++;
      log.push(`${name}.${method} ${key}`);
      await hooks.before?.(name, method, key, options);
      return go();
    };
    return {
      list: (o) => call("list", o?.prefix ?? "", () => bucket.list(o), o),
      get: ((k: string, o?: R2GetOptions) => call("get", k, () => bucket.get(k, o))) as Bucket["get"],
      head: (k) => call("head", k, () => bucket.head(k)),
      put: ((k: string, v: never, o?: R2PutOptions) => call("put", k, () => bucket.put(k, v, o))) as Bucket["put"],
      delete: (k) => call("delete", Array.isArray(k) ? k.join(",") : k, () => bucket.delete(k)),
    };
  };
  return {
    buckets: { livePrivate: wrap("livePrivate", b.livePrivate), livePublic: wrap("livePublic", b.livePublic), copy: wrap("copy", b.copy) } as Buckets,
    calls: () => n,
    log,
    writes: () => log.filter((l) => /\.(put|delete) /.test(l)),
  };
}

/**
 * The settings the suites run with: the Worker's defaults, but with the self-test off, so the
 * suites written before it keep their exact keys and calls. selftest.test.ts turns it on.
 */
export const DEFAULTS: Settings = { retentionDays: 30, maxNewMissingPercent: 20, minNewMissing: 10, maxMarkedPercent: 25, allowMassMissingOn: null, releaseCount: null, callBudget: 40, selfTest: false };
export const DAY = 24 * 60 * 60_000;

export type RunOpts = { now?: () => number; settings?: Partial<Settings>; hooks?: Hooks; runId?: string };

/**
 * One run through the counting wrapper, checked against its budget; answers its summary.
 * Fails the test if the run did not get to run, or made more calls than the budget, or a
 * count that differs from the run's own.
 */
export async function runOnce(b: Buckets, opts: RunOpts = {}): Promise<Summary> {
  const r = await runCounted(b, opts);
  if (r.outcome !== "ran") throw new Error(`the run did not run: ${JSON.stringify(r)}`);
  return r.summary;
}

export async function runCounted(b: Buckets, opts: RunOpts = {}): Promise<RunResult> {
  const w = wrapped(b, opts.hooks);
  const settings = { ...DEFAULTS, ...opts.settings };
  const r = await runSafetyCopy(w.buckets, settings, opts.now ?? Date.now, opts.runId);
  expect(w.calls()).toBeLessThanOrEqual(settings.callBudget);
  expect(r.outcome === "ran" ? r.summary.calls : r.calls).toBe(w.calls());
  return r;
}

/** Runs until a run says the pass is finished; answers the summaries. */
export async function runToEnd(b: Buckets, opts: RunOpts = {}, most = 60): Promise<Summary[]> {
  const out: Summary[] = [];
  for (let i = 0; i < most; i++) {
    const s = await runOnce(b, opts);
    out.push(s);
    if (s.finished) return out;
  }
  throw new Error(`no finished pass in ${most} runs`);
}

/** The sum of one count over several summaries. */
export function total(list: Summary[], count: keyof Summary): number {
  return list.reduce((n, s) => n + (s[count] as number), 0);
}

/** A file as the app writes one: a content type and, for pictures, a cache line. */
export async function putFile(bucket: Bucket, key: string, body: string, contentType = "image/png", cacheControl?: string): Promise<void> {
  await bucket.put(key, body, { httpMetadata: cacheControl === undefined ? { contentType } : { contentType, cacheControl } });
}

/** A UTC date as YYYY-MM-DD. */
export function utcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The stored state, parsed. */
export async function stateOf(b: Buckets): Promise<Record<string, any>> {
  const o = await b.copy.get(STATE_KEY);
  return o === null ? {} : (JSON.parse(await o.text()) as Record<string, any>);
}

/** A side's object in hold/, parsed, or null. */
export async function sideOf(b: Buckets, side: "private" | "public"): Promise<Record<string, any> | null> {
  const o = await b.copy.get(`hold/${side}.json`);
  return o === null ? null : (JSON.parse(await o.text()) as Record<string, any>);
}

/** A side's hold, or null when it has none. */
export async function holdOf(b: Buckets, side: "private" | "public"): Promise<Record<string, any> | null> {
  return (await sideOf(b, side))?.held ?? null;
}
