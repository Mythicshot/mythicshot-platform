// Writing straight to the private store (Plan 7a, card U2) end to end at the port, on both
// configurations: the Node target's DirectStore against the stand-in storage (test/node-r2-
// standin.ts), the Worker's against the local DRAFTS binding behind a thin shim for the signed
// write (test/harness.cloudflare.ts). Both decide a signed write as the real storage did in the two
// trials of 2026-11-30 (test/presigned-put-check.ts), and each row of both trial tables is a test
// here, named after it. Made-up keys only; no network.
import { directWorld, type DirectWorld } from "#harness";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { landedVerdict } from "../src/direct.ts";
import { directPartKey, directStepKey, stepKey, type DirectKey } from "../src/object-keys.ts";
import type { DirectPut, DirectPutArgs } from "../src/ports.ts";
import { PresignError } from "../src/presign.ts";

const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);
const HOSTILE = { "cache-control": "public, max-age=31536000", "content-encoding": "gzip", "content-disposition": 'attachment; filename="x.html"' } as const;

function hex(n: number): string {
  return [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
/** The workspace whose records the keys are minted from (a test has no query to read them from). */
const WS = `ws_${hex(12)}`;
const newPart = (n = 0) => directPartKey({ workspaceId: WS, mediaId: `med_${hex(12)}`, n, claim: hex(12) });
const newStep = (n = 1) => directStepKey({ workspaceId: WS, uploadId: `up_${hex(12)}`, n, claim: hex(12), type: "png" });

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Some bytes of a part, `n` long, different each time. */
function bytesOf(n: number): Uint8Array {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out.subarray(0, Math.min(n, 65_536)));
  return out;
}

let w: DirectWorld;
/** Every line written to the console during a test, and every value thrown, for the secret check. */
let said: string[];

beforeEach(async () => {
  w = await directWorld(NOW);
  said = [];
  for (const level of ["log", "error", "warn", "info", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...a: unknown[]) => void said.push(a.map(String).join(" ")));
  }
});

afterEach(() => {
  for (const line of said) expect(line).not.toContain(w.secret);
  vi.restoreAllMocks();
});

/** An address for `body` at `key`, and the declared values. */
async function address(key: DirectKey, body: Uint8Array, contentType = "video/mp4"): Promise<{ put: DirectPut; args: DirectPutArgs }> {
  const args = { key, bytes: body.byteLength, sha256: await sha256Hex(body), contentType };
  return { put: await w.direct.presignPut(args), args };
}

/** What a thrown value shows, every way it can be printed. */
async function thrown(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    const e = err as Error;
    for (const s of [String(err), e.message, JSON.stringify(err), String(e.stack), String(e.cause)]) expect(s).not.toContain(w.secret);
    return err;
  }
  throw new Error("expected a throw");
}

describe("a direct write, end to end", () => {
  it("presign, a PUT with exactly the returned headers, inspect, and landedVerdict ok", async () => {
    const key = newPart();
    const body = bytesOf(100_000);
    const { put, args } = await address(key, body);
    expect(Object.keys(put.headers).sort()).toEqual(["content-length", "content-type", "if-none-match", "x-amz-checksum-sha256"]);
    expect(put.expiresAt).toBe(NOW + 120_000);
    expect(new URL(put.url).pathname).toBe(`/${w.privateBucket}/${key}`);
    expect(JSON.stringify(put)).not.toContain(w.secret);
    expect(await w.send(put.url, put.headers, body)).toEqual({ status: 200, code: null });
    const seen = await w.direct.inspect(key, 16);
    expect(seen).toEqual({ size: 100_000, sha256: args.sha256, head: body.slice(0, 16), labels: [] });
    expect(landedVerdict(seen, args)).toBe("ok");
    expect((await w.stored(w.privateBucket, key))?.bytes).toEqual(body);
    // The first bytes of an object shorter than asked for are all of it; at most 65,536 are read.
    const small = newStep();
    const png = bytesOf(40);
    const a = await address(small, png, "image/png");
    expect((await w.send(a.put.url, a.put.headers, png)).status).toBe(200);
    expect((await w.direct.inspect(small, 65_536))?.head).toEqual(png);
    expect((await w.direct.inspect(key, 65_536))?.head).toEqual(body.slice(0, 65_536));
  });

  it("other bytes of the declared length: refused (400), nothing stored, and the verdict is missing", async () => {
    const key = newPart();
    const body = bytesOf(1000);
    const { put, args } = await address(key, body);
    const other = bytesOf(1000);
    expect(await w.send(put.url, put.headers, other)).toEqual({ status: 400, code: "BadDigest" });
    expect(await w.stored(w.privateBucket, key)).toBe(null);
    expect(landedVerdict(await w.direct.inspect(key, 16), args)).toBe("missing");
  });

  it("more bytes than declared: refused (403), nothing stored", async () => {
    const key = newPart();
    const body = bytesOf(1000);
    const { put } = await address(key, body);
    const more = bytesOf(1001);
    expect(await w.send(put.url, { ...put.headers, "content-length": "1001" }, more)).toEqual({ status: 403, code: "SignatureDoesNotMatch" });
    expect(await w.stored(w.privateBucket, key)).toBe(null);
  });

  it("a planted label: stored by the storage, found by inspect, labelled, and removed", async () => {
    for (const [name, value] of [...Object.entries(HOSTILE), ["all", ""]] as const) {
      const key = newPart();
      const body = bytesOf(500);
      const { put, args } = await address(key, body);
      const extra = name === "all" ? HOSTILE : { [name]: value };
      expect(await w.send(put.url, { ...put.headers, ...extra }, body), name).toEqual({ status: 200, code: null });
      const seen = await w.direct.inspect(key, 16);
      expect(seen?.size).toBe(500);
      expect(seen?.labels, name).toEqual(name === "all" ? ["cache-control", "content-encoding", "content-disposition"] : [name]);
      expect(landedVerdict(seen, args), name).toBe("labelled");
      await w.direct.remove(key);
      expect(await w.direct.inspect(key, 16)).toBe(null);
      expect(await w.stored(w.privateBucket, key)).toBe(null);
    }
  });

  it("a planted content-language or expires (which the trials did not try): stored, and labelled", async () => {
    for (const [name, value, label] of [["content-language", "en", "content-language"], ["expires", "Thu, 01 Jan 2037 00:00:00 GMT", "expires"]] as const) {
      const key = newPart();
      const body = bytesOf(50);
      const { put, args } = await address(key, body);
      expect((await w.send(put.url, { ...put.headers, [name]: value }, body)).status, name).toBe(200);
      const seen = await w.direct.inspect(key, 16);
      expect(seen?.labels, name).toEqual([label]);
      expect(landedVerdict(seen, args), name).toBe("labelled");
    }
  });

  it("an empty object: size 0, no bytes, and a wrong size for anything declared", async () => {
    const key = newPart();
    await w.plant(key, new Uint8Array(0), "video/mp4", {});
    const seen = await w.direct.inspect(key, 16);
    expect(seen).toEqual({ size: 0, sha256: null, head: new Uint8Array(0), labels: [] });
    expect(landedVerdict(seen, { bytes: 1, sha256: "0".repeat(64) })).toBe("wrong_size");
  });

  it("an expired address: works to its last millisecond, refused (403) one after, nothing stored", async () => {
    const body = bytesOf(10);
    const late = await address(newPart(), body);
    w.setNow(late.put.expiresAt + 1);
    expect(await w.send(late.put.url, late.put.headers, body)).toEqual({ status: 403, code: "AccessDenied" });
    expect(await w.stored(w.privateBucket, late.args.key)).toBe(null);
    w.setNow(NOW);
    const onTime = await address(newPart(), body);
    w.setNow(onTime.put.expiresAt);
    expect((await w.send(onTime.put.url, onTime.put.headers, body)).status).toBe(200);
  });

  it("a second write to the key: refused (412), the first object unchanged", async () => {
    const key = newPart();
    const body = bytesOf(300);
    const { put, args } = await address(key, body);
    expect((await w.send(put.url, put.headers, body)).status).toBe(200);
    expect(await w.send(put.url, put.headers, body)).toEqual({ status: 412, code: "PreconditionFailed" });
    // Another address for the same key, with other content, is refused the same way.
    const otherBody = bytesOf(300);
    const again = await address(key, otherBody);
    expect((await w.send(again.put.url, again.put.headers, otherBody)).status).toBe(412);
    expect((await w.stored(w.privateBucket, key))?.bytes).toEqual(body);
    expect(landedVerdict(await w.direct.inspect(key, 16), args)).toBe("ok");
  });

  it("a key outside the patterns: refused before anything is signed, and inspect and remove refuse it before anything is sent", async () => {
    const body = bytesOf(10);
    // Cast past the brand, as only a test may: a route cannot make these at all.
    for (const key of [stepKey(`up_${hex(12)}`, 1, "png"), `m/med_${hex(12)}/preview.${hex(12)}.png`, "p/abcdefghij-0123456789abcdef.png", `u/up_${hex(12)}/logo.png`, "r2-check/role.txt", `${newPart()}/x`] as DirectKey[]) {
      const err = await thrown(w.direct.presignPut({ key, bytes: 10, sha256: await sha256Hex(body), contentType: "video/mp4" }));
      expect(err instanceof PresignError && err.reason, key).toBe("key");
      expect(((await thrown(w.direct.inspect(key, 16))) as Error).message).toBe("direct: bad key");
      expect(((await thrown(w.direct.remove(key))) as Error).message).toBe("direct: bad key");
    }
  });

  it("the other bucket: an address cannot name it, and one turned towards it is refused (403), nothing stored in either", async () => {
    const key = newPart();
    const body = bytesOf(10);
    const { put } = await address(key, body);
    // A bucket passed beside the four fields is not read.
    const sneaky = await w.direct.presignPut({ key, bytes: 10, sha256: await sha256Hex(body), contentType: "video/mp4", bucket: w.publicBucket } as DirectPutArgs);
    expect(new URL(sneaky.url).pathname).toBe(`/${w.privateBucket}/${key}`);
    const turned = put.url.replace(`/${w.privateBucket}/`, `/${w.publicBucket}/`);
    expect(await w.send(turned, put.headers, body)).toEqual({ status: 403, code: "SignatureDoesNotMatch" });
    expect(await w.stored(w.publicBucket, key)).toBe(null);
    expect(await w.stored(w.privateBucket, key)).toBe(null);
  });

  it("a missing object: inspect answers null, the verdict is missing, and remove is no error", async () => {
    const key = newPart();
    expect(await w.direct.inspect(key, 16)).toBe(null);
    expect(landedVerdict(null, { bytes: 1, sha256: "0".repeat(64) })).toBe("missing");
    await w.direct.remove(key);
  });

  it("inspect reads 1 to 65,536 first bytes, refusing any other length before anything is sent", async () => {
    for (const bad of [0, 65_537, 2.5]) expect(((await thrown(w.direct.inspect(newPart(), bad))) as Error).message).toBe("direct: bad length");
  });

  it("an object stored without a checksum: inspect finds none, and the verdict is checksum", async () => {
    const key = newPart();
    const body = bytesOf(64);
    await w.plant(key, body, "video/mp4", {});
    const seen = await w.direct.inspect(key, 16);
    expect(seen).toEqual({ size: 64, sha256: null, head: body.slice(0, 16), labels: [] });
    expect(landedVerdict(seen, { bytes: 64, sha256: await sha256Hex(body) })).toBe("checksum");
  });
});

describe("the first trial, run on 2026-11-30", () => {
  it("A correct write: 200", async () => {
    const body = bytesOf(16);
    const { put } = await address(newPart(), body);
    expect(await w.send(put.url, put.headers, body)).toEqual({ status: 200, code: null });
  });

  it("The same write again: 412, precondition failed", async () => {
    const body = bytesOf(16);
    const { put } = await address(newPart(), body);
    await w.send(put.url, put.headers, body);
    expect(await w.send(put.url, put.headers, body)).toEqual({ status: 412, code: "PreconditionFailed" });
  });

  it("More bytes than declared: 403, signature does not match", async () => {
    const { put } = await address(newPart(), bytesOf(16));
    expect(await w.send(put.url, { ...put.headers, "content-length": "17" }, bytesOf(17))).toEqual({ status: 403, code: "SignatureDoesNotMatch" });
  });

  it("The right size, other bytes: 400, bad digest", async () => {
    const { put } = await address(newPart(), bytesOf(16));
    expect(await w.send(put.url, put.headers, bytesOf(16))).toEqual({ status: 400, code: "BadDigest" });
  });

  it("A signed header left out: 403", async () => {
    const body = bytesOf(16);
    for (const name of ["content-type", "if-none-match", "x-amz-checksum-sha256"]) {
      const { put } = await address(newPart(), body);
      const headers: Record<string, string> = { ...put.headers };
      delete headers[name];
      expect((await w.send(put.url, headers, body)).status, name).toBe(403);
    }
  });

  it("Another content type than signed: 403", async () => {
    const body = bytesOf(16);
    const { put } = await address(newPart(), body);
    expect((await w.send(put.url, { ...put.headers, "content-type": "image/png" }, body)).status).toBe(403);
    expect((await w.send(put.url, { ...put.headers, "content-type": "text/html" }, body)).status).toBe(403);
  });

  it("An address used after its time: 403, expired request", async () => {
    const body = bytesOf(16);
    const { put } = await address(newPart(), body);
    w.setNow(NOW + 121_000);
    expect(await w.send(put.url, put.headers, body)).toEqual({ status: 403, code: "AccessDenied" });
  });

  it("The write address used to read, and to delete: 403 each", async () => {
    const body = bytesOf(16);
    const { put, args } = await address(newPart(), body);
    expect((await w.send(put.url, put.headers, body)).status).toBe(200);
    for (const method of ["GET", "HEAD", "DELETE"]) expect((await w.send(put.url, {}, new Uint8Array(0), method)).status, method).toBe(403);
    expect((await w.stored(w.privateBucket, args.key))?.bytes).toEqual(body);
  });

  it("Reading the first 16 bytes afterwards: 206, with the object's full size", async () => {
    const body = bytesOf(5000);
    const { put, args } = await address(newPart(), body);
    await w.send(put.url, put.headers, body);
    const seen = await w.direct.inspect(args.key, 16);
    expect(seen?.size).toBe(5000);
    expect(seen?.head).toEqual(body.slice(0, 16));
  });

  it("Asking for the stored checksum: returned, and it matched", async () => {
    const body = bytesOf(5000);
    const { put, args } = await address(newPart(), body);
    await w.send(put.url, put.headers, body);
    expect((await w.direct.inspect(args.key, 16))?.sha256).toBe(args.sha256);
  });

  it("Each refused write: no object left behind", async () => {
    const body = bytesOf(16);
    const keys: string[] = [];
    const tries: [string, (p: DirectPut) => [Record<string, string>, Uint8Array, string?]][] = [
      ["more bytes", (p) => [{ ...p.headers, "content-length": "17" }, bytesOf(17)]],
      ["other bytes", (p) => [{ ...p.headers }, bytesOf(16)]],
      ["a header left out", (p) => [{ ...p.headers, "if-none-match": undefined } as unknown as Record<string, string>, body]],
      ["another type", (p) => [{ ...p.headers, "content-type": "image/gif" }, body]],
      ["an unsigned x-amz header", (p) => [{ ...p.headers, "x-amz-storage-class": "STANDARD" }, body]],
    ];
    for (const [name, make] of tries) {
      const { put, args } = await address(newPart(), body);
      keys.push(args.key);
      const [headers, sent] = make(put);
      const clean = Object.fromEntries(Object.entries(headers).filter(([, v]) => v !== undefined));
      expect((await w.send(put.url, clean, sent)).status, name).toBeGreaterThanOrEqual(400);
    }
    for (const key of keys) expect(await w.stored(w.privateBucket, key), key).toBe(null);
  });
});

describe("the second trial, the same day: what a holder of a write address can add", () => {
  /** A write with one thing added, and what the storage holds afterwards. */
  async function added(headers: Record<string, string>, query = ""): Promise<{ status: number; stored: Awaited<ReturnType<DirectWorld["stored"]>> }> {
    const body = bytesOf(16);
    const { put, args } = await address(newPart(), body);
    const answer = await w.send(put.url + query, { ...put.headers, ...headers }, body);
    return { status: answer.status, stored: await w.stored(w.privateBucket, args.key) };
  }

  it('"Copy this other object here": 403, signature does not match, nothing stored', async () => {
    const r = await added({ "x-amz-copy-source": `/${w.privateBucket}/${newPart()}` });
    expect(r).toEqual({ status: 403, stored: null });
  });

  it("Their own encryption key: 403, nothing stored", async () => {
    const r = await added({ "x-amz-server-side-encryption-customer-algorithm": "AES256", "x-amz-server-side-encryption-customer-key": btoa("k".repeat(32)), "x-amz-server-side-encryption-customer-key-md5": btoa("m".repeat(16)) });
    expect(r).toEqual({ status: 403, stored: null });
  });

  it("A storage class: 403, nothing stored", async () => {
    expect(await added({ "x-amz-storage-class": "STANDARD_IA" })).toEqual({ status: 403, stored: null });
  });

  it("A metadata label: 403, nothing stored", async () => {
    expect(await added({ "x-amz-meta-note": "planted" })).toEqual({ status: 403, stored: null });
  });

  it("A further parameter in the address: refused, nothing stored", async () => {
    const r = await added({}, "&x-id=PutObject");
    expect(r.status).toBe(403);
    expect(r.stored).toBe(null);
  });

  it('A caching instruction ("keep this for a year, publicly"): 200, the object stored with that instruction attached', async () => {
    const r = await added({ "cache-control": HOSTILE["cache-control"] });
    expect(r.status).toBe(200);
    expect(r.stored?.labels).toEqual({ "cache-control": HOSTILE["cache-control"] });
  });

  it('"This content is compressed": 200, the object stored with that label attached', async () => {
    const r = await added({ "content-encoding": "gzip" });
    expect(r.status).toBe(200);
    expect(r.stored?.labels).toEqual({ "content-encoding": "gzip" });
  });

  it("A download file name: 200, the object stored with that name attached", async () => {
    const r = await added({ "content-disposition": HOSTILE["content-disposition"] });
    expect(r.status).toBe(200);
    expect(r.stored?.labels).toEqual({ "content-disposition": HOSTILE["content-disposition"] });
  });
});
