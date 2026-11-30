// Signed upload addresses (U1 of Plan 7a): a short-lived address with which the app can write
// one object straight to the private bucket, without its bytes passing through this server.
//
// What an address allows: one PUT of one object, at the one key the server named, in the one
// bucket it named, of exactly the byte count, content type and SHA-256 the app declared, and
// only while no object is at that key yet (if-none-match: *), for at most five minutes.
// What it does not allow: reading, listing or deleting anything; overwriting an object;
// writing any other key, size, type or content; use after its time. It is not a public
// address, and nothing can be viewed through it. The storage enforces each of these because
// each is signed, as a trial against the real storage showed on 2026-11-30.
//
// The signature is AWS Signature Version 4 in its query-string form, as the storage's S3 API
// takes it: the same scheme src/node/sigv4.ts signs headers with, here written again with Web
// Crypto (crypto.subtle) only and no node: import (src/presign-sigv4.internal.ts), so the same
// code runs on Node and in a Worker.
//
// The clock is passed in, and it must be the server's own trusted clock, never a value taken
// from a request: the address is dated by it, and its time limit counts from that date.
//
// Every guard runs before the secret is read. Every refusal, and every failure while signing
// (a secret that cannot be read, a Web Crypto error), is a PresignError with a fixed message
// that names no value. The secret only goes into the HMAC chain; it is never in what is
// returned or thrown.
//
// Nothing calls this yet: no route, no port.
import { amzDate, signQuery, type SigningCredentials } from "./presign-sigv4.internal.ts";

/** The region and service of the storage's S3 API, as src/node/r2-files.ts signs them. */
const REGION = "auto";
const SERVICE = "s3";
/** The longest an address may live, in seconds. */
const MAX_EXPIRES_SECONDS = 300;
/** The longest key, in bytes: the same limit as checkKey in src/ports.ts. Keys are ASCII here, so bytes are characters. */
const MAX_KEY_BYTES = 512;
/** The characters a key may have. Every key the app writes fits. */
const KEY_CHARS = /^[A-Za-z0-9._\-/]+$/;
/** The last millisecond of the year 9999, the latest moment a date of the scheme can carry. */
const MAX_CLOCK_MS = 253402300799999;
/** RegExp.prototype's own source getter: it reads the pattern's internal slot, and throws for anything that is not a real RegExp. */
const SOURCE_GETTER = Object.getOwnPropertyDescriptor(RegExp.prototype, "source")!.get!;

/** Why an address was refused, in words a log may show: fixed, and never a value. */
const PRESIGN_REASONS = {
  expiry: "the address must live from 1 to 300 whole seconds",
  bytes: "the byte count must be a whole number from 1 to the maximum",
  maxBytes: "the maximum byte count must be a positive whole number",
  sha256: "the SHA-256 must be 32 bytes or 64 hex characters",
  key: "the key is not one this address may name",
  keyPatterns: "the allowed key patterns must be real patterns, with no flag but u, and not empty",
  bucket: "the bucket is not one of the allowed ones",
  account: "the account id must be 32 lower-case hex characters",
  contentType: "the content type is not one of the allowed ones",
  accessKey: "the access key id is not a valid one",
  clock: "the clock must be a time in milliseconds before the year 10000",
  signing: "the address could not be signed",
} as const;
export type PresignReason = keyof typeof PRESIGN_REASONS;

/** A refused address. The message is fixed: `presign: ` and the reason's words. */
export class PresignError extends Error {
  readonly reason: PresignReason;
  constructor(reason: PresignReason) {
    super(`presign: ${PRESIGN_REASONS[reason]}`);
    this.name = "PresignError";
    this.reason = reason;
  }
}

/** The key pair. The secret is read only through reveal(), so src/node/r2-files.ts's R2Secret fits as it is. */
export type PresignCredentials = SigningCredentials;

export type PresignPutOptions = {
  credentials: PresignCredentials;
  /** The storage account: 32 lower-case hex characters. */
  accountId: string;
  bucket: string;
  /** The buckets the caller allows, compared exactly. */
  allowedBuckets: readonly string[];
  /** The object's key, unencoded (such as m/med_.../part-001.<claim>). */
  key: string;
  /**
   * The shapes the key must have: at least one, each with no flag but u. Each is matched whole,
   * as ^(?:pattern)$ built here from the pattern's own source; its test method is never called.
   */
  allowedKeys: readonly RegExp[];
  /** The declared byte count: the content-length the storage holds the write to. */
  bytes: number;
  /** The most bytes the caller allows for this object. */
  maxBytes: number;
  /** The declared SHA-256 of the content: 32 bytes, or 64 hex characters in either case. */
  sha256: string | Uint8Array;
  contentType: string;
  /** The content types the caller allows, compared exactly. */
  allowedContentTypes: readonly string[];
  /** How long the address lives, in seconds: 1 to 300. */
  expiresIn: number;
  /** The server's own trusted clock, in milliseconds since 1970; never a value from a request. The address is dated to the whole second. */
  now: number;
};

/** Exactly the headers the client must send with the PUT. */
export type PresignedPutHeaders = {
  "content-length": string;
  "content-type": string;
  "if-none-match": "*";
  "x-amz-checksum-sha256": string;
};

export type PresignedPut = {
  /** The address to PUT to, with the signature in its query. */
  url: string;
  /** Exactly the headers the client must send with the PUT, names in lower case; the host is not among them. */
  headers: PresignedPutHeaders;
  /** When the address stops working, in milliseconds since 1970. */
  expiresAt: number;
};

/** An address for exactly one write of one object, after every guard. Throws PresignError only. */
export async function presignPut(opts: PresignPutOptions): Promise<PresignedPut> {
  if (!Number.isInteger(opts.expiresIn) || opts.expiresIn < 1 || opts.expiresIn > MAX_EXPIRES_SECONDS) throw new PresignError("expiry");
  if (!Number.isSafeInteger(opts.maxBytes) || opts.maxBytes < 1) throw new PresignError("maxBytes");
  if (!Number.isSafeInteger(opts.bytes) || opts.bytes < 1 || opts.bytes > opts.maxBytes) throw new PresignError("bytes");
  const checksum = sha256Base64(opts.sha256);
  checkKey(opts.key, wholePatterns(opts.allowedKeys));
  if (!Array.isArray(opts.allowedBuckets) || !opts.allowedBuckets.includes(opts.bucket)) throw new PresignError("bucket");
  if (typeof opts.bucket !== "string" || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(opts.bucket)) throw new PresignError("bucket");
  if (typeof opts.accountId !== "string" || !/^[0-9a-f]{32}$/.test(opts.accountId)) throw new PresignError("account");
  checkContentType(opts.contentType, opts.allowedContentTypes);
  if (typeof opts.credentials?.accessKeyId !== "string" || !/^[A-Za-z0-9]{16,128}$/.test(opts.credentials.accessKeyId)) throw new PresignError("accessKey");
  if (typeof opts.now !== "number" || !Number.isFinite(opts.now) || opts.now < 0 || opts.now > MAX_CLOCK_MS) throw new PresignError("clock");

  const signedAtMs = Math.floor(opts.now / 1000) * 1000;
  const host = `${opts.accountId}.r2.cloudflarestorage.com`;
  const headers: PresignedPutHeaders = {
    "content-length": String(opts.bytes),
    "content-type": opts.contentType,
    "if-none-match": "*",
    "x-amz-checksum-sha256": checksum,
  };
  const given = opts.credentials;
  let url: string;
  try {
    const signed = await signQuery({
      method: "PUT",
      host,
      path: `/${opts.bucket}/${opts.key}`,
      headers,
      amzDate: amzDate(signedAtMs),
      expiresIn: opts.expiresIn,
      region: REGION,
      service: SERVICE,
      credentials: {
        accessKeyId: given.accessKeyId,
        secret: {
          reveal: () => {
            const secret = given.secret.reveal();
            if (typeof secret !== "string" || secret === "") throw new Error("no secret");
            return secret;
          },
        },
      },
    });
    url = signed.url;
  } catch {
    // Whatever failed, the caller learns only that signing did: never the error, which could carry a value.
    throw new PresignError("signing");
  }
  return { url, headers: { ...headers }, expiresAt: signedAtMs + opts.expiresIn * 1000 };
}

// ---------------------------------------------------------------------------------------------
// The guards.

/** The declared SHA-256 in base64, as x-amz-checksum-sha256 takes it. */
function sha256Base64(value: string | Uint8Array): string {
  let bytes: Uint8Array;
  if (typeof value === "string") {
    if (!/^[0-9a-fA-F]{64}$/.test(value)) throw new PresignError("sha256");
    bytes = new Uint8Array(32);
    for (let i = 0; i < 32; i++) bytes[i] = parseInt(value.slice(i * 2, i * 2 + 2), 16);
  } else if (value instanceof Uint8Array && value.length === 32) {
    bytes = value;
  } else {
    throw new PresignError("sha256");
  }
  return btoa(String.fromCharCode(...bytes));
}

/**
 * The caller's patterns rebuilt here as ^(?:source)$ with the u flag. The source and flags come
 * from a plain copy made from each pattern's internal slots, so a subclass's overridden source,
 * flags or test changes nothing, and alternation, an escaped $ or the m flag cannot widen what
 * a pattern takes.
 */
function wholePatterns(patterns: readonly RegExp[]): RegExp[] {
  if (!Array.isArray(patterns) || patterns.length === 0) throw new PresignError("keyPatterns");
  return patterns.map((p) => {
    try {
      if (p === RegExp.prototype) throw new Error("not a pattern");
      SOURCE_GETTER.call(p);
      const plain = new RegExp(p);
      if (plain.flags !== "" && plain.flags !== "u") throw new Error("flags");
      return new RegExp(`^(?:${plain.source})$`, "u");
    } catch {
      throw new PresignError("keyPatterns");
    }
  });
}

function checkKey(key: string, patterns: readonly RegExp[]): void {
  if (typeof key !== "string" || key === "" || key.startsWith("/") || key.length > MAX_KEY_BYTES) throw new PresignError("key");
  // Only these ASCII characters: no control character, space, %, +, =, ~, nor anything outside ASCII.
  if (!KEY_CHARS.test(key)) throw new PresignError("key");
  for (const segment of key.split("/")) if (segment === "" || segment === "." || segment === "..") throw new PresignError("key");
  if (!patterns.some((p) => p.test(key))) throw new PresignError("key");
}

function checkContentType(type: string, allowed: readonly string[]): void {
  if (!Array.isArray(allowed) || !allowed.includes(type)) throw new PresignError("contentType");
  // Printable ASCII with single inner spaces only, so the header sent is the header signed.
  if (typeof type !== "string" || !/^[\x21-\x7e]+(?: [\x21-\x7e]+)*$/.test(type)) throw new PresignError("contentType");
}
