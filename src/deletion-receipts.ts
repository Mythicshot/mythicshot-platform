// Deletion receipts: how the safety copy (safety/run.ts) tells a file the app deleted on purpose
// from one that went missing (docs/runbook-cloudflare.md, "Deletion receipts"). No platform API.
//
// The copy program runs apart from the app and cannot read its database, so the record travels
// through the private bucket. For every stored object the app deletes from either bucket it writes
// a small receipt into the private bucket:
//
//   r2-check/deleted/<yyyy-mm-dd>/<13-digit ms>-<16 hex>.json
//   {"v":1,"at":"<ISO time>","private":["<sha256 hex of a key>", ...],"public":[...]}
//
// at most RECEIPT_KEYS_AT_MOST hashes a receipt (more are written as several), so a receipt is at
// most about 66 KB. The copy program reads the receipts, keeps their hashes in its own bucket, and
// deletes each receipt it read; a missing file whose hash it holds is "accounted" and never counts
// towards a hold.
//
// Why hashes and not keys: a key names nothing by itself, but a receipt outlives the file it names,
// and a taken-down file must leave nothing readable behind. A SHA-256 of a key with a random id in
// it cannot be turned back into the key, and the copy program only needs to compare. Nothing of a
// workspace (no name, id or address) is in a receipt: keys only, hashed.
//
// Where it is written: by the store itself (ReceiptedStore, ReceiptedDirect), which the entries
// wrap around every object-storage store they make (src/cloudflare/entry.ts,
// src/node/file-stores.ts). So every code path that deletes a stored object is covered, whatever it
// is: a route, a sweep, a removal, a files tool. Nothing on the local disk store: it has no copy
// program. Keys under r2-check/ are the platform's own and are never copied, so they get none.
//
// When: on the Node target at once, before the delete (ImmediateLog). On the Worker the hashes are
// gathered while the invocation runs and written in one receipt at its end (BufferedLog, flushed by
// the entry), so a request pays one write however many deletes it makes, outside the routes' call
// budget (src/budget.ts). Either way a crash in between is harmless: a receipt for a file that is
// still there changes nothing (the copy program looks a hash up only once a file is missing), and a
// delete without a receipt is merely unaccounted, which can hold a side, never lose a copy. A
// receipt that cannot be written never stops a delete: a file taken down must be gone at once.
//
// Trust: only the app (its private-bucket key or binding) and the operator can write to the private
// bucket. Anyone who can write a receipt can already delete the files themselves, and a receipt can
// do less than that: it never deletes anything, and a copy whose file is accounted still waits out
// the whole retention before it expires, exactly as any other. It only decides whether a missing
// file counts towards a hold.
//
// A site without the copy program writes none, so none pile up where nothing would remove them:
// the copy program's install marker is looked at once an hour at most per running instance
// (MarkerPresence).
import type { DirectObjects, DirectStore, FileStore, StoredFile } from "./ports.ts";
import type { DirectKey } from "./object-keys.ts";

/** The prefix every receipt lives under, in the private bucket. */
export const RECEIPT_PREFIX = "r2-check/deleted/";
/** The prefix of the platform's own objects: never copied, never receipted. */
const PLATFORM_PREFIX = "r2-check/";
/** The most hashes one receipt names. */
export const RECEIPT_KEYS_AT_MOST = 1000;
/** The copy program's install marker in the private bucket (safety/run.ts, installMarkerKey). */
export const SAFETY_MARKER_KEY = "r2-check/safety-private.txt";
/** How long a look at the marker is trusted: found, and not found. */
const PRESENT_TTL_MS = 60 * 60_000;
const ABSENT_TTL_MS = 10 * 60_000;

export type Side = "private" | "public";

/** Whether the copy program is set up, so receipts are worth writing. */
export interface SafetyPresence {
  installed(sink: FileStore, now: number): Promise<boolean>;
}

/** Looks for the install marker, at most once per TTL. A look that fails counts as set up: a receipt too many harms nothing. */
export class MarkerPresence implements SafetyPresence {
  #known: { value: boolean; until: number } | null = null;
  async installed(sink: FileStore, now: number): Promise<boolean> {
    if (this.#known !== null && now < this.#known.until) return this.#known.value;
    let value: boolean;
    try {
      const got = await sink.get(SAFETY_MARKER_KEY);
      value = got !== null;
      if (got !== null) await got.body.cancel().catch(() => {});
    } catch {
      return true;
    }
    this.#known = { value, until: now + (value ? PRESENT_TTL_MS : ABSENT_TTL_MS) };
    return value;
  }
}

/** Always set up (tests that want every receipt written). */
export const ALWAYS_PRESENT: SafetyPresence = { installed: async () => true };

/** The SHA-256 of a key, in lower-case hex. */
export async function keyHash(key: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A receipt's key for a moment. */
export function receiptKey(now: number): string {
  const day = new Date(now).toISOString().slice(0, 10);
  return `${RECEIPT_PREFIX}${day}/${String(Math.max(0, Math.floor(now))).padStart(13, "0")}-${randomHex(8)}.json`;
}

/** One line when a receipt could not be written: fixed, never a key or an error text. */
export const RECEIPT_FAILED = "receipts: a deletion receipt could not be written; the delete went on";

/** Where a store's deletes are recorded. */
export interface ReceiptLog {
  /** Records that these keys of `side` are deleted on purpose. Never throws. */
  record(side: Side, keys: readonly string[]): Promise<void>;
}

/** The keys a receipt names: none under r2-check/. */
function named(keys: readonly string[]): string[] {
  return keys.filter((k) => !k.startsWith(PLATFORM_PREFIX));
}

/** Writes receipts for these hashes, RECEIPT_KEYS_AT_MOST at a time. Throws what the store throws. */
async function writeReceipts(sink: FileStore, now: number, hashes: { side: Side; hash: string }[]): Promise<void> {
  for (let i = 0; i < hashes.length; i += RECEIPT_KEYS_AT_MOST) {
    const part = hashes.slice(i, i + RECEIPT_KEYS_AT_MOST);
    const body = JSON.stringify({ v: 1, at: new Date(now).toISOString(), private: part.filter((h) => h.side === "private").map((h) => h.hash), public: part.filter((h) => h.side === "public").map((h) => h.hash) });
    await sink.put(receiptKey(now), new TextEncoder().encode(body), { contentType: "application/json" });
  }
}

/** A receipt written before each delete (the Node target). */
export class ImmediateLog implements ReceiptLog {
  private readonly sink: FileStore;
  private readonly presence: SafetyPresence;
  private readonly now: () => number;
  constructor(sink: FileStore, presence: SafetyPresence, now: () => number = () => Date.now()) {
    this.sink = sink;
    this.presence = presence;
    this.now = now;
  }
  async record(side: Side, keys: readonly string[]): Promise<void> {
    const list = named(keys);
    if (list.length === 0) return;
    try {
      const now = this.now();
      if (!(await this.presence.installed(this.sink, now))) return;
      await writeReceipts(this.sink, now, await Promise.all(list.map(async (k) => ({ side, hash: await keyHash(k) }))));
    } catch {
      console.error(RECEIPT_FAILED);
    }
  }
}

/**
 * The hashes gathered while an invocation runs and written at its end in one receipt (the Worker):
 * `flush` is called by the entry when a request has answered and its deferred work has ended, and
 * at the end of a scheduled run. Hashed at once, so no key is held in memory longer than its delete.
 */
export class BufferedLog implements ReceiptLog {
  #pending: { side: Side; hash: string }[] = [];
  private readonly sink: FileStore;
  private readonly presence: SafetyPresence;
  private readonly now: () => number;
  /** Called at every record: the entry keeps the log among those to flush. */
  private readonly onRecord: () => void;
  constructor(sink: FileStore, presence: SafetyPresence, now: () => number = () => Date.now(), onRecord: () => void = () => {}) {
    this.sink = sink;
    this.presence = presence;
    this.now = now;
    this.onRecord = onRecord;
  }
  async record(side: Side, keys: readonly string[]): Promise<void> {
    const list = named(keys);
    if (list.length === 0) return;
    this.onRecord();
    try {
      for (const k of list) this.#pending.push({ side, hash: await keyHash(k) });
    } catch {
      console.error(RECEIPT_FAILED);
    }
  }
  /** How many hashes wait to be written. */
  get waiting(): number {
    return this.#pending.length;
  }
  /** Writes what was gathered; never throws. A site without the copy program drops it unwritten. */
  async flush(): Promise<void> {
    if (this.#pending.length === 0) return;
    const taken = this.#pending;
    this.#pending = [];
    try {
      const now = this.now();
      if (!(await this.presence.installed(this.sink, now))) return;
      await writeReceipts(this.sink, now, taken);
    } catch {
      console.error(RECEIPT_FAILED);
    }
  }
}

/**
 * A store whose deletes are recorded in `log` first. Its methods are its own properties, so a copy
 * made with `{ ...store, delete: … }` (as the suites do to fail one call) keeps the others and still
 * records. `own` is the delete it was made with: the metered deps (src/budget.ts) count through
 * deleteWith only while `delete` is still that one.
 */
export class ReceiptedStore implements FileStore {
  readonly inner: FileStore;
  readonly side: Side;
  readonly log: ReceiptLog;
  readonly put: FileStore["put"];
  readonly get: FileStore["get"];
  delete: FileStore["delete"];
  readonly own: FileStore["delete"];
  /** The delete through `inner` (the metered deps hand in a counted one). */
  readonly deleteWith: (keys: string[], inner: FileStore) => Promise<void>;
  constructor(inner: FileStore, side: Side, log: ReceiptLog) {
    this.inner = inner;
    this.side = side;
    this.log = log;
    this.put = (key, body, meta) => inner.put(key, body, meta);
    this.get = (key): Promise<StoredFile | null> => inner.get(key);
    this.deleteWith = async (keys, through) => {
      await log.record(side, keys);
      await through.delete(keys);
    };
    this.delete = (keys) => this.deleteWith(keys, inner);
    this.own = this.delete;
  }
}

/** A listable store keeps its listing (the Node target's admin tools). */
export function receiptedListable<T extends FileStore & { keys(): Promise<string[]> }>(inner: T, side: Side, log: ReceiptLog): ReceiptedStore & { keys(): Promise<string[]> } {
  const store = new ReceiptedStore(inner, side, log) as ReceiptedStore & { keys(): Promise<string[]>; role?: unknown };
  store.keys = () => inner.keys();
  // The R2 store's role, which the start's marker check and the tests read.
  const role = (inner as { role?: unknown }).role;
  if (role !== undefined) store.role = role;
  return store;
}

/** Looking at and removing direct objects (always the private side), each removal recorded in `log` first. No signing: see ReceiptedDirect. */
export class ReceiptedObjects implements DirectObjects {
  readonly inner: DirectObjects;
  readonly log: ReceiptLog;
  readonly inspect: DirectObjects["inspect"];
  remove: DirectObjects["remove"];
  /** The removal it was made with: see ReceiptedStore's `own`. */
  readonly own: DirectObjects["remove"];
  /** The removal through `inner` (the metered deps hand in a counted one, src/budget.ts). */
  readonly removeWith: (key: DirectKey, inner: DirectObjects) => Promise<void>;
  constructor(inner: DirectObjects, log: ReceiptLog) {
    this.inner = inner;
    this.log = log;
    this.inspect = (key, wantBytes) => inner.inspect(key, wantBytes);
    this.removeWith = async (key, through) => {
      await log.record("private", [key]);
      await through.remove(key);
    };
    this.remove = (key) => this.removeWith(key, inner);
    this.own = this.remove;
  }
  /** As the store it wraps prints itself: never a secret. */
  toJSON(): string {
    const own = (this.inner as { toJSON?: () => unknown }).toJSON;
    return typeof own === "function" ? String(own.call(this.inner)) : "[direct objects]";
  }
}

/** The same, on a store that also signs upload addresses. */
export class ReceiptedDirect extends ReceiptedObjects implements DirectStore {
  readonly presignPut: DirectStore["presignPut"];
  constructor(inner: DirectStore, log: ReceiptLog) {
    super(inner, log);
    this.presignPut = (args) => inner.presignPut(args);
  }
}

/** The two stores with their deletes recorded in `log`. Only for object storage: the disk store has no copy program. */
export function withReceipts(drafts: FileStore, pub: FileStore, log: ReceiptLog): { drafts: ReceiptedStore; pub: ReceiptedStore } {
  return { drafts: new ReceiptedStore(drafts, "private", log), pub: new ReceiptedStore(pub, "public", log) };
}
