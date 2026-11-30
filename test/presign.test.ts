// The signing of upload addresses (src/presign.ts, U1), under both test configs so the Web Crypto
// code is proven on Node and on the Workers runtime. No network and no real key: the keys below
// are AWS's published example key pair. Every expected value is either published by AWS or
// worked out step by step in the comments, never taken from this signer's own output.
import { describe, expect, it } from "vitest";
import { PresignError, presignPut, type PresignPutOptions } from "../src/presign.ts";
import { signingKey, signQuery } from "../src/presign-sigv4.internal.ts";
import { verifyPresigned } from "./presign-verify.ts";

/** The example key pair of the S3 pages on Signature Version 4, presigned URLs among them. */
const S3_EXAMPLE = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secret: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };
const CREDS = { accessKeyId: S3_EXAMPLE.accessKeyId, secret: { reveal: () => S3_EXAMPLE.secret } };

/**
 * The shapes of the two kinds of key the uploads will sign, from the key-naming code:
 * stepKey in src/uploads.ts (`u/<upload id>/step-NNN.<png|jpg>`, the id from newId("up")) and
 * objectKey in src/media.ts (`m/<item id>/part-NNN.<claim>`, the id from newId("med") and the
 * claim its 24 hex characters).
 */
const STEP_KEY = /^u\/up_[0-9a-f]{24}\/step-[0-9]{3}\.(?:png|jpg)$/;
const PART_KEY = /^m\/med_[0-9a-f]{24}\/part-[0-9]{3}\.[0-9a-f]{24}$/;

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const HOST = `${ACCOUNT}.r2.cloudflarestorage.com`;
const PART = "m/med_0123456789abcdef01234567/part-001.89abcdef0123456789abcdef";
const STEP = "u/up_0123456789abcdef01234567/step-001.png";
const HELLO_SHA256 = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
const HELLO_SHA256_B64 = "LPJNul+wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ=";
const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);
/** The four headers every upload address must have signed besides the host. */
const UPLOAD_SIGNED = ["host", "content-length", "content-type", "if-none-match", "x-amz-checksum-sha256"];

function opts(over: Partial<PresignPutOptions> = {}): PresignPutOptions {
  return {
    credentials: CREDS,
    accountId: ACCOUNT,
    bucket: "dp-drafts",
    allowedBuckets: ["dp-drafts"],
    key: PART,
    allowedKeys: [STEP_KEY, PART_KEY],
    bytes: 5,
    maxBytes: 2_000_000,
    sha256: HELLO_SHA256,
    contentType: "application/octet-stream",
    allowedContentTypes: ["application/octet-stream", "image/png", "image/jpeg"],
    expiresIn: 120,
    now: NOW,
    ...over,
  };
}

function hex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

describe("AWS's published presigned-URL example (S3: GET test.txt in examplebucket)", () => {
  // From the S3 page "Authenticating Requests: Using Query Parameters": GET
  // https://examplebucket.s3.amazonaws.com/test.txt, X-Amz-Date 20130524T000000Z, an address
  // good for 86400 seconds, region us-east-1, only the host signed, the payload UNSIGNED-PAYLOAD.
  const input = {
    method: "GET",
    host: "examplebucket.s3.amazonaws.com",
    path: "/test.txt",
    headers: { host: "examplebucket.s3.amazonaws.com" },
    amzDate: "20130524T000000Z",
    expiresIn: 86400,
    region: "us-east-1",
    service: "s3",
    credentials: CREDS,
  };

  it("has the published canonical request and its hash", async () => {
    const s = await signQuery(input);
    expect(s.canonicalRequest).toBe(
      [
        "GET",
        "/test.txt",
        "X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host",
        "host:examplebucket.s3.amazonaws.com",
        "",
        "host",
        "UNSIGNED-PAYLOAD",
      ].join("\n"),
    );
    expect(s.stringToSign).toBe(["AWS4-HMAC-SHA256", "20130524T000000Z", "20130524/us-east-1/s3/aws4_request", "3bfa292879f6447bbcda7001decf97f4a54dc650c8942174ae0a9121cf58ad04"].join("\n"));
  });

  it("has the published signature", async () => {
    const s = await signQuery(input);
    expect(s.signature).toBe("aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
    expect(s.url).toBe(
      "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
  });

  it("verifies through the independent checker, and is expired one second after its 86400", async () => {
    const s = await signQuery(input);
    const start = Date.UTC(2013, 4, 24);
    expect(await verifyPresigned({ method: "GET", url: s.url, headers: {} }, S3_EXAMPLE.secret, start + 1000, ["host"])).toEqual({ ok: true, accessKeyId: "AKIAIOSFODNN7EXAMPLE" });
    expect(await verifyPresigned({ method: "GET", url: s.url, headers: {} }, S3_EXAMPLE.secret, start + 86_401_000, ["host"])).toEqual({ ok: false, reason: "expired" });
  });
});

describe("the signing key, through Web Crypto", () => {
  it("is the one of AWS's published example of deriving a signing key (20120215, us-east-1, iam)", async () => {
    const key = await signingKey("wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", "20120215", "us-east-1", "iam");
    expect(hex(key)).toBe("f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d");
  });
});

describe("a PUT worked out by hand", () => {
  // Inputs: account 0123456789abcdef0123456789abcdef, bucket dp-drafts, the part key
  // m/med_0123456789abcdef01234567/part-001.89abcdef0123456789abcdef, the 5 bytes "hello",
  // application/octet-stream, 120 seconds from 2026-11-29 12:00:00 UTC, the S3 example key pair.
  //
  // 1. The declared SHA-256 of "hello" is 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824;
  //    its 32 bytes in base64 are LPJNul+wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ=.
  // 2. The scope is 20261129/auto/s3/aws4_request, so the credential is
  //    AKIAIOSFODNN7EXAMPLE/20261129/auto/s3/aws4_request, each "/" encoded as %2F in the query.
  // 3. The signed headers, in lower case and sorted:
  //    content-length;content-type;host;if-none-match;x-amz-checksum-sha256 (";" is %3B in the query).
  // 4. The canonical request is these six parts joined by newlines (the headers block ends in its
  //    own newline, so a blank line follows it):
  //      PUT
  //      /dp-drafts/m/med_0123456789abcdef01234567/part-001.89abcdef0123456789abcdef
  //      X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261129%2Fauto%2Fs3%2Faws4_request&X-Amz-Date=20261129T120000Z&X-Amz-Expires=120&X-Amz-SignedHeaders=content-length%3Bcontent-type%3Bhost%3Bif-none-match%3Bx-amz-checksum-sha256
  //      content-length:5
  //      content-type:application/octet-stream
  //      host:0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com
  //      if-none-match:*
  //      x-amz-checksum-sha256:LPJNul+wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ=
  //      (blank)
  //      content-length;content-type;host;if-none-match;x-amz-checksum-sha256
  //      UNSIGNED-PAYLOAD
  //    Its SHA-256 is ab295bb5af54c511d105c9f64fb83f904444833a12ebb906b8d2c649757be92c.
  // 5. The string to sign: AWS4-HMAC-SHA256, 20261129T120000Z, 20261129/auto/s3/aws4_request and
  //    that hash, joined by newlines.
  // 6. The signing key, each step an HMAC-SHA256 keyed by the one before:
  //      kDate    = HMAC("AWS4" + secret, "20261129")  = 989186848939d00a53a552e3bef10361321bfae397bcd72b1bb3a465a5892df4
  //      kRegion  = HMAC(kDate, "auto")                 = d7da6875a3a010b2bf55a617fb292713a1a911aab7bda8112ecdf771d855615f
  //      kService = HMAC(kRegion, "s3")                 = 6b4709c78b5a27c0cfe2169574e2058389e8b512d9167c12bac5bb47752ebb94
  //      kSigning = HMAC(kService, "aws4_request")      = 7f0fe627fa8fed116c2f16cf7fc214b5a94bf1abec024e0df096fd2de47ba5cd
  // 7. The signature is HMAC(kSigning, string to sign) in hex:
  //      197cb6c75c7351cb2507cf0168520fea7ae2982b8cfc8dd46e15bc1839193093
  // (Steps 4 to 7 were worked with node:crypto's createHash and createHmac, not with this module.)
  const SIGNATURE = "197cb6c75c7351cb2507cf0168520fea7ae2982b8cfc8dd46e15bc1839193093";
  const QUERY =
    "X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261129%2Fauto%2Fs3%2Faws4_request&X-Amz-Date=20261129T120000Z&X-Amz-Expires=120&X-Amz-SignedHeaders=content-length%3Bcontent-type%3Bhost%3Bif-none-match%3Bx-amz-checksum-sha256";

  it("has the canonical request, string to sign and signing key of steps 4 to 6", async () => {
    const s = await signQuery({
      method: "PUT",
      host: HOST,
      path: `/dp-drafts/${PART}`,
      headers: { host: HOST, "content-length": "5", "content-type": "application/octet-stream", "if-none-match": "*", "x-amz-checksum-sha256": HELLO_SHA256_B64 },
      amzDate: "20261129T120000Z",
      expiresIn: 120,
      region: "auto",
      service: "s3",
      credentials: CREDS,
    });
    expect(s.canonicalRequest).toBe(
      [
        "PUT",
        `/dp-drafts/${PART}`,
        QUERY,
        `content-length:5\ncontent-type:application/octet-stream\nhost:${HOST}\nif-none-match:*\nx-amz-checksum-sha256:${HELLO_SHA256_B64}\n`,
        "content-length;content-type;host;if-none-match;x-amz-checksum-sha256",
        "UNSIGNED-PAYLOAD",
      ].join("\n"),
    );
    expect(s.stringToSign).toBe(["AWS4-HMAC-SHA256", "20261129T120000Z", "20261129/auto/s3/aws4_request", "ab295bb5af54c511d105c9f64fb83f904444833a12ebb906b8d2c649757be92c"].join("\n"));
    expect(hex(await signingKey(S3_EXAMPLE.secret, "20261129", "auto", "s3"))).toBe("7f0fe627fa8fed116c2f16cf7fc214b5a94bf1abec024e0df096fd2de47ba5cd");
    expect(s.signature).toBe(SIGNATURE);
  });

  it("is exactly what presignPut gives: the URL, the headers to send, and the end of its time", async () => {
    const p = await presignPut(opts());
    expect(p.url).toBe(`https://${HOST}/dp-drafts/${PART}?${QUERY}&X-Amz-Signature=${SIGNATURE}`);
    expect(p.headers).toEqual({ "content-length": "5", "content-type": "application/octet-stream", "if-none-match": "*", "x-amz-checksum-sha256": HELLO_SHA256_B64 });
    expect(p.expiresAt).toBe(NOW + 120_000);
  });

  it("takes the SHA-256 as 32 bytes as well as 64 hex characters, in either case", async () => {
    const bytes = Uint8Array.from(HELLO_SHA256.match(/../g)!.map((b) => parseInt(b, 16)));
    expect((await presignPut(opts({ sha256: bytes }))).url).toContain(SIGNATURE);
    expect((await presignPut(opts({ sha256: HELLO_SHA256.toUpperCase() }))).url).toContain(SIGNATURE);
  });

  it("signs the whole second the clock is in, and counts the time from it", async () => {
    const p = await presignPut(opts({ now: NOW + 999 }));
    expect(p.url).toContain(SIGNATURE);
    expect(p.expiresAt).toBe(NOW + 120_000);
  });
});

describe("presignPut and the independent checker", () => {
  async function signed() {
    const p = await presignPut(opts({ key: STEP, contentType: "image/png", bytes: 1234 }));
    const headers: Record<string, string> = { ...p.headers };
    return { p, req: { method: "PUT", url: p.url, headers } };
  }

  it("a correct request verifies, up to the last second of its time", async () => {
    const { req } = await signed();
    expect(await verifyPresigned(req, S3_EXAMPLE.secret, NOW, UPLOAD_SIGNED)).toEqual({ ok: true, accessKeyId: S3_EXAMPLE.accessKeyId });
    expect(await verifyPresigned(req, S3_EXAMPLE.secret, NOW + 120_000, UPLOAD_SIGNED)).toMatchObject({ ok: true });
  });

  it("fails after its time", async () => {
    const { req } = await signed();
    expect(await verifyPresigned(req, S3_EXAMPLE.secret, NOW + 120_001, UPLOAD_SIGNED)).toEqual({ ok: false, reason: "expired" });
  });

  it("fails with another secret", async () => {
    const { req } = await signed();
    expect(await verifyPresigned(req, "another-secret", NOW, UPLOAD_SIGNED)).toEqual({ ok: false, reason: "signature" });
  });

  it("fails when any signed header's value is changed", async () => {
    const { req } = await signed();
    const changed: Record<string, string> = { "content-length": "1235", "content-type": "image/jpeg", "if-none-match": "\"abc\"", "x-amz-checksum-sha256": "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=" };
    for (const [name, value] of Object.entries(changed)) {
      expect(await verifyPresigned({ ...req, headers: { ...req.headers, [name]: value } }, S3_EXAMPLE.secret, NOW, UPLOAD_SIGNED), name).toEqual({ ok: false, reason: "signature" });
    }
    const otherHost = req.url.replace(HOST, `fedcba9876543210fedcba9876543210.r2.cloudflarestorage.com`);
    expect(await verifyPresigned({ ...req, url: otherHost }, S3_EXAMPLE.secret, NOW, UPLOAD_SIGNED)).toEqual({ ok: false, reason: "signature" });
  });

  it("fails when a signed header is left out", async () => {
    const { req } = await signed();
    for (const name of Object.keys(req.headers)) {
      const headers = { ...req.headers };
      delete headers[name];
      expect(await verifyPresigned({ ...req, headers }, S3_EXAMPLE.secret, NOW, UPLOAD_SIGNED), name).toEqual({ ok: false, reason: "missing-header" });
    }
  });

  it("fails when the path is changed", async () => {
    const { req } = await signed();
    for (const url of [req.url.replace("step-001.png", "step-002.png"), req.url.replace("/dp-drafts/", "/dp-public/"), req.url.replace("/u/", "/u%2F")]) {
      expect(await verifyPresigned({ ...req, url }, S3_EXAMPLE.secret, NOW, UPLOAD_SIGNED), url).toEqual({ ok: false, reason: "signature" });
    }
  });

  it("fails when the expiry is changed", async () => {
    const { req } = await signed();
    const url = req.url.replace("X-Amz-Expires=120", "X-Amz-Expires=300");
    expect(await verifyPresigned({ ...req, url }, S3_EXAMPLE.secret, NOW, UPLOAD_SIGNED)).toEqual({ ok: false, reason: "signature" });
  });

  it("fails when the method is changed", async () => {
    const { req } = await signed();
    for (const method of ["GET", "DELETE", "POST", "HEAD"]) {
      expect(await verifyPresigned({ ...req, method }, S3_EXAMPLE.secret, NOW, UPLOAD_SIGNED), method).toEqual({ ok: false, reason: "signature" });
    }
  });

  it("refuses an address that did not sign every header the caller requires", async () => {
    const s = await signQuery({ method: "PUT", host: HOST, path: `/dp-drafts/${STEP}`, headers: { "content-type": "image/png" }, amzDate: "20261129T120000Z", expiresIn: 120, region: "auto", service: "s3", credentials: CREDS });
    const req = { method: "PUT", url: s.url, headers: { "content-type": "image/png" } };
    expect(await verifyPresigned(req, S3_EXAMPLE.secret, NOW, ["host", "content-type"])).toMatchObject({ ok: true });
    expect(await verifyPresigned(req, S3_EXAMPLE.secret, NOW, UPLOAD_SIGNED)).toEqual({ ok: false, reason: "not-signed" });
  });

  it("refuses an x-amz-* header that is sent but not signed", async () => {
    const { req } = await signed();
    for (const [name, value] of [["x-amz-storage-class", "STANDARD"], ["X-Amz-Meta-Note", "hi"], ["x-amz-content-sha256", "UNSIGNED-PAYLOAD"]]) {
      expect(await verifyPresigned({ ...req, headers: { ...req.headers, [name]: value } }, S3_EXAMPLE.secret, NOW, UPLOAD_SIGNED), name).toEqual({ ok: false, reason: "unsigned-header" });
    }
  });

  it("never takes an x-amz-content-sha256 header as the payload's marker", async () => {
    // A request signed with the header's value as the last line of the canonical request, as a
    // header-signed request would be: the checker always uses UNSIGNED-PAYLOAD, so it fails.
    const marker = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const headers = { "content-type": "image/png", "x-amz-content-sha256": marker };
    const s = await signQuery({ method: "PUT", host: HOST, path: `/dp-drafts/${STEP}`, headers, amzDate: "20261129T120000Z", expiresIn: 120, region: "auto", service: "s3", credentials: CREDS });
    const canonical = s.canonicalRequest.replace(/UNSIGNED-PAYLOAD$/, marker);
    const digest = hex(await crypto.subtle.digest("SHA-256", new Uint8Array(new TextEncoder().encode(canonical))));
    const toSign = ["AWS4-HMAC-SHA256", "20261129T120000Z", "20261129/auto/s3/aws4_request", digest].join("\n");
    const key = await crypto.subtle.importKey("raw", await signingKey(S3_EXAMPLE.secret, "20261129", "auto", "s3"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const forged = hex(await crypto.subtle.sign("HMAC", key, new Uint8Array(new TextEncoder().encode(toSign))));
    const url = s.url.replace(/X-Amz-Signature=[0-9a-f]+$/, `X-Amz-Signature=${forged}`);
    expect(await verifyPresigned({ method: "PUT", url, headers }, S3_EXAMPLE.secret, NOW, ["host"])).toEqual({ ok: false, reason: "signature" });
    // The same request as signed, with UNSIGNED-PAYLOAD, does verify: the header itself is not the fault.
    expect(await verifyPresigned({ method: "PUT", url: s.url, headers }, S3_EXAMPLE.secret, NOW, ["host"])).toMatchObject({ ok: true });
  });

  it("refuses a path that is not sent in its encoded form", async () => {
    const s = await signQuery({ method: "PUT", host: HOST, path: "/dp-drafts/a b/c~d", headers: {}, amzDate: "20261129T120000Z", expiresIn: 120, region: "auto", service: "s3", credentials: CREDS });
    expect(s.url).toContain("/dp-drafts/a%20b/c~d?");
    const req = { method: "PUT", url: s.url, headers: {} };
    expect(await verifyPresigned(req, S3_EXAMPLE.secret, NOW, ["host"])).toMatchObject({ ok: true });
    for (const url of [s.url.replace("a%20b", "a b"), s.url.replace("c~d", "c%7Ed"), s.url.replace("a%20b", "a%20%62")]) {
      expect(await verifyPresigned({ ...req, url }, S3_EXAMPLE.secret, NOW, ["host"]), url).toEqual({ ok: false, reason: "path-encoding" });
    }
    expect(await verifyPresigned({ ...req, url: s.url.replace("a%20b", "a%ZZb") }, S3_EXAMPLE.secret, NOW, ["host"])).toEqual({ ok: false, reason: "path-encoding" });
  });

  it("gives exactly the four headers to send, in lower case, without the host", async () => {
    const { p } = await signed();
    expect(Object.keys(p.headers).sort()).toEqual(["content-length", "content-type", "if-none-match", "x-amz-checksum-sha256"]);
    expect(p.headers["content-length"]).toBe("1234");
    expect(p.headers["if-none-match"]).toBe("*");
    expect(new URL(p.url).searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;content-type;host;if-none-match;x-amz-checksum-sha256");
  });

  it("never puts the secret in what it returns", async () => {
    const { p } = await signed();
    const text = JSON.stringify(p);
    expect(text).not.toContain(S3_EXAMPLE.secret);
    expect(text).not.toContain(encodeURIComponent(S3_EXAMPLE.secret));
  });
});

describe("the expiry reaches the address", () => {
  for (const expiresIn of [300, 1]) {
    it(`for ${expiresIn} seconds: X-Amz-Expires=${expiresIn}, taken to the last millisecond and refused one after`, async () => {
      const p = await presignPut(opts({ expiresIn }));
      expect(new URL(p.url).searchParams.get("X-Amz-Expires")).toBe(String(expiresIn));
      expect(p.url).toContain(`&X-Amz-Expires=${expiresIn}&`);
      expect(p.expiresAt).toBe(NOW + expiresIn * 1000);
      const req = { method: "PUT", url: p.url, headers: { ...p.headers } };
      expect(await verifyPresigned(req, S3_EXAMPLE.secret, NOW + expiresIn * 1000, UPLOAD_SIGNED)).toMatchObject({ ok: true });
      expect(await verifyPresigned(req, S3_EXAMPLE.secret, NOW + expiresIn * 1000 + 1, UPLOAD_SIGNED)).toEqual({ ok: false, reason: "expired" });
    });
  }
});

describe("the guards, which refuse before anything is signed", () => {
  async function refused(over: Partial<PresignPutOptions>, reason: string): Promise<void> {
    let revealed = false;
    const credentials = { accessKeyId: S3_EXAMPLE.accessKeyId, secret: { reveal: () => ((revealed = true), S3_EXAMPLE.secret) } };
    const err = await presignPut(opts({ credentials, ...over })).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err, JSON.stringify(over, (_k, v) => (v instanceof RegExp ? String(v) : v))).toBeInstanceOf(PresignError);
    expect((err as PresignError).reason).toBe(reason);
    expect(revealed, "the secret was read").toBe(false);
  }

  it("takes both key shapes of the key-naming code", async () => {
    await expect(presignPut(opts({ key: STEP }))).resolves.toBeTruthy();
    await expect(presignPut(opts({ key: "u/up_0123456789abcdef01234567/step-123.jpg" }))).resolves.toBeTruthy();
    await expect(presignPut(opts({ key: PART }))).resolves.toBeTruthy();
  });

  it("refuses an expiry outside 1 to 300 seconds, or not a whole number", async () => {
    for (const expiresIn of [0, -1, 301, 3600, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) await refused({ expiresIn }, "expiry");
    await expect(presignPut(opts({ expiresIn: 1 }))).resolves.toBeTruthy();
    await expect(presignPut(opts({ expiresIn: 300 }))).resolves.toBeTruthy();
  });

  it("refuses a byte count that is not a positive safe integer, or above the maximum", async () => {
    for (const bytes of [0, -5, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, 2_000_001]) await refused({ bytes }, "bytes");
    await expect(presignPut(opts({ bytes: 2_000_000 }))).resolves.toBeTruthy();
    await expect(presignPut(opts({ bytes: 1 }))).resolves.toBeTruthy();
  });

  it("refuses a maximum that is not a positive safe integer", async () => {
    for (const maxBytes of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) await refused({ maxBytes }, "maxBytes");
  });

  it("refuses a SHA-256 that is not exactly 32 bytes or 64 hex characters", async () => {
    for (const sha256 of ["", HELLO_SHA256.slice(0, 62), `${HELLO_SHA256}00`, `${HELLO_SHA256.slice(0, 63)}g`, ` ${HELLO_SHA256.slice(1)}`, HELLO_SHA256_B64]) await refused({ sha256 }, "sha256");
    for (const sha256 of [new Uint8Array(31), new Uint8Array(33), new Uint8Array(0)]) await refused({ sha256 }, "sha256");
  });

  it("refuses a key that is empty, starts with a slash, has an empty, . or .. segment, or a control character", async () => {
    // A pattern that would take any of these, so that it is the key rules that refuse them.
    const allowedKeys = [/[\s\S]*/];
    for (const key of ["", "/u/x", "u//x", "u/x/", "u/./x", "u/../x", ".", "..", "u/x/.", "u/x/..", "u/x\u0000", "u/x\ny", "u/\u007fx", "u/x\ty"]) await refused({ key, allowedKeys }, "key");
  });

  it("refuses a key with any character outside A-Z a-z 0-9 . _ - /", async () => {
    const allowedKeys = [/[\s\S]*/];
    // A space, + = % ~, a non-ASCII letter, U+2028, a bidi override, U+FEFF, lone surrogates, and a few more.
    const odd = [" ", "+", "=", "%", "~", "é", " ", "‮", "﻿", "\ud800", "\udc00", "*", "?", "#", "\\", ":"];
    for (const c of odd) await refused({ key: `u/a${c}b`, allowedKeys }, "key");
    await expect(presignPut(opts({ key: "u/A-z_0.9/x", allowedKeys }))).resolves.toBeTruthy();
  });

  it("refuses a key longer than 512 bytes", async () => {
    await refused({ key: `u/${"a".repeat(511)}`, allowedKeys: [/[\s\S]*/] }, "key");
  });

  it("refuses a key that matches none of the allowed patterns", async () => {
    for (const key of [
      "u/up_0123456789abcdef01234567/step-001.gif",
      "u/up_0123456789abcdef01234567/logo.png",
      "u/up_0123456789ABCDEF01234567/step-001.png",
      "m/med_0123456789abcdef01234567/preview.89abcdef0123456789abcdef.png",
      "m/med_0123456789abcdef01234567/part-01.89abcdef0123456789abcdef",
      "p/abc/step-001.png",
      `${PART}x`,
      `x${STEP}`,
    ])
      await refused({ key }, "key");
    await refused({ key: STEP, allowedKeys: [PART_KEY] }, "key");
    await refused({ key: PART, allowedKeys: [STEP_KEY] }, "key");
  });

  it("refuses no patterns, a pattern with a flag other than u, or something that is not a real pattern", async () => {
    await refused({ allowedKeys: [] }, "keyPatterns");
    for (const flag of ["g", "y", "i", "m", "s", "d", "gu", "iu"]) await refused({ allowedKeys: [new RegExp(PART_KEY.source, flag)] }, "keyPatterns");
    const fake = { source: ".*", flags: "", test: () => true } as unknown as RegExp;
    await refused({ allowedKeys: [fake] }, "keyPatterns");
    await refused({ allowedKeys: [RegExp.prototype] }, "keyPatterns");
    await expect(presignPut(opts({ allowedKeys: [new RegExp(PART_KEY.source, "u")] }))).resolves.toBeTruthy();
  });

  it("matches each pattern whole, so its own anchors, alternation or an escaped $ cannot widen it", async () => {
    // Unanchored: matched whole, it takes only the exact text.
    await refused({ key: PART, allowedKeys: [/part-001/] }, "key");
    await refused({ key: PART, allowedKeys: [/^m\//] }, "key");
    // Alternation: /^a|b$/ on its own takes any key that starts with a or ends with b.
    expect(/^a|b$/.test("a/x/z")).toBe(true);
    await refused({ key: "a/x/z", allowedKeys: [/^a|b$/] }, "key");
    await refused({ key: "z/x/b", allowedKeys: [/^a|b$/] }, "key");
    await expect(presignPut(opts({ key: "a", allowedKeys: [/^a|b$/] }))).resolves.toBeTruthy();
    // An escaped $ at the end is a literal $, not an anchor, though the source ends in "$".
    expect(/^m\/.*\$/.source.endsWith("$")).toBe(true);
    await refused({ key: "m/x", allowedKeys: [/^m\/.*\$/] }, "key");
  });

  it("is not widened by the m flag, nor by a subclass's own test, source or flags", async () => {
    // With m, /^ok$/m.test takes a key with "ok" on a line of its own: the flag is refused, and
    // the whole match of the plain source refuses such a key anyway.
    expect(/^ok$/m.test("ok\nu/x")).toBe(true);
    await refused({ key: "ok\nu/x", allowedKeys: [/^ok$/m] }, "keyPatterns");
    await refused({ key: "ok\nu/x", allowedKeys: [/^ok$/] }, "key");
    class Lenient extends RegExp {
      override test(): boolean {
        return true;
      }
      override get source(): string {
        return "[\\s\\S]*";
      }
      override get flags(): string {
        return "";
      }
    }
    const lenient = new Lenient(STEP_KEY.source);
    expect(RegExp.prototype.test.call(STEP_KEY, PART)).toBe(false);
    expect((lenient as { test(s: string): boolean }).test(PART)).toBe(true);
    await refused({ key: PART, allowedKeys: [lenient] }, "key");
    await expect(presignPut(opts({ key: STEP, allowedKeys: [lenient] }))).resolves.toBeTruthy();
    // A subclass made with the i flag cannot hide it behind its own flags getter.
    await refused({ allowedKeys: [new Lenient(PART_KEY.source, "i")] }, "keyPatterns");
  });

  it("refuses a bucket that is not in the allowed list, compared exactly", async () => {
    await refused({ bucket: "dp-public" }, "bucket");
    await refused({ bucket: "dp-drafts", allowedBuckets: [] }, "bucket");
    await refused({ bucket: "dp-drafts", allowedBuckets: ["dp-drafts-2", "DP-DRAFTS", "dp-draft", " dp-drafts"] }, "bucket");
    await expect(presignPut(opts({ bucket: "dp-other", allowedBuckets: ["dp-drafts", "dp-other"] }))).resolves.toBeTruthy();
  });

  it("refuses a bucket name outside [a-z0-9][a-z0-9-]{1,61}[a-z0-9], even when it is in the list", async () => {
    for (const bucket of ["", "ab", "-abc", "abc-", "Abc", "a_b", "a.b", "a/b", "a".repeat(64), "dp drafts"]) await refused({ bucket, allowedBuckets: [bucket] }, "bucket");
    await expect(presignPut(opts({ bucket: "abc", allowedBuckets: ["abc"] }))).resolves.toBeTruthy();
    await expect(presignPut(opts({ bucket: "a".repeat(63), allowedBuckets: ["a".repeat(63)] }))).resolves.toBeTruthy();
  });

  it("refuses an account id that is not 32 lower-case hex characters", async () => {
    for (const accountId of ["", ACCOUNT.slice(1), `${ACCOUNT}0`, ACCOUNT.toUpperCase(), `${ACCOUNT.slice(0, 31)}g`, `${ACCOUNT.slice(0, 16)}.evil.example/${ACCOUNT.slice(0, 2)}`]) await refused({ accountId }, "account");
  });

  it("refuses a content type outside the given list", async () => {
    await refused({ contentType: "text/html" }, "contentType");
    await refused({ contentType: "image/PNG" }, "contentType");
    await refused({ contentType: "image/png " }, "contentType");
    await refused({ contentType: "image/png", allowedContentTypes: [] }, "contentType");
    await refused({ contentType: "image/png\nx-evil: 1", allowedContentTypes: ["image/png\nx-evil: 1"] }, "contentType");
  });

  it("refuses an access key id that could not be one, and a clock that is not a number", async () => {
    for (const accessKeyId of ["", "AKIA/EXAMPLE0000000", "AKIA EXAMPLE0000000", "short"]) await refused({ credentials: { accessKeyId, secret: { reveal: () => "x" } } }, "accessKey");
    for (const now of [Number.NaN, Number.POSITIVE_INFINITY, -1, 253402300800000, 1e300, Number.MAX_VALUE]) await refused({ now }, "clock");
    await expect(presignPut(opts({ now: 253402300799999, expiresIn: 1 }))).resolves.toBeTruthy();
  });

  it("turns a secret that cannot be read into a PresignError that names nothing", async () => {
    const cases: unknown[] = [
      {
        accessKeyId: S3_EXAMPLE.accessKeyId,
        secret: {
          reveal: () => {
            throw new Error("the secret is hunter2");
          },
        },
      },
      { accessKeyId: S3_EXAMPLE.accessKeyId },
      { accessKeyId: S3_EXAMPLE.accessKeyId, secret: {} },
      { accessKeyId: S3_EXAMPLE.accessKeyId, secret: { reveal: () => "" } },
      { accessKeyId: S3_EXAMPLE.accessKeyId, secret: { reveal: () => 42 } },
    ];
    for (const credentials of cases) {
      const err = await presignPut(opts({ credentials: credentials as PresignPutOptions["credentials"] })).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PresignError);
      expect((err as PresignError).reason).toBe("signing");
      expect((err as PresignError).message).toBe("presign: the address could not be signed");
      expect((err as PresignError).cause).toBeUndefined();
    }
  });

  it("gives a fixed message that names no value", async () => {
    const err = (await presignPut(opts({ key: "secret-looking/../key" })).catch((e: unknown) => e)) as PresignError;
    expect(err.name).toBe("PresignError");
    expect(err.message).toBe("presign: the key is not one this address may name");
    expect(err.message).not.toContain("secret-looking");
  });
});
