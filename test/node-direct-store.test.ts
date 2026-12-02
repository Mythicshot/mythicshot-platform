// The Node target's side of writing straight to the private bucket (Plan 7a, card U2), beyond what
// test/direct-store.test.ts proves on both configurations: what one inspect and one remove send to
// the storage (the stand-in, test/node-r2-standin.ts), that only the site with its files on R2 has
// a DirectStore, and that the R2 store never serves an object carrying a content-encoding label
// (fetch would decode it, so its bytes would not be the stored ones). Node only; no network.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileStoreFromEnv } from "../src/node/config.ts";
import { siteDirect } from "../src/node/file-stores.ts";
import { R2Error, R2Secret, r2Direct, r2Stores, type R2Settings } from "../src/node/r2-files.ts";
import { directPartKey } from "../src/object-keys.ts";
import { putPresigned, startStandIn, type StandIn } from "./node-r2-standin.ts";

let st: StandIn;
let n = 0;

beforeAll(async () => {
  st = await startStandIn();
});
afterAll(async () => {
  await st.close();
});

function settings(): R2Settings {
  n += 1;
  st.createBucket(`dprivate-${n}`);
  st.createBucket(`dpublic-${n}`);
  return { accountId: st.accountId, accessKeyId: st.accessKeyId, secret: new R2Secret(st.secret), privateBucket: `dprivate-${n}`, publicBucket: `dpublic-${n}` };
}

const hex = (k: number) => [...crypto.getRandomValues(new Uint8Array(k))].map((b) => b.toString(16).padStart(2, "0")).join("");
const newPart = () => directPartKey({ workspaceId: `ws_${hex(12)}`, mediaId: `med_${hex(12)}`, n: 0, claim: hex(12) });
const sha256Hex = async (b: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(b)))].map((x) => x.toString(16).padStart(2, "0")).join("");

describe("a DirectStore of the Node target", () => {
  it("exists only with the files on R2: none on disk, even with the five R2 settings written", () => {
    const five = { R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", R2_ACCESS_KEY_ID: "made-up-key-id-0123", R2_SECRET_ACCESS_KEY: "made-up-secret", R2_PRIVATE_BUCKET: "made-up-private", R2_PUBLIC_BUCKET: "made-up-public" };
    expect(siteDirect(fileStoreFromEnv({}))).toBe(undefined);
    expect(siteDirect(fileStoreFromEnv(five))).toBe(undefined);
    expect(siteDirect(fileStoreFromEnv({ ...five, FILE_STORE: "disk" }))).toBe(undefined);
    const direct = siteDirect(fileStoreFromEnv({ ...five, FILE_STORE: "r2" }));
    expect(typeof direct?.presignPut).toBe("function");
    expect(JSON.stringify(direct)).toBe('"[R2 direct store]"');
  });

  it("signs for the private bucket of the settings, with their key pair and account", async () => {
    const s = settings();
    const direct = r2Direct(s, { endpoint: st.url });
    const body = new TextEncoder().encode("hello");
    const put = await direct.presignPut({ key: newPart(), bytes: 5, sha256: await sha256Hex(body), contentType: "image/gif" });
    const url = new URL(put.url);
    expect(url.host).toBe(`${st.accountId}.r2.cloudflarestorage.com`);
    expect(url.pathname.startsWith(`/${s.privateBucket}/m/`)).toBe(true);
    expect(url.searchParams.get("X-Amz-Credential")?.startsWith(`${st.accessKeyId}/`)).toBe(true);
    expect(put.url).not.toContain(st.secret);
  });

  it("inspect is one HEAD with the checksum asked for (the way the trial confirmed it is given) and one ranged GET, each signed; remove is one delete of the one key", async () => {
    const s = settings();
    const direct = r2Direct(s, { endpoint: st.url, retryPausesMs: [] });
    const key = newPart();
    const body = crypto.getRandomValues(new Uint8Array(3000));
    const put = await direct.presignPut({ key, bytes: body.byteLength, sha256: await sha256Hex(body), contentType: "video/mp4" });
    expect((await putPresigned(st, put.url, put.headers, body)).status).toBe(200);
    const before = st.requests.length;
    const seen = await direct.inspect(key, 16);
    expect(seen?.size).toBe(3000);
    expect(seen?.sha256).toBe(await sha256Hex(body));
    expect(seen?.head).toEqual(body.slice(0, 16));
    expect(st.requests.length - before).toBe(2);
    const [look, req] = st.requests.slice(-2);
    expect(look.method).toBe("HEAD");
    expect(look.path).toBe(`/${s.privateBucket}/${key}`);
    expect(look.headers["x-amz-checksum-mode"]).toBe("ENABLED");
    expect(String(look.headers.authorization)).toMatch(/SignedHeaders=[a-z0-9;-]*x-amz-checksum-mode;/);
    expect(req.method).toBe("GET");
    expect(req.path).toBe(`/${s.privateBucket}/${key}`);
    expect(req.headers.range).toBe("bytes=0-15");
    // The checksum is not asked of the ranged read: whether it would be given there was never tried.
    expect(req.headers["x-amz-checksum-mode"]).toBeUndefined();
    expect(String(req.headers.authorization)).toMatch(/SignedHeaders=[a-z0-9;-]*range;/);
    const mid = st.requests.length;
    await direct.remove(key);
    expect(st.requests.length - mid).toBe(1);
    const del = st.requests[st.requests.length - 1];
    expect(del.method).toBe("POST");
    expect(del.body.toString("utf8")).toContain(`<Key>${key}</Key>`);
    expect(st.buckets.get(s.privateBucket)!.has(key)).toBe(false);
  });

  it("inspect of an object with a content-encoding label reads none of its body: an empty head, and the label", async () => {
    const s = settings();
    const direct = r2Direct(s, { endpoint: st.url, retryPausesMs: [] });
    const key = newPart();
    st.buckets.get(s.privateBucket)!.set(key, { body: Buffer.from("not gzip at all"), contentType: "video/mp4", cacheControl: null, etag: '"x"', contentEncoding: "gzip" });
    expect(await direct.inspect(key, 16)).toEqual({ size: 15, sha256: null, head: new Uint8Array(0), labels: ["content-encoding"] });
  });
});

describe("serving from R2 never passes a stored label on", () => {
  it("the store refuses an object carrying a content-encoding label before reading it, with the fixed line", async () => {
    const s = settings();
    const { drafts } = r2Stores(s, { endpoint: st.url, retryPausesMs: [] });
    const key = newPart();
    const body = Buffer.from("these bytes are not gzip");
    st.buckets.get(s.privateBucket)!.set(key, { body, contentType: "video/mp4", cacheControl: null, etag: '"x"', contentEncoding: "gzip" });
    const err = await drafts.get(key).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(R2Error);
    expect((err as R2Error).reason).toBe("badAnswer");
    expect((err as Error).message).toBe("r2: R2's answer could not be read");
    // Without the label the same object is served, byte for byte.
    st.buckets.get(s.privateBucket)!.set(key, { body, contentType: "video/mp4", cacheControl: null, etag: '"x"' });
    const file = await drafts.get(key);
    expect(new Uint8Array(await new Response(file!.body).arrayBuffer())).toEqual(new Uint8Array(body));
  });
});

/** Every .ts file under src/ but the generated docs, by its path from src/ with forward slashes, and its text. */
function sources(): Map<string, string> {
  const SRC = fileURLToPath(new URL("../src/", import.meta.url));
  const filesUnder = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []));
  return new Map(
    filesUnder(SRC)
      .filter((f) => !f.includes(`${sep}docs${sep}`))
      .map((f) => [relative(SRC, f).split(sep).join("/"), readFileSync(f, "utf8")] as const),
  );
}

describe("the fence around stored labels", () => {
  // Each rule: what would read or pass on a label stored with an object, and the only files that
  // may hold it today. A new file that does must be looked at, and added here only if it never
  // puts a stored value into an answer.
  const RULES: { what: string; pattern: RegExp; allowed: string[] }[] = [
    // The Worker's store, the only one with R2 HTTP metadata.
    { what: "R2 HTTP metadata, read, destructured or written (writeHttpMetadata)", pattern: /\bhttpMetadata\b|\bwriteHttpMetadata\b/, allowed: ["cloudflare/files.ts"] },
    // The stores; the port's type; the writers that give each object its own line (media, publish,
    // uploads, the workspace logo); and r2-check and files-copy, which copy an object between stores
    // with its line and never serve it.
    {
      what: "a cache line (cacheControl), read, destructured or written",
      pattern: /\bcacheControl\b/,
      allowed: ["cloudflare/files.ts", "media.ts", "node/file-tools.ts", "node/files.ts", "node/r2-files.ts", "ports.ts", "publish.ts", "uploads.ts", "workspace-brand.ts"],
    },
    // The Node R2 store, which refuses an object carrying content-encoding.
    { what: "a label read from an answer's headers", pattern: /headers\.get\(\s*["'`](?:cache-control|content-encoding|content-disposition|content-language|expires)["'`]/i, allowed: ["node/r2-files.ts"] },
    { what: "an answer built with another answer's headers", pattern: /headers:\s*\w+(?:\.\w+)*\.headers\b/, allowed: [] },
    // A type read from a value: the stores, the files tools, and the routes that read it from a
    // row (an item's, a restricted picture's, or an upload address's as recordPut answers it), never
    // from a stored object; mail and presign read their own.
    {
      what: "a content type read from a value (such as StoredFile.contentType)",
      pattern: /\.contentType\b/,
      allowed: ["cloudflare/files.ts", "media-direct.ts", "media-file.ts", "media-page.ts", "media.ts", "node/file-tools.ts", "node/files.ts", "node/mail-thread.ts", "node/r2-files.ts", "presign.ts", "restricted.ts", "smtp-core.ts", "steps-direct.ts"],
    },
  ];

  for (const rule of RULES) {
    it(`no file but the known ones holds ${rule.what}`, () => {
      const holders = [...sources()].filter(([, text]) => rule.pattern.test(text)).map(([path]) => path).sort();
      expect(holders).toEqual([...rule.allowed].sort());
    });
  }

  it("the routes that hold a content type read it from a row, never from what a store gave back", () => {
    for (const path of ["media-direct.ts", "media-file.ts", "media-page.ts", "media.ts", "restricted.ts", "steps-direct.ts"]) {
      const text = sources().get(path)!;
      expect(text, path).not.toMatch(/\b(?:file|stored|first|got|obj|object|part)\.contentType\b/);
    }
  });
});

describe("the fence around DirectKey", () => {
  it("only src/object-keys.ts makes one: no other file casts to it or names its brand", () => {
    const all = sources();
    const casts = [...all].filter(([, text]) => /\bas\s+(?:unknown\s+as\s+)?DirectKey\b|<DirectKey>/.test(text)).map(([p]) => p);
    expect(casts).toEqual(["object-keys.ts"]);
    const brand = [...all].filter(([, text]) => /DIRECT_KEY_BRAND/.test(text)).map(([p]) => p);
    expect(brand).toEqual(["object-keys.ts"]);
    // In object-keys.ts itself: one cast, in mint, which only the two minting functions call; the brand is never exported.
    const keys = all.get("object-keys.ts")!;
    expect(keys.match(/as DirectKey/g)?.length).toBe(1);
    expect(keys.match(/\bmint\(/g)?.length).toBe(3);
    expect(keys).not.toMatch(/export\s+(?:declare\s+)?const\s+DIRECT_KEY_BRAND/);
    expect(keys).toMatch(/export function directStepKey\(r: WorkspaceStep\): DirectKey/);
    expect(keys).toMatch(/export function directPartKey\(r: WorkspacePart\): DirectKey/);
  });
});

describe("the size a look reads from the storage's answer", () => {
  /** A look whose ranged read is answered exactly this, from a stand-in told so, after a HEAD that says the object is `length` long. */
  async function lookWith(answer: { status: number; headers: Record<string, string>; body: string } | null, length = "0") {
    const s = settings();
    const direct = r2Direct(s, { endpoint: st.url, retryPausesMs: [] });
    st.fault = answer === null ? null : (req) => (req.method === "HEAD" ? { kind: "answer", status: 200, headers: { "content-length": length }, body: "" } : { kind: "answer", ...answer });
    try {
      return await direct.inspect(newPart(), 16).then(
        (v) => v,
        (e: unknown) => e,
      );
    } finally {
      st.fault = null;
    }
  }
  const unreadable = (got: unknown) => {
    expect(got).toBeInstanceOf(R2Error);
    expect((got as Error).message).toBe("r2: R2's answer could not be read");
  };

  it("an empty object: the stand-in's 416 with bytes */0 is size 0, no bytes", async () => {
    const s = settings();
    const direct = r2Direct(s, { endpoint: st.url, retryPausesMs: [] });
    const key = newPart();
    st.buckets.get(s.privateBucket)!.set(key, { body: Buffer.alloc(0), contentType: "video/mp4", cacheControl: null, etag: '"e"' });
    expect(await direct.inspect(key, 16)).toEqual({ size: 0, sha256: null, head: new Uint8Array(0), labels: [] });
    expect(await lookWith({ status: 416, headers: { "content-range": "bytes */0" }, body: "" })).toEqual({ size: 0, sha256: null, head: new Uint8Array(0), labels: [] });
  });

  it("a 200 that ignored the range: its Content-Length, and only the first bytes kept", async () => {
    const got = await lookWith({ status: 200, headers: { "content-length": "40" }, body: "a".repeat(40) }, "40");
    expect(got).toEqual({ size: 40, sha256: null, head: new TextEncoder().encode("a".repeat(16)), labels: [] });
  });

  it("a 206 from 0: the total", async () => {
    expect(await lookWith({ status: 206, headers: { "content-range": "bytes 0-15/5000", "content-length": "16" }, body: "b".repeat(16) }, "5000")).toMatchObject({ size: 5000 });
  });

  it("a ranged read whose total is not the HEAD's length: could not read the answer, never a size", async () => {
    unreadable(await lookWith({ status: 206, headers: { "content-range": "bytes 0-15/5000", "content-length": "16" }, body: "b".repeat(16) }, "4999"));
  });

  it("a malformed Content-Range, a * total, a 206 not from 0, an end past the total or the range, and a 416 of a non-empty object: could not read the answer, never a size", async () => {
    for (const [status, range] of [
      [206, "bytes 0-15"],
      [206, "0-15/5000"],
      [206, "bytes 0-15/*"],
      [206, "bytes 1-16/5000"],
      [206, "bytes 0-15/10"],
      [206, "bytes 0-99/5000"],
      [206, "bytes 0-15/50x"],
      [416, "bytes */5000"],
      [416, "bytes */*"],
    ] as const) {
      unreadable(await lookWith({ status, headers: { "content-range": range, "content-length": "16" }, body: "c".repeat(16) }));
    }
    unreadable(await lookWith({ status: 206, headers: { "content-length": "16" }, body: "c".repeat(16) }));
    unreadable(await lookWith({ status: 200, headers: {}, body: "" }));
  });
});
