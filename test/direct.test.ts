/// <reference types="vite/client" />
// Writing straight to the private store (Plan 7a, card U2), the parts that need no storage, on
// both configurations: the key names and patterns (src/object-keys.ts), the fixed rules of a
// signed upload address (directPresign), landedVerdict, the labels of an answer, the Worker's
// signing settings and its deps with and without them, the call meter, and the one storage rule
// a body of another length than signed cannot reach over HTTP. Made-up keys only; no network.
import { afterEach, describe, expect, it, vi } from "vitest";
import { newId } from "../src/auth.ts";
import { metered } from "../src/budget.ts";
import { DIRECT_CONTENT_TYPES, DIRECT_INSPECT_CALLS, DIRECT_KEY_PATTERNS, DIRECT_LIFETIME_SECONDS, DIRECT_MAX_BYTES, MAX_INSPECT_BYTES, checkDirectKey, checkWantBytes, directPresign, directSettings, labelsOf, landedVerdict, sha256HexOfBase64, type DirectSigning } from "../src/direct.ts";
import { PART_BYTES } from "../src/limits.ts";
import { objectKey } from "../src/media.ts";
import { CLAIMED_STEP_KEY, PART_KEY, claimedStepKey, claimedStepType, directPartKey, directStepKey, partKey, stepKey, type DirectKey } from "../src/object-keys.ts";
import type { Deps, DirectStore, Inspected } from "../src/ports.ts";
import { PresignError } from "../src/presign.ts";
import { STEP_IMAGE_RULE } from "../src/sniff.ts";
import { verifyPresigned } from "./presign-verify.ts";
import { UPLOAD_SIGNED, decidePresigned } from "./presigned-put-check.ts";

type Entry = {
  depsFromEnv(env: Record<string, unknown>, hosts: null): Deps;
  directSigningFromWorkerEnv(env: Record<string, unknown>): DirectSigning | null;
};
const ENTRY_PATH = "../src/cloudflare/entry.ts";
const load = import.meta.glob("../src/cloudflare/entry.ts");
const entry = (await load[ENTRY_PATH]()) as Entry;

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const KEY_ID = "0123456789abcdef0123456789abcdef";
const SECRET = "made-up-secret-access-key-0123456789abcdef";
const BUCKET = "made-up-private";
const SIGNING: DirectSigning = { credentials: { accessKeyId: KEY_ID, secret: { reveal: () => SECRET } }, accountId: ACCOUNT, bucket: BUCKET };
const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);
const UPLOAD = "up_0123456789abcdef01234567";
const ITEM = "med_0123456789abcdef01234567";
const CLAIM = "89abcdef0123456789abcdef";
const WS = "ws_0123456789abcdef01234567";
const STEP = directStepKey({ workspaceId: WS, uploadId: UPLOAD, n: 1, claim: CLAIM, type: "png" });
const PART = directPartKey({ workspaceId: WS, mediaId: ITEM, n: 0, claim: CLAIM });
/** Past the brand, as only a test may: a route cannot make a DirectKey but through the two minting functions. */
const raw = (k: string) => k as DirectKey;
const HELLO_SHA256 = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
const HELLO_SHA256_B64 = "LPJNul+wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ=";

const reasonOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    return err instanceof PresignError ? err.reason : `not a PresignError: ${String(err)}`;
  }
  return "signed";
};

afterEach(() => vi.restoreAllMocks());

describe("the keys a direct write may name (src/object-keys.ts)", () => {
  it("are named as the design says, from the ids and claims the app makes", () => {
    expect(claimedStepKey(UPLOAD, 7, CLAIM, "jpg")).toBe(`u/${UPLOAD}/step-007.${CLAIM}.jpg`);
    expect(partKey(ITEM, 12, CLAIM)).toBe(`m/${ITEM}/part-012.${CLAIM}`);
    // Today's names come from the same pieces: a step without a claim, and a part as media.ts names it.
    expect(stepKey(UPLOAD.toUpperCase().replace("UP_", "up_"), 3, "png")).toBe(`u/${UPLOAD}/step-003.png`);
    expect(objectKey(ITEM, { n: 4, claim: CLAIM, ext: null })).toBe(partKey(ITEM, 4, CLAIM));
  });

  it("match every name the helpers give for real ids and claims, at every number a step or part may have", () => {
    for (let i = 0; i < 20; i++) {
      const up = newId("up");
      const med = newId("med");
      const claim = newId("med").slice(4);
      for (const n of [0, 1, 9, 10, 99, 100, 400, 998, 999]) {
        expect(CLAIMED_STEP_KEY.test(claimedStepKey(up, n, claim, "png"))).toBe(true);
        expect(CLAIMED_STEP_KEY.test(claimedStepKey(up, n, claim, "jpg"))).toBe(true);
        expect(PART_KEY.test(partKey(med, n, claim))).toBe(true);
        expect(PART_KEY.test(objectKey(med, { n, claim, ext: null }))).toBe(true);
      }
    }
  });

  it("take no other key: today's unclaimed step names, previews, logos, public pictures and near misses", () => {
    const others = [
      stepKey(UPLOAD, 1, "png"),
      `u/${UPLOAD}/logo.png`,
      objectKey(ITEM, { n: -1, claim: CLAIM, ext: "png" }),
      `p/abcdefghij-0123456789abcdef.png`,
      `${STEP}.png`,
      `${PART}0`,
      STEP.replace(".png", ".gif"),
      STEP.replace("step-001", "step-01"),
      STEP.replace("step-001", "step-1000"),
      PART.replace("part-000", "part-0000"),
      PART.replace(CLAIM, CLAIM.toUpperCase()),
      PART.replace(ITEM, "med_0123"),
      `x/${PART}`,
      `m/${ITEM}/../${ITEM}/part-000.${CLAIM}`,
      `${PART}\n`,
      "",
    ];
    for (const k of others) {
      expect(DIRECT_KEY_PATTERNS.some((p) => p.test(k)), k).toBe(false);
      expect(() => checkDirectKey(k), k).toThrow("direct: bad key");
    }
    expect(claimedStepType(STEP)).toBe("png");
    expect(claimedStepType(PART)).toBe(null);
  });
});

describe("the only way to a DirectKey", () => {
  it("is directStepKey or directPartKey, from a record of a workspace, and gives the claimed names", () => {
    expect(STEP).toBe(claimedStepKey(UPLOAD, 1, CLAIM, "png"));
    expect(PART).toBe(partKey(ITEM, 0, CLAIM));
    expect(directStepKey({ workspaceId: WS, uploadId: UPLOAD, n: 400, claim: CLAIM, type: "jpg" })).toBe(`u/${UPLOAD}/step-400.${CLAIM}.jpg`);
  });

  it("refuses a record that would not make one: no workspace, another id, number or claim", () => {
    const step = { workspaceId: WS, uploadId: UPLOAD, n: 1, claim: CLAIM, type: "png" as const };
    const part = { workspaceId: WS, mediaId: ITEM, n: 0, claim: CLAIM };
    for (const bad of [{ workspaceId: "" }, { workspaceId: "ws_x" }, { uploadId: ITEM }, { uploadId: "up_../x" }, { n: -1 }, { n: 1000 }, { n: 1.5 }, { claim: CLAIM.toUpperCase() }, { claim: "x" }, { type: "gif" }]) {
      expect(() => directStepKey({ ...step, ...bad } as typeof step), JSON.stringify(bad)).toThrow("direct: bad key");
    }
    for (const bad of [{ workspaceId: "" }, { mediaId: UPLOAD }, { mediaId: "med_0" }, { n: -1 }, { n: 1000 }, { claim: "" }]) {
      expect(() => directPartKey({ ...part, ...bad } as typeof part), JSON.stringify(bad)).toThrow("direct: bad key");
    }
  });
});

describe("a signed upload address (directPresign)", () => {
  const args = { key: PART, bytes: 5, sha256: HELLO_SHA256, contentType: "video/mp4" };

  it("is for the private bucket only, 120 seconds, at the server's clock, and gives exactly the four headers to send", async () => {
    const put = await directPresign(SIGNING, args, NOW + 789);
    const url = new URL(put.url);
    expect(url.host).toBe(`${ACCOUNT}.r2.cloudflarestorage.com`);
    expect(url.pathname).toBe(`/${BUCKET}/${PART}`);
    expect(url.searchParams.get("X-Amz-Expires")).toBe(String(DIRECT_LIFETIME_SECONDS));
    expect(DIRECT_LIFETIME_SECONDS).toBe(120);
    expect(put.expiresAt).toBe(NOW + 120_000);
    expect(put.headers).toEqual({ "content-length": "5", "content-type": "video/mp4", "if-none-match": "*", "x-amz-checksum-sha256": HELLO_SHA256_B64 });
    const ok = await verifyPresigned({ method: "PUT", url: put.url, headers: put.headers }, SECRET, NOW + 120_000, UPLOAD_SIGNED);
    expect(ok).toEqual({ ok: true, accessKeyId: KEY_ID });
    expect(await verifyPresigned({ method: "PUT", url: put.url, headers: put.headers }, SECRET, NOW + 120_001, UPLOAD_SIGNED)).toEqual({ ok: false, reason: "expired" });
  });

  it("reads only the four fields a route decides: a bucket, lifetime or key pattern passed beside them changes nothing", async () => {
    const plain = await directPresign(SIGNING, args, NOW);
    const sneaky = await directPresign(SIGNING, { ...args, bucket: "other-bucket", expiresIn: 300, allowedKeys: [/.*/], maxBytes: 1e9 } as typeof args, NOW);
    expect(sneaky).toEqual(plain);
  });

  it("allows at most the part limit, which is also a step picture's", async () => {
    expect(DIRECT_MAX_BYTES).toBe(PART_BYTES);
    expect(STEP_IMAGE_RULE.maxBytes).toBe(PART_BYTES);
    expect(await reasonOf(directPresign(SIGNING, { ...args, bytes: PART_BYTES }, NOW))).toBe("signed");
    expect(await reasonOf(directPresign(SIGNING, { ...args, bytes: PART_BYTES + 1 }, NOW))).toBe("bytes");
    expect(await reasonOf(directPresign(SIGNING, { ...args, bytes: 0 }, NOW))).toBe("bytes");
  });

  it("allows the four content types of a step or a part, and a step only its own key's", async () => {
    expect(DIRECT_CONTENT_TYPES).toEqual(["image/png", "image/jpeg", "image/gif", "video/mp4"]);
    for (const t of DIRECT_CONTENT_TYPES) expect(await reasonOf(directPresign(SIGNING, { ...args, contentType: t }, NOW)), t).toBe("signed");
    for (const t of ["text/html", "image/svg+xml", "application/octet-stream", "image/png; charset=utf-8", "IMAGE/PNG"]) expect(await reasonOf(directPresign(SIGNING, { ...args, contentType: t }, NOW)), t).toBe("contentType");
    expect(await reasonOf(directPresign(SIGNING, { ...args, key: STEP, contentType: "image/png" }, NOW))).toBe("signed");
    expect(await reasonOf(directPresign(SIGNING, { ...args, key: STEP, contentType: "image/jpeg" }, NOW))).toBe("contentType");
    expect(await reasonOf(directPresign(SIGNING, { ...args, key: raw(claimedStepKey(UPLOAD, 1, CLAIM, "jpg")), contentType: "image/png" }, NOW))).toBe("contentType");
    expect(await reasonOf(directPresign(SIGNING, { ...args, key: STEP, contentType: "video/mp4" }, NOW))).toBe("contentType");
  });

  it("refuses any other key before the secret is read", async () => {
    const reveal = vi.fn(() => SECRET);
    const watched: DirectSigning = { ...SIGNING, credentials: { accessKeyId: KEY_ID, secret: { reveal } } };
    for (const key of [stepKey(UPLOAD, 1, "png"), `u/${UPLOAD}/logo.png`, objectKey(ITEM, { n: -1, claim: CLAIM, ext: "png" }), "p/abcdefghij-0123456789abcdef.png", "r2-check/role.txt"]) {
      expect(await reasonOf(directPresign(watched, { ...args, key: raw(key) }, NOW)), key).toBe("key");
    }
    expect(reveal).not.toHaveBeenCalled();
    await directPresign(watched, args, NOW);
    expect(reveal).toHaveBeenCalledTimes(1);
  });

  it("refuses a SHA-256 that is not 64 hex characters, and a clock that is not one", async () => {
    expect(await reasonOf(directPresign(SIGNING, { ...args, sha256: HELLO_SHA256_B64 }, NOW))).toBe("sha256");
    expect(await reasonOf(directPresign(SIGNING, { ...args, sha256: new Uint8Array(32) as unknown as string }, NOW))).toBe("sha256");
    expect(await reasonOf(directPresign(SIGNING, args, Number.NaN))).toBe("clock");
  });

  it("never puts the secret in what it returns or throws", async () => {
    const seen: string[] = [];
    const put = await directPresign(SIGNING, args, NOW);
    seen.push(JSON.stringify(put));
    for (const bad of [{ ...args, key: raw("nope") }, { ...args, bytes: -1 }, { ...args, contentType: "text/html" }]) {
      try {
        await directPresign(SIGNING, bad, NOW);
      } catch (err) {
        seen.push(String(err), (err as Error).message, JSON.stringify(err), String((err as Error).stack));
      }
    }
    try {
      await directPresign({ ...SIGNING, credentials: { accessKeyId: KEY_ID, secret: { reveal: () => { throw new Error(`boom ${SECRET}`); } } } }, args, NOW);
    } catch (err) {
      expect((err as PresignError).reason).toBe("signing");
      seen.push(String(err), JSON.stringify(err), String((err as Error).stack), String((err as Error).cause));
    }
    for (const s of seen) expect(s).not.toContain(SECRET);
  });
});

describe("landedVerdict", () => {
  const good: Inspected = { size: 5, sha256: HELLO_SHA256, head: new TextEncoder().encode("hello"), labels: [] };
  const declared = { bytes: 5, sha256: HELLO_SHA256 };

  it("ok: there, of the declared size, unlabelled, and its stored checksum is the declared one (in either case)", () => {
    expect(landedVerdict(good, declared)).toBe("ok");
    expect(landedVerdict(good, { bytes: 5, sha256: HELLO_SHA256.toUpperCase() })).toBe("ok");
  });
  it("missing: nothing at the key", () => {
    expect(landedVerdict(null, declared)).toBe("missing");
  });
  it("wrong_size: more or fewer bytes than declared", () => {
    expect(landedVerdict({ ...good, size: 6 }, declared)).toBe("wrong_size");
    expect(landedVerdict({ ...good, size: 4 }, declared)).toBe("wrong_size");
  });
  it("labelled: any label stored with it, whatever its checksum", () => {
    for (const label of ["cache-control", "content-encoding", "content-disposition", "content-language", "expires", "metadata"] as const) {
      expect(landedVerdict({ ...good, labels: [label] }, declared), label).toBe("labelled");
    }
  });
  it("checksum: another stored checksum, none at all, or a declared one that is not hex", () => {
    expect(landedVerdict({ ...good, sha256: "0".repeat(64) }, declared)).toBe("checksum");
    expect(landedVerdict({ ...good, sha256: null }, declared)).toBe("checksum");
    expect(landedVerdict(good, { bytes: 5, sha256: HELLO_SHA256_B64 })).toBe("checksum");
  });
});

describe("what an S3 answer says of an object", () => {
  it("labels: each of the six once, in order, metadata from any x-amz-meta-* header", () => {
    const h = new Headers({ "content-disposition": "attachment", "cache-control": "public", "x-amz-meta-a": "1", "x-amz-meta-b": "2", "content-type": "image/png", etag: '"x"' });
    expect(labelsOf((n) => h.get(n), h.keys())).toEqual(["cache-control", "content-disposition", "metadata"]);
    const all = new Headers({ expires: "x", "content-language": "en", "content-encoding": "gzip", "content-disposition": "a", "cache-control": "b", "x-amz-meta-c": "d" });
    expect(labelsOf((n) => all.get(n), all.keys())).toEqual(["cache-control", "content-encoding", "content-disposition", "content-language", "expires", "metadata"]);
    const none = new Headers({ "content-type": "image/png", "content-length": "5", "x-amz-checksum-sha256": HELLO_SHA256_B64 });
    expect(labelsOf((n) => none.get(n), none.keys())).toEqual([]);
  });

  it("the stored checksum: base64 of 32 bytes as hex, anything else none", () => {
    expect(sha256HexOfBase64(HELLO_SHA256_B64)).toBe(HELLO_SHA256);
    for (const bad of [null, "", "abc", `${HELLO_SHA256_B64.slice(0, -1)}`, "AAAA-0", `${HELLO_SHA256_B64}-1`, "x".repeat(43) + "="]) {
      const got = sha256HexOfBase64(bad);
      if (bad === "x".repeat(43) + "=") expect(got === null || got.length === 64).toBe(true);
      else expect(got, String(bad)).toBe(null);
    }
  });

  it("a look reads 1 to 65,536 first bytes", () => {
    expect(MAX_INSPECT_BYTES).toBe(65_536);
    for (const ok of [1, 16, 65_536]) expect(() => checkWantBytes(ok)).not.toThrow();
    for (const bad of [0, -1, 65_537, 1.5, Number.NaN, "16"]) expect(() => checkWantBytes(bad), String(bad)).toThrow("direct: bad length");
  });
});

describe("the storage's rule a body of another length than signed cannot reach over HTTP", () => {
  it("is 403, and nothing is taken", async () => {
    const put = await directPresign(SIGNING, { key: PART, bytes: 5, sha256: HELLO_SHA256, contentType: "video/mp4" }, NOW);
    const ctx = { accountId: ACCOUNT, accessKeyId: KEY_ID, secret: SECRET, now: NOW, hasBucket: (b: string) => b === BUCKET, hasObject: () => false };
    const hello = new TextEncoder().encode("hello");
    expect((await decidePresigned({ method: "PUT", url: put.url, headers: put.headers, body: hello }, ctx)).ok).toBe(true);
    expect(await decidePresigned({ method: "PUT", url: put.url, headers: put.headers, body: new TextEncoder().encode("hello!") }, ctx)).toEqual({ ok: false, status: 403, code: "SignatureDoesNotMatch" });
    expect(await decidePresigned({ method: "PUT", url: put.url, headers: put.headers, body: new TextEncoder().encode("hell") }, ctx)).toEqual({ ok: false, status: 403, code: "SignatureDoesNotMatch" });
  });
});

describe("the Worker's signing settings", () => {
  const FOUR = { R2_ACCOUNT_ID: ACCOUNT, R2_PRIVATE_BUCKET: BUCKET, R2_ACCESS_KEY_ID: KEY_ID, R2_SECRET_ACCESS_KEY: SECRET };
  const untouched = (name: string) =>
    new Proxy(
      {},
      {
        get() {
          throw new Error(`the ${name} binding was used`);
        },
      },
    );
  const bindings = () => ({ DB: untouched("DB"), DRAFTS: untouched("DRAFTS"), PUB: untouched("PUB"), PUBLIC_IMAGE_BASE: "" });

  it("are absent by default, and the Worker then has no DirectStore", () => {
    expect(directSettings({})).toEqual({ ok: true, signing: null });
    expect(directSettings({ R2_ACCOUNT_ID: "", R2_PRIVATE_BUCKET: "  " })).toEqual({ ok: true, signing: null });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const deps = entry.depsFromEnv(bindings(), null);
    expect("direct" in deps).toBe(false);
    // Removing and looking at direct objects needs only the binding: there with no signing at all (card U3).
    expect([typeof deps.directObjects?.remove, typeof deps.directObjects?.inspect, "presignPut" in (deps.directObjects ?? {})]).toEqual(["function", "function", false]);
    expect(err).not.toHaveBeenCalled();
  });

  it("with all four, give the Worker a DirectStore, whose secret never prints", () => {
    const checked = directSettings(FOUR);
    if (!checked.ok || checked.signing === null) throw new Error("expected signing");
    expect(checked.signing.accountId).toBe(ACCOUNT);
    expect(checked.signing.bucket).toBe(BUCKET);
    expect(checked.signing.credentials.accessKeyId).toBe(KEY_ID);
    expect(checked.signing.credentials.secret.reveal()).toBe(SECRET);
    expect(JSON.stringify(checked)).not.toContain(SECRET);
    expect(String(checked.signing.credentials.secret)).toBe("[hidden]");
    const deps = entry.depsFromEnv({ ...bindings(), ...FOUR }, null);
    expect(typeof deps.direct?.presignPut).toBe("function");
    expect(typeof deps.directObjects?.remove).toBe("function");
    expect(JSON.stringify(deps.direct)).not.toContain(SECRET);
  });

  it("some but not all, or one of the wrong shape, is one fixed line naming settings, never a value, and no DirectStore", () => {
    for (const name of Object.keys(FOUR)) {
      const partial = directSettings({ ...FOUR, [name]: undefined });
      expect(partial.ok, name).toBe(false);
      if (!partial.ok) {
        expect(partial.problem, name).toContain(name);
        expect(partial.problem).not.toContain(SECRET);
        expect(partial.problem).not.toContain(ACCOUNT);
      }
    }
    for (const [name, value] of [["R2_ACCOUNT_ID", "ABC"], ["R2_PRIVATE_BUCKET", "Bad_Bucket"], ["R2_ACCESS_KEY_ID", "short"], ["R2_SECRET_ACCESS_KEY", `${SECRET} tail`], ["R2_SECRET_ACCESS_KEY", 42]] as const) {
      const bad = directSettings({ ...FOUR, [name]: value });
      expect(bad, name).toEqual({ ok: false, problem: `direct uploads: ${name} cannot be used, so uploads go through the server. Fix it, or remove all four of R2_ACCOUNT_ID, R2_PRIVATE_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY.` });
    }
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const deps = entry.depsFromEnv({ ...bindings(), ...FOUR, R2_ACCESS_KEY_ID: undefined }, null);
    expect("direct" in deps).toBe(false);
    // A broken signing setting never takes the remover away: the clean-up and every removal go on.
    expect(typeof deps.directObjects?.remove).toBe("function");
    for (const call of err.mock.calls) expect(String(call[0])).not.toContain(SECRET);
  });
});

describe("the call meter", () => {
  it("counts a look as two storage calls (the Worker's look at the head of an empty object), a removal as one, and signing as none", async () => {
    const calls: string[] = [];
    const direct: DirectStore = {
      presignPut: async () => (calls.push("presign"), { url: "https://x.example/", headers: {}, expiresAt: 0 }),
      inspect: async () => (calls.push("inspect"), null),
      remove: async () => void calls.push("remove"),
    };
    const base = { db: {} as Deps["db"], drafts: {} as Deps["drafts"], pub: {} as Deps["pub"], config: { publicImageBase: "", setupCode: null }, now: () => 0 } satisfies Deps;
    expect(metered(base).deps.direct).toBe(undefined);
    const m = metered({ ...base, direct });
    await m.deps.direct!.presignPut({ key: PART, bytes: 1, sha256: HELLO_SHA256, contentType: "video/mp4" });
    expect(m.calls()).toBe(0);
    await m.deps.direct!.inspect(PART, 16);
    await m.deps.direct!.remove(PART);
    expect(m.calls()).toBe(DIRECT_INSPECT_CALLS + 1);
    expect(DIRECT_INSPECT_CALLS).toBe(2);
    expect(calls).toEqual(["presign", "inspect", "remove"]);
  });
});

describe("the Worker's look when the binding's ranged get fails", () => {
  type Files = { R2DirectStore: new (bucket: unknown, signing: DirectSigning, now?: () => number) => DirectStore };
  const FILES_PATH = "../src/cloudflare/files.ts";
  const files = import.meta.glob("../src/cloudflare/files.ts");
  /** A binding whose ranged get throws, and whose head answers `head`. */
  const failing = (head: { size: number } | null) => {
    const asked: string[] = [];
    const bucket = {
      get: async () => {
        asked.push("get");
        throw new Error("binding: the range cannot be read");
      },
      head: async () => (asked.push("head"), head === null ? null : { size: head.size, httpMetadata: {}, customMetadata: {}, checksums: {} }),
    };
    return { bucket, asked };
  };

  it("an empty object: its head, with no bytes, after one second request", async () => {
    const { R2DirectStore } = (await files[FILES_PATH]()) as Files;
    const { bucket, asked } = failing({ size: 0 });
    expect(await new R2DirectStore(bucket, SIGNING).inspect(PART, 16)).toEqual({ size: 0, sha256: null, head: new Uint8Array(0), labels: [] });
    expect(asked).toEqual(["get", "head"]);
  });

  it("an object of some bytes, or one that is gone: the get's own error, never an empty head", async () => {
    const { R2DirectStore } = (await files[FILES_PATH]()) as Files;
    for (const head of [{ size: 1 }, { size: 5000 }, null]) {
      const { bucket } = failing(head);
      await expect(new R2DirectStore(bucket, SIGNING).inspect(PART, 16), JSON.stringify(head)).rejects.toThrow("binding: the range cannot be read");
    }
  });
});
