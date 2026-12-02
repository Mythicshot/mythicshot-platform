import { checkDirectKey, checkWantBytes, directPresign, hexOf, STORED_LABELS, type DirectSigning } from "../direct.ts";
import type { DirectKey } from "../object-keys.ts";
import { checkKey, type DirectPut, type DirectObjects, type DirectPutArgs, type DirectStore, type FileStore, type Inspected, type StoredFile, type StoredLabel } from "../ports.ts";

/** R2 deletes at most 1,000 keys per call. */
const DELETE_CHUNK = 1000;

/** `FileStore` on one R2 bucket, with content type and cache control as HTTP metadata. */
export class R2FileStore implements FileStore {
  constructor(private readonly bucket: R2Bucket) {}

  async put(key: string, body: Uint8Array, meta: { contentType: string; cacheControl?: string; metadata?: Readonly<Record<string, string>> }): Promise<void> {
    checkKey(key);
    const httpMetadata: R2HTTPMetadata = { contentType: meta.contentType };
    if (meta.cacheControl !== undefined) httpMetadata.cacheControl = meta.cacheControl;
    await this.bucket.put(key, body, { httpMetadata, ...(meta.metadata === undefined ? {} : { customMetadata: { ...meta.metadata } }) });
  }

  async get(key: string): Promise<StoredFile | null> {
    checkKey(key);
    const obj = await this.bucket.get(key);
    if (obj === null) return null;
    return {
      body: obj.body,
      size: obj.size,
      contentType: obj.httpMetadata?.contentType ?? "application/octet-stream",
      cacheControl: obj.httpMetadata?.cacheControl ?? null,
    };
  }

  async delete(keys: string[]): Promise<void> {
    // Check every key before deleting any.
    for (const k of keys) checkKey(k);
    for (let i = 0; i < keys.length; i += DELETE_CHUNK) {
      await this.bucket.delete(keys.slice(i, i + DELETE_CHUNK));
    }
  }
}

/**
 * Writing straight to the private bucket on the Worker (Plan 7a, card U2), made only when the
 * Worker's four signing settings are present (directSettings, src/direct.ts). The binding cannot
 * sign, so addresses are signed with that key pair, for the bucket R2_PRIVATE_BUCKET names, which
 * must be the one the DRAFTS binding is bound to: an address for another bucket lands where
 * inspect never finds it, so its upload fails as missing. inspect is the binding's one ranged get
 * (its size, checksums and HTTP metadata come with it); remove is the binding's delete. Every key
 * must be a claimed step or part key, checked before anything is signed or read.
 */
/**
 * Looking at and removing objects under a direct key through the private bucket's binding (Plan 7a,
 * card U3): needs no signing setting, so the Worker always has one, and every clean-up and removal of
 * a handed-out address goes on even when the signing settings are missing or cannot be used.
 */
export class R2DirectObjects implements DirectObjects {
  readonly #bucket: R2Bucket;

  constructor(bucket: R2Bucket) {
    this.#bucket = bucket;
  }

  toJSON(): string {
    return "[R2 direct objects]";
  }

  async inspect(key: DirectKey, wantBytes: number): Promise<Inspected | null> {
    checkDirectKey(key);
    checkWantBytes(wantBytes);
    let obj: R2ObjectBody | R2Object | null;
    try {
      obj = await this.#bucket.get(key, { range: { offset: 0, length: wantBytes } });
    } catch (err) {
      // Only an empty object, which no range can satisfy, is looked at again, by its head (a
      // second request, which DIRECT_INSPECT_CALLS counts). Any other failure of the get is passed
      // on as it was, so a passing error can never look like an object with no first bytes.
      const found = await this.#bucket.head(key);
      if (found === null || found.size !== 0) throw err;
      obj = found;
    }
    if (obj === null) return null;
    const head = "body" in obj ? await headOf(obj.body, Math.min(wantBytes, obj.size)) : new Uint8Array(0);
    const sum = obj.checksums?.sha256;
    return { size: obj.size, sha256: sum instanceof ArrayBuffer && sum.byteLength === 32 ? hexOf(new Uint8Array(sum)) : null, head, labels: labelsOfObject(obj) };
  }

  async remove(key: DirectKey): Promise<void> {
    checkDirectKey(key);
    await this.#bucket.delete(key);
  }
}

/** The binding's objects, and signing on top (only with the four signing settings). */
export class R2DirectStore extends R2DirectObjects implements DirectStore {
  readonly #signing: DirectSigning;
  readonly #now: () => number;

  constructor(bucket: R2Bucket, signing: DirectSigning, now: () => number = () => Date.now()) {
    super(bucket);
    this.#signing = signing;
    this.#now = now;
  }

  override toJSON(): string {
    return "[R2 direct store]";
  }

  presignPut(args: DirectPutArgs): Promise<DirectPut> {
    return directPresign(this.#signing, args, this.#now());
  }
}

/** The labels an object's HTTP and custom metadata carry. */
function labelsOfObject(obj: R2Object): StoredLabel[] {
  const m = obj.httpMetadata ?? {};
  const found = new Set<StoredLabel>();
  if (m.cacheControl !== undefined) found.add("cache-control");
  if (m.contentEncoding !== undefined) found.add("content-encoding");
  if (m.contentDisposition !== undefined) found.add("content-disposition");
  if (m.contentLanguage !== undefined) found.add("content-language");
  if (m.cacheExpiry !== undefined) found.add("expires");
  if (obj.customMetadata !== undefined && Object.keys(obj.customMetadata).length > 0) found.add("metadata");
  return STORED_LABELS.filter((l) => found.has(l));
}

/** At most `want` bytes from the start of a body, the rest cancelled unread. */
async function headOf(body: ReadableStream<Uint8Array>, want: number): Promise<Uint8Array> {
  const reader = body.getReader();
  const out = new Uint8Array(want);
  let at = 0;
  try {
    while (at < want) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.byteLength, want - at);
      out.set(value.subarray(0, take), at);
      at += take;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return out.slice(0, at);
}
