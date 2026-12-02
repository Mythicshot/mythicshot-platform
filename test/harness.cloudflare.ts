import { ALWAYS_PRESENT, BufferedLog, RECEIPT_PREFIX, withReceipts } from "../src/deletion-receipts.ts";
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { D1Db } from "../src/cloudflare/db.ts";
import { R2DirectStore, R2FileStore } from "../src/cloudflare/files.ts";
import { directSettings } from "../src/direct.ts";
import type { Config, Deps, DirectStore } from "../src/ports.ts";
import { decidePresigned } from "./presigned-put-check.ts";
import { newId } from "../src/auth.ts";
import { createWorkspace, workspaceStatements } from "../src/workspaces.ts";
import { background as trackBackground, checkAtEndOfTest } from "./background.ts";
import { counted } from "./counting.ts";
import { AssetStatics } from "../src/cloudflare/statics.ts";
import { FakeMailer } from "./fake-mail.ts";

type TestEnv = Env & { TEST_MIGRATIONS: D1Migration[]; TEST_STORAGE_IS_LOCAL?: unknown };
const testEnv = env as TestEnv;

/**
 * reset() drops every table and deletes every object. Pointed at real bindings that
 * would destroy an install's data, so it runs only when vitest.cloudflare.config.ts
 * has switched remote bindings off, found no `remote` setting in wrangler.jsonc and
 * handed over this marker. Anything else, including a missing marker, refuses.
 */
function assertLocalStorage(): void {
  if (testEnv.TEST_STORAGE_IS_LOCAL !== "local-simulated-storage") {
    throw new Error("refusing to reset storage: the bindings are not known to be the local simulated ones");
  }
}

/** Every key in a test bucket. Test-only: app code never lists a bucket. */
async function listAll(bucket: R2Bucket): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ cursor });
    keys.push(...page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys.sort();
}

/** A bucket's keys but the deletion receipts (src/deletion-receipts.ts), which every delete writes and the suites look at apart. */
async function filesOf(bucket: R2Bucket): Promise<string[]> {
  return (await listAll(bucket)).filter((k) => !k.startsWith(RECEIPT_PREFIX));
}

/** Empties the test database and buckets, then applies the migrations from scratch (only those `keep` takes, when given). */
async function reset(keep?: (name: string) => boolean): Promise<void> {
  assertLocalStorage();
  for (const bucket of [testEnv.DRAFTS, testEnv.PUB]) {
    const keys = await listAll(bucket);
    for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000));
  }
  const tables = await testEnv.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'",
  ).all<{ name: string }>();
  if (tables.results.length > 0) {
    await testEnv.DB.batch([
      testEnv.DB.prepare("PRAGMA defer_foreign_keys = ON"),
      ...tables.results.map((t) => testEnv.DB.prepare(`DROP TABLE "${t.name.replaceAll('"', '""')}"`)),
    ]);
  }
  await applyD1Migrations(testEnv.DB, keep === undefined ? testEnv.TEST_MIGRATIONS : testEnv.TEST_MIGRATIONS.filter((m) => keep(m.name)));
}

/** The names the D1 migrations table records, in the order they were applied. */
async function appliedNames(): Promise<string[]> {
  return (await testEnv.DB.prepare("SELECT name FROM d1_migrations ORDER BY id").all<{ name: string }>()).results.map((r) => r.name);
}

/**
 * Deps as makeDeps gives them, on a database that has only the migrations `keep` takes, as a
 * site that has not applied the others yet. `migrate()` then applies the rest the way this
 * target's own runner does (applyD1Migrations, which follows `wrangler d1 migrations apply`:
 * every file whose name is not on record, in name order) and answers what it applied.
 */
export async function makeDepsBefore(keep: (name: string) => boolean, config?: Partial<Config>, opts: MakeOptions = {}) {
  const made = await makeDeps(config, opts, keep);
  return {
    ...made,
    applied: appliedNames,
    migrate: async (): Promise<string[]> => {
      const before = await appliedNames();
      await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
      return (await appliedNames()).filter((n) => !before.includes(n));
    },
  };
}

/**
 * `mail: false` gives deps with mail off exactly as a live site has it: no `deps.mail` at
 * all, so `mailOf` gives the mailer that is off. By default the deps carry the fake mailer.
 */
export type MakeOptions = { mail?: boolean };

/** Deps on the test D1 database and R2 buckets, emptied and migrated. */
export async function makeDeps(config?: Partial<Config>, opts: MakeOptions = {}, keep?: (name: string) => boolean) {
  await reset(keep);
  const c = counted(new D1Db(testEnv.DB), new R2FileStore(testEnv.DRAFTS), new R2FileStore(testEnv.PUB));
  const mail = new FakeMailer();
  const background = trackBackground();
  // As the Worker's entry makes them: every delete is recorded for a deletion receipt (src/deletion-receipts.ts),
  // written when a test calls flushReceipts, as the entry does at the end of an invocation, as on a site with the safety copy set up.
  const receiptLog = new BufferedLog(c.drafts, ALWAYS_PRESENT);
  const stores = withReceipts(c.drafts, c.pub, receiptLog);
  const deps: Deps = {
    db: c.db,
    drafts: stores.drafts,
    pub: stores.pub,
    config: { publicImageBase: "", setupCode: null, ...config },
    now: () => Date.now(),
    ...(opts.mail === false ? {} : { mail }),
    defer: background.defer,
    // The app's own static files through the ASSETS binding, as the Worker reads them (src/cloudflare/statics.ts).
    statics: new AssetStatics(testEnv.ASSETS),
  };
  // The test that made these deps fails if it ends with deferred work still running.
  checkAtEndOfTest(background);
  return {
    deps,
    /**
     * The mailer of these deps: it keeps every mail it is handed and contacts nothing. Not
     * counted in `calls`. With `mail: false` the deps carry no mailer and this one stays empty.
     */
    mail,
    /** Resolves when all work deferred so far has ended. A failure of that work is the fixed line, as on a real target. */
    settle: () => background.settle(),
    draftKeys: () => filesOf(testEnv.DRAFTS),
    publicKeys: () => filesOf(testEnv.PUB),
    /** Writes the deletion receipts gathered so far, as the Worker's entry does at the end of an invocation. */
    flushReceipts: () => receiptLog.flush(),
    /** The deletion receipts written so far, in the private bucket. */
    receiptKeys: async () => (await listAll(testEnv.DRAFTS)).filter((k) => k.startsWith(RECEIPT_PREFIX)),
    calls: c.calls,
  };
}

/**
 * A workspace with its owner and one token, made through createWorkspace. Each owner
 * gets a fresh address, since an email belongs to one user only.
 */
export async function seedWorkspace(deps: Deps, name: string): Promise<{ workspaceId: string; token: string }> {
  return createWorkspace(deps, name, `owner-${newId("usr").slice(4)}@example.com`);
}

/**
 * An account with its own workspace and one token, made as a new workspace makes them,
 * with the username and the admin flag asked for in the same batch. Without options: no
 * username and no admin, which is what the owner of a new workspace is. Each account
 * gets a fresh address. The username is stored as given: the database checks its shape,
 * not whether it is reserved.
 */
export async function seedAccount(
  deps: Deps,
  opts: { username?: string; admin?: boolean } = {},
): Promise<{ workspaceId: string; userId: string; token: string; email: string }> {
  const email = `account-${newId("usr").slice(4)}@example.com`;
  const { workspaceId, userId, token, stmts } = await workspaceStatements(deps, "Account", email);
  await deps.db.batch([
    ...stmts,
    { sql: "UPDATE user SET username = ?, is_admin = ? WHERE id = ?", params: [opts.username ?? null, opts.admin === true ? 1 : 0, userId] },
  ]);
  return { workspaceId, userId, token, email };
}

/** The three labels the storage takes unsigned on a signed write (Plan 7a), as hostile as they come. */
export const HOSTILE_LABELS = { "cache-control": "public, max-age=31536000", "content-encoding": "gzip", "content-disposition": 'attachment; filename="x.html"' } as const;
export type HostileLabel = keyof typeof HOSTILE_LABELS;

/** Stores all three hostile labels with an object that is already there in the local binding, its bytes and type unchanged, and answers them. */
export async function plantLabels(_made: unknown, which: "drafts" | "pub", key: string): Promise<HostileLabel[]> {
  const bucket = which === "drafts" ? testEnv.DRAFTS : testEnv.PUB;
  const obj = await bucket.get(key);
  if (obj === null) throw new Error("plantLabels: no such object");
  const bytes = new Uint8Array(await obj.arrayBuffer());
  await bucket.put(key, bytes, {
    httpMetadata: { contentType: obj.httpMetadata?.contentType, cacheControl: HOSTILE_LABELS["cache-control"], contentEncoding: HOSTILE_LABELS["content-encoding"], contentDisposition: HOSTILE_LABELS["content-disposition"] },
  });
  return ["cache-control", "content-encoding", "content-disposition"];
}

/** As in test/harness.node.ts: a DirectStore, the storage it writes to, and the two clocks set as one. */
export type DirectWorld = {
  target: "node" | "worker";
  direct: DirectStore;
  secret: string;
  privateBucket: string;
  publicBucket: string;
  setNow(ms: number): void;
  send(url: string, headers: Readonly<Record<string, string>>, body: Uint8Array, method?: string): Promise<{ status: number; code: string | null }>;
  stored(bucket: string, key: string): Promise<{ bytes: Uint8Array; contentType: string; labels: Partial<Record<HostileLabel, string>> } | null>;
  plant(key: string, bytes: Uint8Array, contentType: string, labels: Partial<Record<HostileLabel, string>>): Promise<void>;
};

/** The local bindings' bucket names (wrangler.jsonc). */
const PRIVATE_BUCKET = "demo-platform-drafts";
const PUBLIC_BUCKET = "demo-platform-public";

/**
 * The Worker's DirectStore on the local DRAFTS binding, with made-up signing settings, and a thin
 * shim in front of the binding for the signed write itself, which the binding cannot take: it
 * decides as the real storage does (test/presigned-put-check.ts) and stores what it takes in the
 * binding, the signed checksum with it (the binding's sha256 option). No network.
 */
export async function directWorld(now: number): Promise<DirectWorld> {
  assertLocalStorage();
  let clock = now;
  const w = signingShim(() => clock);
  return {
    target: "worker",
    direct: w.direct,
    secret: w.secret,
    privateBucket: PRIVATE_BUCKET,
    publicBucket: PUBLIC_BUCKET,
    setNow: (ms) => {
      clock = ms;
    },
    send: w.send,
    stored: async (bucket, key) => {
      const obj = await bucketOf(bucket)?.get(key);
      if (obj === null || obj === undefined) return null;
      const m = obj.httpMetadata ?? {};
      const labels: Partial<Record<HostileLabel, string>> = {};
      if (m.cacheControl !== undefined) labels["cache-control"] = m.cacheControl;
      if (m.contentEncoding !== undefined) labels["content-encoding"] = m.contentEncoding;
      if (m.contentDisposition !== undefined) labels["content-disposition"] = m.contentDisposition;
      return { bytes: new Uint8Array(await obj.arrayBuffer()), contentType: m.contentType ?? "", labels };
    },
    plant: async (key, bytes, contentType, labels) => {
      await testEnv.DRAFTS.put(key, bytes, { httpMetadata: { contentType, cacheControl: labels["cache-control"], contentEncoding: labels["content-encoding"], contentDisposition: labels["content-disposition"] } });
    },
  };
}

function bucketOf(name: string): R2Bucket | null {
  return name === PRIVATE_BUCKET ? testEnv.DRAFTS : name === PUBLIC_BUCKET ? testEnv.PUB : null;
}

/**
 * The Worker's DirectStore on the local DRAFTS binding with made-up signing settings, dated by
 * `clock`, and the thin shim for the signed write itself: it decides as the real storage does
 * (test/presigned-put-check.ts) and stores what it takes in the binding, the signed checksum with it.
 */
function signingShim(clock: () => number) {
  const hex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const accountId = hex(16);
  const accessKeyId = hex(16);
  const secret = hex(32);
  const checked = directSettings({ R2_ACCOUNT_ID: accountId, R2_PRIVATE_BUCKET: PRIVATE_BUCKET, R2_ACCESS_KEY_ID: accessKeyId, R2_SECRET_ACCESS_KEY: secret });
  if (!checked.ok || checked.signing === null) throw new Error("signingShim: the made-up settings were refused");
  const direct = new R2DirectStore(testEnv.DRAFTS, checked.signing, clock);
  const send = async (url: string, headers: Readonly<Record<string, string>>, body: Uint8Array, method = "PUT"): Promise<{ status: number; code: string | null }> => {
    const decision = await decidePresigned(
      { method, url, headers, body },
      { accountId, accessKeyId, secret, now: clock(), hasBucket: (b) => bucketOf(b) !== null, hasObject: async (b, k) => (await bucketOf(b)!.head(k)) !== null },
    );
    if (!decision.ok) return { status: decision.status, code: decision.code };
    const w = decision.write;
    const httpMetadata: R2HTTPMetadata = { contentType: w.contentType };
    if (w.cacheControl !== null) httpMetadata.cacheControl = w.cacheControl;
    if (w.contentEncoding !== null) httpMetadata.contentEncoding = w.contentEncoding;
    if (w.contentDisposition !== null) httpMetadata.contentDisposition = w.contentDisposition;
    if (w.contentLanguage !== null) httpMetadata.contentLanguage = w.contentLanguage;
    if (w.expires !== null) httpMetadata.cacheExpiry = new Date(w.expires);
    const sum = Uint8Array.from(atob(w.checksumSha256), (c) => c.charCodeAt(0));
    await bucketOf(w.bucket)!.put(w.key, body, { httpMetadata, sha256: sum.buffer });
    return { status: 200, code: null };
  };
  return { direct, secret, accountId, send };
}

/** As in test/harness.node.ts: deps of a site that can hand out upload addresses, on the local DRAFTS binding. */
export async function makeDirectDeps(config?: Partial<Config>, opts: MakeOptions = {}) {
  const made = await makeDeps({ directUploads: true, ...config }, opts);
  let fixed: number | null = null;
  const clock = () => fixed ?? Date.now();
  const w = signingShim(clock);
  made.deps.direct = w.direct;
  made.deps.now = clock;
  return {
    ...made,
    direct: w.direct,
    secret: w.secret,
    accountId: w.accountId,
    privateBucket: PRIVATE_BUCKET,
    r2: null,
    setNow: (ms: number) => {
      fixed = ms;
    },
    sendPut: w.send,
    plant: async (key: string, bytes: Uint8Array, contentType: string, labels: Partial<Record<HostileLabel, string>> = {}, checksumSha256: string | null = null) => {
      const sum = checksumSha256 === null ? undefined : Uint8Array.from(atob(checksumSha256), (c) => c.charCodeAt(0)).buffer;
      await testEnv.DRAFTS.put(key, bytes, {
        httpMetadata: { contentType, cacheControl: labels["cache-control"], contentEncoding: labels["content-encoding"], contentDisposition: labels["content-disposition"] },
        ...(sum === undefined ? {} : { sha256: sum }),
      });
    },
    stored: async (key: string) => {
      const obj = await testEnv.DRAFTS.get(key);
      return obj === null ? null : { bytes: new Uint8Array(await obj.arrayBuffer()), contentType: obj.httpMetadata?.contentType ?? "" };
    },
    privateKeys: () => filesOf(testEnv.DRAFTS),
  };
}

/** What the local binding holds with an object besides its bytes: its type, its cache line and the other labels. */
export async function storedMeta(_made: unknown, which: "drafts" | "pub", key: string): Promise<{ contentType: string; cacheControl: string | null; others: string[] } | null> {
  const obj = await (which === "drafts" ? testEnv.DRAFTS : testEnv.PUB).head(key);
  if (obj === null) return null;
  const m = obj.httpMetadata ?? {};
  const others = [m.contentEncoding, m.contentDisposition, m.contentLanguage, m.cacheExpiry === undefined ? undefined : String(m.cacheExpiry)].filter((v): v is string => typeof v === "string");
  if (obj.customMetadata !== undefined && Object.keys(obj.customMetadata).length > 0) others.push("metadata");
  return { contentType: m.contentType ?? "", cacheControl: m.cacheControl ?? null, others };
}
