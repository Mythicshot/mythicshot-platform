// Deletion receipts: how the safety copy (safety/run.ts) tells a file the app deleted on purpose
// from one that went missing (docs/runbook-cloudflare.md, "Deletion receipts"). No platform API.
//
// The copy program runs apart from the app and cannot read its database, so the record travels
// through the private bucket. For the stored objects the app deletes from either bucket it writes
// small receipts into the private bucket:
//
//   r2-check/deleted/<yyyy-mm-dd>/<13-digit ms>-<16 hex>.json
//   {"v":1,"at":"<ISO time>","private":["<16 hex>", ...],"public":[...]}
//
// each naming the first 16 hex characters (64 bits) of the SHA-256 of a deleted key, at most
// RECEIPT_KEYS_AT_MOST to a receipt (about 190 KB). A receipt of at most METADATA_KEYS_AT_MOST also
// carries them in its custom metadata (`p` and `q`, the prefixes run together), so the copy program
// reads it from its listing, without a read of its own. The copy program keeps the prefixes in its
// own bucket and deletes each receipt it read; a missing file whose prefix it holds is "accounted"
// and never counts towards a hold.
//
// Why hashes and not keys: a key names nothing by itself, but a receipt outlives the file it names,
// and a taken-down file must leave nothing readable behind. 64 bits of a SHA-256 of a key with a
// random id in it cannot be turned back into the key, and the copy program only needs to compare.
// Nothing of a workspace (no name, id or address) is in a receipt.
//
// Where: by the store itself (ReceiptedStore, ReceiptedObjects), which the entries wrap around every
// object-storage store they make (src/cloudflare/entry.ts, src/node/file-stores.ts). So every code
// path that deletes a stored object is covered: a route, a sweep, a removal, a files tool. Nothing on
// the local disk store: it has no copy program. Keys under r2-check/ are never receipted.
//
// When: the delete first, then its keys are noted, only once the delete succeeded (a failed delete
// notes nothing). Nothing is hashed or written in the request's path: on the Worker the keys of the
// whole invocation (the request and the work it defers) are hashed in one pass and written once, at
// its end, after the answer (BufferedLog, flushed by the entry); on the Node target a request's or an
// operation's deletes are gathered for a moment and written together (DebouncedLog), and an admin
// command writes what is left before it ends (flushNodeReceipts). Up to SMALL_FLUSH_KEYS keys go in
// metadata-sized receipts (at most five); more in at most
// RECEIPTS_PER_FLUSH large ones; keys past that are dropped with one line, merely unaccounted.
// A crash before the receipt makes the delete unaccounted, which can hold a side, never lose a copy;
// a receipt for a file still there changes nothing. Receipt writes are not a route's calls
// (src/budget.ts).
//
// Trust: only the app (its private-bucket key or binding) and the operator can write to the private
// bucket. Anyone who can write a receipt can already delete the files themselves, and a receipt can
// do less than that: it never deletes anything, and a copy whose file is accounted still waits out
// the whole retention before it expires. It only decides whether a missing file counts towards a hold.
//
// A site without the copy program writes none, so none pile up where nothing would remove them: the
// copy program's install marker is looked at once an hour at most per running instance
// (MarkerPresence). The copy program itself drops receipts left unread for 14 days.
import type { DirectObjects, DirectStore, FileStore, StoredFile } from "./ports.ts";
import type { DirectKey } from "./object-keys.ts";

/** The prefix every receipt lives under, in the private bucket. */
export const RECEIPT_PREFIX = "r2-check/deleted/";
/** The prefix of the platform's own objects: never copied, never receipted. */
const PLATFORM_PREFIX = "r2-check/";
/** The most prefixes one receipt names. */
export const RECEIPT_KEYS_AT_MOST = 10_000;
/** The most prefixes a receipt also carries in its custom metadata (R2 allows about 2 KB of it). */
export const METADATA_KEYS_AT_MOST = 120;
/** The most receipts one flush writes: three scheduled pages of 10,000 keys, two calls of headroom. */
export const RECEIPTS_PER_FLUSH = 3;
/**
 * Up to this many keys a flush writes as receipts of METADATA_KEYS_AT_MOST each (at most five), so
 * the copy program takes every one from its listing without a read.
 */
export const SMALL_FLUSH_KEYS = 600;
/** The characters of each hash a receipt names. */
export const HASH_CHARS = 16;
/** The copy program's install marker in the private bucket (safety/run.ts, installMarkerKey). */
export const SAFETY_MARKER_KEY = "r2-check/safety-private.txt";
/** How long a look at the marker is trusted: found, and not found. */
const PRESENT_TTL_MS = 60 * 60_000;
const ABSENT_TTL_MS = 10 * 60_000;
/** How long a Node store gathers deletes before it writes them in one receipt. */
export const NODE_GATHER_MS = 250;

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

/** What a receipt names of a key: the first HASH_CHARS characters of its SHA-256. */
export async function keyPrefix(key: string): Promise<string> {
  return (await keyHash(key)).slice(0, HASH_CHARS);
}

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A receipt's key for a moment. */
export function receiptKey(now: number): string {
  const day = new Date(now).toISOString().slice(0, 10);
  return `${RECEIPT_PREFIX}${day}/${String(Math.max(0, Math.floor(now))).padStart(13, "0")}-${randomHex(8)}.json`;
}

/** The receipts for these prefixes, as they are written: key, body and, when they fit, custom metadata. */
export function receiptObjects(now: number, prefixes: readonly { side: Side; hash: string }[]): { key: string; body: string; metadata?: Record<string, string> }[] {
  const out: { key: string; body: string; metadata?: Record<string, string> }[] = [];
  // A modest flush in metadata-sized receipts; a large one (a scheduled clean-up's pages) in few large ones.
  const size = prefixes.length <= SMALL_FLUSH_KEYS ? METADATA_KEYS_AT_MOST : RECEIPT_KEYS_AT_MOST;
  for (let i = 0; i < prefixes.length; i += size) {
    const part = prefixes.slice(i, i + size);
    const p = part.filter((h) => h.side === "private").map((h) => h.hash);
    const q = part.filter((h) => h.side === "public").map((h) => h.hash);
    // Empty fields are left out: no metadata key without a value.
    const metadata: Record<string, string> = {};
    if (p.length > 0) metadata.p = p.join("");
    if (q.length > 0) metadata.q = q.join("");
    out.push({
      key: receiptKey(now),
      body: JSON.stringify({ v: 1, at: new Date(now).toISOString(), private: p, public: q }),
      ...(part.length <= METADATA_KEYS_AT_MOST ? { metadata } : {}),
    });
  }
  return out;
}

/** One line when receipts could not be written, or were too many: fixed, never a key or an error text. */
export const RECEIPT_FAILED = "receipts: a deletion receipt could not be written; the delete went on";
export const RECEIPTS_DROPPED = "receipts: more deletes than one flush writes; the rest are not receipted";

/** Where a store's deletes are noted. */
export interface ReceiptLog {
  /** Notes that these keys of `side` were deleted on purpose (after the delete). Never throws, never waits on storage. */
  record(side: Side, keys: readonly string[]): void;
}

/**
 * The keys gathered and written in one go: `flush` hashes them all in one pass and writes at most
 * RECEIPTS_PER_FLUSH receipts. On the Worker the entry flushes it at the end of the invocation; a
 * log for a scheduled run calls `onRecord` so the entry keeps it among those to flush (the keys are
 * pushed first, so a flush that started meanwhile never loses them: they wait for the next one).
 */
export class BufferedLog implements ReceiptLog {
  #pending: { side: Side; key: string }[] = [];
  protected readonly sink: FileStore;
  protected readonly presence: SafetyPresence;
  protected readonly now: () => number;
  private readonly onRecord: () => void;
  constructor(sink: FileStore, presence: SafetyPresence, now: () => number = () => Date.now(), onRecord: () => void = () => {}) {
    this.sink = sink;
    this.presence = presence;
    this.now = now;
    this.onRecord = onRecord;
  }
  record(side: Side, keys: readonly string[]): void {
    let any = false;
    for (const key of keys) {
      if (key.startsWith(PLATFORM_PREFIX)) continue;
      this.#pending.push({ side, key });
      any = true;
    }
    if (any) this.onRecord();
  }
  /** How many keys wait to be written. */
  get waiting(): number {
    return this.#pending.length;
  }
  /** Hashes and writes what was gathered; never throws. A site without the copy program drops it unwritten. */
  async flush(): Promise<void> {
    if (this.#pending.length === 0) return;
    const taken = this.#pending;
    this.#pending = [];
    try {
      const now = this.now();
      if (!(await this.presence.installed(this.sink, now))) return;
      const most = RECEIPT_KEYS_AT_MOST * RECEIPTS_PER_FLUSH;
      if (taken.length > most) console.error(RECEIPTS_DROPPED);
      const kept = taken.slice(0, most);
      const prefixes = await Promise.all(kept.map(async (k) => ({ side: k.side, hash: await keyPrefix(k.key) })));
      for (const r of receiptObjects(now, prefixes)) {
        await this.sink.put(r.key, new TextEncoder().encode(r.body), { contentType: "application/json", ...(r.metadata === undefined ? {} : { metadata: r.metadata }) });
      }
    } catch {
      console.error(RECEIPT_FAILED);
    }
  }
}

/** The logs a Node process has gathered keys in and not written yet. */
const NODE_LOGS = new Set<DebouncedLog>();

/**
 * The Node target's log: a request's or an operation's deletes, which come within milliseconds, are
 * gathered for NODE_GATHER_MS and written together. An admin command writes what is left before it
 * ends (flushNodeReceipts). The timer never keeps a process alive.
 */
export class DebouncedLog extends BufferedLog {
  #timer: ReturnType<typeof setTimeout> | null = null;
  override record(side: Side, keys: readonly string[]): void {
    // A busy moment never merges into one huge receipt: what is gathered is written before a batch would
    // pass SMALL_FLUSH_KEYS, and a larger delete is gathered and written SMALL_FLUSH_KEYS at a time, so
    // every receipt stays metadata-sized.
    for (let i = 0; i < keys.length; i += SMALL_FLUSH_KEYS) {
      const part = keys.slice(i, i + SMALL_FLUSH_KEYS);
      if (this.waiting > 0 && this.waiting + part.length > SMALL_FLUSH_KEYS) track(this.flush());
      super.record(side, part);
      if (this.waiting >= SMALL_FLUSH_KEYS) track(this.flush());
    }
    if (this.waiting === 0 || this.#timer !== null) return;
    NODE_LOGS.add(this);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      NODE_LOGS.delete(this);
      track(this.flush());
    }, NODE_GATHER_MS);
    (this.#timer as { unref?: () => void }).unref?.();
  }
  override async flush(): Promise<void> {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    NODE_LOGS.delete(this);
    await super.flush();
  }
}

/** The Node target's flushes still on their way, which a stop and an admin command wait for. */
const IN_FLIGHT = new Set<Promise<void>>();
function track(p: Promise<void>): void {
  IN_FLIGHT.add(p);
  void p.finally(() => IN_FLIGHT.delete(p));
}

/** Writes every Node log's gathered keys now, and waits for the flushes already on their way (a stop, an admin command's end); never throws. */
export async function flushNodeReceipts(): Promise<void> {
  await Promise.all([...NODE_LOGS].map((l) => l.flush()));
  while (IN_FLIGHT.size > 0) await Promise.all([...IN_FLIGHT]);
}

/**
 * A store whose deletes are noted in `log` once they succeeded. Its methods are its own properties, so a copy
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
    // The delete first; its keys are noted only once it succeeded, and noting never waits on storage.
    this.deleteWith = async (keys, through) => {
      await through.delete(keys);
      log.record(side, keys);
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

/** Looking at and removing direct objects (always the private side), each removal noted in `log` once it succeeded. No signing: see ReceiptedDirect. */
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
      await through.remove(key);
      log.record("private", [key]);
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
