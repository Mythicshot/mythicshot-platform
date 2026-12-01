import { copyFile, mkdir, mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeDb } from "../src/node/db.ts";
import { fileStoreFromEnv } from "../src/node/config.ts";
import { siteDirect, siteFileStores } from "../src/node/file-stores.ts";
import { migrate } from "../src/node/migrate.ts";
import type { Config, Deps, DirectStore } from "../src/ports.ts";
import { newId } from "../src/auth.ts";
import { createWorkspace, workspaceStatements } from "../src/workspaces.ts";
import { background as trackBackground, checkAtEndOfTest } from "./background.ts";
import { counted } from "./counting.ts";
import { nodeStatics } from "../src/node/statics.ts";
import { FakeMailer } from "./fake-mail.ts";
import { putPresigned, startStandIn, type StandIn } from "./node-r2-standin.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));

/**
 * `mail: false` gives deps with mail off exactly as a live site has it: no `deps.mail` at
 * all, so `mailOf` gives the mailer that is off. By default the deps carry the fake mailer.
 */
export type MakeOptions = { mail?: boolean };

/**
 * Where these deps keep their files (0.1.71): "disk", the two folders, unless the run says
 * DP_TEST_FILE_STORE=r2 (the node-r2 project of vitest.node.config.ts), which keeps them in two
 * new buckets of the stand-in for R2 (test/node-r2-standin.ts). Either way the stores come from
 * the settings through the factory the app uses, src/node/file-stores.ts.
 */
export const HARNESS_FILES: "disk" | "r2" = process.env.DP_TEST_FILE_STORE === "r2" ? "r2" : "disk";

let standIn: Promise<StandIn> | null = null;
let bucketPairs = 0;

/** The one stand-in of this test file (made at the first use), for a test that looks into its buckets. */
export function harnessStandIn(): Promise<StandIn> {
  standIn ??= startStandIn();
  return standIn;
}

/** The two stores of a new set of deps, and on R2 which buckets they are. */
async function harnessStores(root: string) {
  if (HARNESS_FILES === "disk") return { ...siteFileStores(fileStoreFromEnv({}), root), r2: null };
  const st = await harnessStandIn();
  bucketPairs += 1;
  const privateBucket = `harness-private-${bucketPairs}`;
  const publicBucket = `harness-public-${bucketPairs}`;
  st.createBucket(privateBucket);
  st.createBucket(publicBucket);
  const settings = fileStoreFromEnv({ FILE_STORE: "r2", R2_ACCOUNT_ID: st.accountId, R2_ACCESS_KEY_ID: st.accessKeyId, R2_SECRET_ACCESS_KEY: st.secret, R2_PRIVATE_BUCKET: privateBucket, R2_PUBLIC_BUCKET: publicBucket });
  return { ...siteFileStores(settings, root, { endpoint: st.url }), r2: { standIn: st, privateBucket, publicBucket } };
}

/** The database under each deps makeDeps made, uncounted, for makeDepsBefore's runner. */
const rawDbOf = new WeakMap<Deps, NodeDb>();

/** A fresh database file and two empty folders in a new temporary directory. */
export async function makeDeps(config?: Partial<Config>, opts: MakeOptions = {}, keep?: (name: string) => boolean) {
  return depsWith(config, opts, keep, harnessStores);
}

type HarnessStores = Awaited<ReturnType<typeof harnessStores>>;

async function depsWith(config: Partial<Config> | undefined, opts: MakeOptions, keep: ((name: string) => boolean) | undefined, stores: (root: string) => Promise<HarnessStores>) {
  const root = await mkdtemp(join(tmpdir(), "demo-platform-test-"));
  const db = new NodeDb(join(root, "db.sqlite"));
  if (keep === undefined) {
    await migrate(db, MIGRATIONS_DIR);
  } else {
    const some = join(root, "migrations");
    await mkdir(some);
    for (const f of await readdir(MIGRATIONS_DIR)) if (f.endsWith(".sql") && keep(f)) await copyFile(join(MIGRATIONS_DIR, f), join(some, f));
    await migrate(db, some);
  }
  const { drafts, pub, r2 } = await stores(root);
  const c = counted(db, drafts, pub);
  const mail = new FakeMailer();
  const background = trackBackground();
  const deps: Deps = {
    db: c.db,
    drafts: c.drafts,
    pub: c.pub,
    config: { publicImageBase: "", setupCode: null, ...config },
    now: () => Date.now(),
    ...(opts.mail === false ? {} : { mail }),
    defer: background.defer,
    // The app's own static files, as the Node server has them (src/node/statics.ts).
    statics: nodeStatics(),
  };
  rawDbOf.set(deps, db);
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
    draftKeys: () => drafts.keys(),
    publicKeys: () => pub.keys(),
    calls: c.calls,
    /** On an R2 run: the stand-in and the two buckets of these deps; null on disk. */
    r2,
  };
}

/**
 * Deps as makeDeps gives them, on a database that has only the migrations `keep` takes, as a
 * site that has not applied the others yet. `migrate()` then applies the rest with this
 * target's own runner (src/node/migrate.ts: every file whose name is not on record, in name
 * order) and answers what it applied.
 */
export async function makeDepsBefore(keep: (name: string) => boolean, config?: Partial<Config>, opts: MakeOptions = {}) {
  const made = await makeDeps(config, opts, keep);
  const raw = rawDbOf.get(made.deps)!;
  const applied = async () => (await raw.all<{ name: string }>("SELECT name FROM _migrations ORDER BY applied_at, rowid")).map((r) => r.name);
  return { ...made, applied, migrate: () => migrate(raw, MIGRATIONS_DIR) };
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

/**
 * Stores the hostile labels with an object that is already there, its bytes and type unchanged,
 * as a client writing straight to the store could have planted them, and answers which ones this
 * store can hold. On R2 (the stand-in): cache-control and content-disposition. content-encoding is
 * left out there: the Node R2 store refuses an object that has one before reading it (fetch would
 * decode its body), which test/node-direct-store.test.ts checks on its own. On disk: cache-control
 * only, the one label the folder store keeps.
 */
export async function plantLabels(made: { deps: Deps; r2: { standIn: StandIn; privateBucket: string; publicBucket: string } | null }, which: "drafts" | "pub", key: string): Promise<HostileLabel[]> {
  if (made.r2 !== null) {
    const obj = made.r2.standIn.buckets.get(which === "drafts" ? made.r2.privateBucket : made.r2.publicBucket)?.get(key);
    if (obj === undefined) throw new Error("plantLabels: no such object");
    obj.cacheControl = HOSTILE_LABELS["cache-control"];
    obj.contentDisposition = HOSTILE_LABELS["content-disposition"];
    return ["cache-control", "content-disposition"];
  }
  const store = made.deps[which];
  const file = await store.get(key);
  if (file === null) throw new Error("plantLabels: no such object");
  const bytes = new Uint8Array(await new Response(file.body).arrayBuffer());
  await store.put(key, bytes, { contentType: file.contentType, cacheControl: HOSTILE_LABELS["cache-control"] });
  return ["cache-control"];
}

/** A DirectStore on the stand-in, the stand-in itself, and the two clocks set as one (test/direct-store.test.ts). */
export type DirectWorld = {
  target: "node" | "worker";
  direct: DirectStore;
  secret: string;
  privateBucket: string;
  publicBucket: string;
  /** Sets the server's clock and the storage's to the same moment. */
  setNow(ms: number): void;
  /** One request made with a signed address, as it reaches the storage. */
  send(url: string, headers: Readonly<Record<string, string>>, body: Uint8Array, method?: string): Promise<{ status: number; code: string | null }>;
  /** What the storage holds at a key of either bucket, read past the adapter: its bytes and labels, or null. */
  stored(bucket: string, key: string): Promise<{ bytes: Uint8Array; contentType: string; labels: Partial<Record<HostileLabel, string>> } | null>;
  /** Stores an object straight into the private bucket, with labels (no checksum kept). */
  plant(key: string, bytes: Uint8Array, contentType: string, labels: Partial<Record<HostileLabel, string>>): Promise<void>;
};

/** A DirectStore of the Node target on a stand-in of its own, with both clocks at `now`. */
export async function directWorld(now: number): Promise<DirectWorld> {
  // A stand-in of its own, since its clock is set here.
  const st = await startStandIn();
  const privateBucket = "direct-private";
  const publicBucket = "direct-public";
  st.createBucket(privateBucket);
  st.createBucket(publicBucket);
  let clock = now;
  st.now = () => clock;
  const settings = fileStoreFromEnv({ FILE_STORE: "r2", R2_ACCOUNT_ID: st.accountId, R2_ACCESS_KEY_ID: st.accessKeyId, R2_SECRET_ACCESS_KEY: st.secret, R2_PRIVATE_BUCKET: privateBucket, R2_PUBLIC_BUCKET: publicBucket });
  const direct = siteDirect(settings, { endpoint: st.url, now: () => clock, retryPausesMs: [] });
  if (direct === undefined) throw new Error("directWorld: no DirectStore");
  return {
    target: "node",
    direct,
    secret: st.secret,
    privateBucket,
    publicBucket,
    setNow: (ms) => {
      clock = ms;
    },
    send: (url, headers, body, method) => putPresigned(st, url, headers, body, method),
    stored: async (bucket, key) => {
      const obj = st.buckets.get(bucket)?.get(key);
      if (obj === undefined) return null;
      const labels: Partial<Record<HostileLabel, string>> = {};
      if (obj.cacheControl !== null) labels["cache-control"] = obj.cacheControl;
      if (typeof obj.contentEncoding === "string") labels["content-encoding"] = obj.contentEncoding;
      if (typeof obj.contentDisposition === "string") labels["content-disposition"] = obj.contentDisposition;
      return { bytes: new Uint8Array(obj.body), contentType: obj.contentType, labels };
    },
    plant: async (key, bytes, contentType, labels) => {
      st.buckets.get(privateBucket)!.set(key, {
        body: Buffer.from(bytes),
        contentType,
        cacheControl: labels["cache-control"] ?? null,
        etag: '"planted"',
        contentEncoding: labels["content-encoding"] ?? null,
        contentDisposition: labels["content-disposition"] ?? null,
      });
    },
  };
}

/** What a store holds with an object besides its bytes, read past the app's stores where it can be: its type, its cache line and the other labels. */
export async function storedMeta(made: { deps: Deps; r2: { standIn: StandIn; privateBucket: string; publicBucket: string } | null }, which: "drafts" | "pub", key: string): Promise<{ contentType: string; cacheControl: string | null; others: string[] } | null> {
  if (made.r2 !== null) {
    const obj = made.r2.standIn.buckets.get(which === "drafts" ? made.r2.privateBucket : made.r2.publicBucket)?.get(key);
    if (obj === undefined) return null;
    const others = [obj.contentEncoding, obj.contentDisposition, obj.contentLanguage, obj.expires].filter((v): v is string => typeof v === "string");
    return { contentType: obj.contentType, cacheControl: obj.cacheControl, others };
  }
  const file = await made.deps[which].get(key);
  if (file === null) return null;
  await file.body.cancel().catch(() => {});
  return { contentType: file.contentType, cacheControl: file.cacheControl, others: [] };
}

/**
 * Deps of a site that can hand out upload addresses (Plan 7a, card U4): the files in two buckets
 * of a stand-in of their own (test/node-r2-standin.ts), on every run, and `deps.direct` the site's
 * DirectStore on the same private bucket, and DIRECT_UPLOADS on (`config` may switch it off), so what a client writes with an address is what the
 * routes look at and serve. One clock for the server, the signer and the storage: the real time,
 * until `setNow` fixes it. `sendPut` makes one request with an address as it reaches the storage;
 * `plant` puts an object straight into the private bucket (labels and all, no checksum kept);
 * `stored` reads one back past the stores.
 */
export async function makeDirectDeps(config?: Partial<Config>, opts: MakeOptions = {}) {
  const st = await startStandIn();
  let fixed: number | null = null;
  const clock = () => fixed ?? Date.now();
  st.now = clock;
  const privateBucket = "direct-site-private";
  const publicBucket = "direct-site-public";
  st.createBucket(privateBucket);
  st.createBucket(publicBucket);
  const settings = fileStoreFromEnv({ FILE_STORE: "r2", R2_ACCOUNT_ID: st.accountId, R2_ACCESS_KEY_ID: st.accessKeyId, R2_SECRET_ACCESS_KEY: st.secret, R2_PRIVATE_BUCKET: privateBucket, R2_PUBLIC_BUCKET: publicBucket });
  const r2opts = { endpoint: st.url, now: clock, retryPausesMs: [] as number[] };
  const made = await depsWith({ directUploads: true, ...config }, opts, undefined, async (root) => ({ ...siteFileStores(settings, root, r2opts), r2: { standIn: st, privateBucket, publicBucket } }));
  const direct = siteDirect(settings, r2opts);
  if (direct === undefined) throw new Error("makeDirectDeps: no DirectStore");
  made.deps.direct = direct;
  made.deps.now = clock;
  return {
    ...made,
    direct,
    secret: st.secret,
    accountId: st.accountId,
    privateBucket,
    setNow: (ms: number) => {
      fixed = ms;
    },
    sendPut: (url: string, headers: Readonly<Record<string, string>>, body: Uint8Array, method = "PUT") => putPresigned(st, url, headers, body, method),
    plant: async (key: string, bytes: Uint8Array, contentType: string, labels: Partial<Record<HostileLabel, string>> = {}, checksumSha256: string | null = null) => {
      st.buckets.get(privateBucket)!.set(key, {
        body: Buffer.from(bytes),
        contentType,
        cacheControl: labels["cache-control"] ?? null,
        etag: '"planted"',
        contentEncoding: labels["content-encoding"] ?? null,
        contentDisposition: labels["content-disposition"] ?? null,
        checksumSha256,
      });
    },
    stored: async (key: string) => {
      const obj = st.buckets.get(privateBucket)?.get(key);
      return obj === undefined ? null : { bytes: new Uint8Array(obj.body), contentType: obj.contentType };
    },
    /** Every key in the private bucket. */
    privateKeys: async () => [...(st.buckets.get(privateBucket)?.keys() ?? [])].sort(),
  };
}
