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
import { partKey } from "../src/object-keys.ts";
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
const newPart = () => partKey(`med_${hex(12)}`, 0, hex(12));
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

  it("inspect is one ranged GET with the checksum asked for, both signed; remove is one delete of the one key", async () => {
    const s = settings();
    const direct = r2Direct(s, { endpoint: st.url, retryPausesMs: [] });
    const key = newPart();
    const body = crypto.getRandomValues(new Uint8Array(3000));
    const put = await direct.presignPut({ key, bytes: body.byteLength, sha256: await sha256Hex(body), contentType: "video/mp4" });
    expect((await putPresigned(st, put.url, put.headers, body)).status).toBe(200);
    const before = st.requests.length;
    const seen = await direct.inspect(key, 16);
    expect(seen?.size).toBe(3000);
    expect(st.requests.length - before).toBe(1);
    const req = st.requests[st.requests.length - 1];
    expect(req.method).toBe("GET");
    expect(req.path).toBe(`/${s.privateBucket}/${key}`);
    expect(req.headers.range).toBe("bytes=0-15");
    expect(req.headers["x-amz-checksum-mode"]).toBe("ENABLED");
    expect(String(req.headers.authorization)).toMatch(/SignedHeaders=[a-z0-9;-]*range;[a-z0-9;-]*x-amz-checksum-mode;/);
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

describe("the fence around stored labels", () => {
  it("only the stores themselves and the operator's copy and check tools read a label stored with an object; no route does", () => {
    const SRC = fileURLToPath(new URL("../src/", import.meta.url));
    const filesUnder = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []));
    const readers = filesUnder(SRC)
      .filter((f) => !f.includes(`${sep}docs${sep}`))
      .filter((f) => /\.cacheControl\b|\.httpMetadata\b|contentEncoding|contentDisposition|headers\.get\("(?:cache-control|content-encoding|content-disposition)"\)/.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f).split(sep).join("/"))
      .sort();
    // The three stores, and r2-check and files-copy (src/node/file-tools.ts), which copy an object between stores with its type and cache control and never serve it.
    expect(readers).toEqual(["cloudflare/files.ts", "node/file-tools.ts", "node/files.ts", "node/r2-files.ts"]);
  });
});
