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
// Crypto (crypto.subtle) only and no node: import, so the same code runs on Node and in a
// Worker. The clock is passed in. Every guard runs before the secret is read, and a refusal is
// a PresignError with a fixed message that names no value. The secret only goes into the HMAC
// chain; it is never in what is returned or thrown.
//
// Nothing calls this yet: no route, no port.

/** The algorithm name, the value of X-Amz-Algorithm and the first line of the string to sign. */
const ALGORITHM = "AWS4-HMAC-SHA256";
/** The payload is not hashed into the signature; the signed x-amz-checksum-sha256 holds the content instead. */
const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";
/** The region and service of the storage's S3 API, as src/node/r2-files.ts signs them. */
const REGION = "auto";
const SERVICE = "s3";
/** The longest an address may live, in seconds. */
export const MAX_EXPIRES_SECONDS = 300;
/** The longest key, in bytes: the same limit as checkKey in src/ports.ts. */
const MAX_KEY_BYTES = 512;

/** Why an address was refused, in words a log may show: fixed, and never a value. */
export const PRESIGN_REASONS = {
  expiry: "the address must live from 1 to 300 whole seconds",
  bytes: "the byte count must be a whole number from 1 to the maximum",
  maxBytes: "the maximum byte count must be a positive whole number",
  sha256: "the SHA-256 must be 32 bytes or 64 hex characters",
  key: "the key is not one this address may name",
  keyPatterns: "the allowed key patterns must be anchored, stateless and not empty",
  bucket: "the bucket name is not a valid one",
  account: "the account id must be 32 lower-case hex characters",
  contentType: "the content type is not one of the allowed ones",
  accessKey: "the access key id is not a valid one",
  clock: "the clock must be a time in milliseconds",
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
export type PresignCredentials = { accessKeyId: string; secret: { reveal(): string } };

export type PresignPutOptions = {
  credentials: PresignCredentials;
  /** The storage account: 32 lower-case hex characters. */
  accountId: string;
  bucket: string;
  /** The object's key, unencoded (such as m/med_.../part-001.<claim>). */
  key: string;
  /** The shapes the key must have: at least one, each anchored with ^ and $, without the g or y flag. */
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
  /** The clock, in milliseconds since 1970. The address is dated to the whole second. */
  now: number;
};

export type PresignedPut = {
  /** The address to PUT to, with the signature in its query. */
  url: string;
  /** Exactly the headers the client must send with the PUT, names in lower case; the host is not among them. */
  headers: Record<string, string>;
  /** When the address stops working, in milliseconds since 1970. */
  expiresAt: number;
};

/** An address for exactly one write of one object, after every guard. Throws PresignError only. */
export async function presignPut(opts: PresignPutOptions): Promise<PresignedPut> {
  if (!Number.isInteger(opts.expiresIn) || opts.expiresIn < 1 || opts.expiresIn > MAX_EXPIRES_SECONDS) throw new PresignError("expiry");
  if (!Number.isSafeInteger(opts.maxBytes) || opts.maxBytes < 1) throw new PresignError("maxBytes");
  if (!Number.isSafeInteger(opts.bytes) || opts.bytes < 1 || opts.bytes > opts.maxBytes) throw new PresignError("bytes");
  const checksum = sha256Base64(opts.sha256);
  checkKeyPatterns(opts.allowedKeys);
  checkKey(opts.key, opts.allowedKeys);
  if (typeof opts.bucket !== "string" || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(opts.bucket)) throw new PresignError("bucket");
  if (typeof opts.accountId !== "string" || !/^[0-9a-f]{32}$/.test(opts.accountId)) throw new PresignError("account");
  checkContentType(opts.contentType, opts.allowedContentTypes);
  if (typeof opts.credentials?.accessKeyId !== "string" || !/^[A-Za-z0-9]{16,128}$/.test(opts.credentials.accessKeyId)) throw new PresignError("accessKey");
  if (!Number.isFinite(opts.now) || opts.now < 0) throw new PresignError("clock");

  const signedAtMs = Math.floor(opts.now / 1000) * 1000;
  const host = `${opts.accountId}.r2.cloudflarestorage.com`;
  const headers: Record<string, string> = {
    "content-length": String(opts.bytes),
    "content-type": opts.contentType,
    "if-none-match": "*",
    "x-amz-checksum-sha256": checksum,
  };
  const signed = await signQuery({
    method: "PUT",
    host,
    path: `/${opts.bucket}/${opts.key}`,
    headers,
    amzDate: amzDate(signedAtMs),
    expiresIn: opts.expiresIn,
    region: REGION,
    service: SERVICE,
    credentials: opts.credentials,
  });
  return { url: signed.url, headers: { ...headers }, expiresAt: signedAtMs + opts.expiresIn * 1000 };
}

// ---------------------------------------------------------------------------------------------
// The signing itself. Exported for the tests of the published worked examples only: signQuery
// has none of presignPut's guards and is never to be called by the app. presignPut is the one
// way the app makes an address.

export type SignQueryInput = {
  method: string;
  /** The host, signed as the host header. */
  host: string;
  /** The path, beginning with a slash, unencoded: each segment is encoded, the slashes kept. */
  path: string;
  /** The headers to sign besides the host, names in any case. */
  headers: Readonly<Record<string, string>>;
  /** YYYYMMDDTHHMMSSZ. */
  amzDate: string;
  expiresIn: number;
  region: string;
  service: string;
  credentials: PresignCredentials;
};

export type SignQueryResult = { canonicalRequest: string; stringToSign: string; signature: string; url: string };

/** @internal A presigned address of the query-string form, step by step. No guards: for presignPut and the tests only. */
export async function signQuery(input: SignQueryInput): Promise<SignQueryResult> {
  const scope = `${input.amzDate.slice(0, 8)}/${input.region}/${input.service}/aws4_request`;
  const all = new Map<string, string>();
  for (const [k, v] of Object.entries(input.headers)) all.set(k.toLowerCase(), v.trim().replace(/ +/g, " "));
  all.set("host", input.host);
  const names = [...all.keys()].sort();
  const signedHeaders = names.join(";");
  const query = canonicalQuery([
    ["X-Amz-Algorithm", ALGORITHM],
    ["X-Amz-Credential", `${input.credentials.accessKeyId}/${scope}`],
    ["X-Amz-Date", input.amzDate],
    ["X-Amz-Expires", String(input.expiresIn)],
    ["X-Amz-SignedHeaders", signedHeaders],
  ]);
  const path = input.path
    .split("/")
    .map((segment) => uriEncode(segment))
    .join("/");
  const canonicalRequest = [input.method.toUpperCase(), path, query, names.map((n) => `${n}:${all.get(n)}\n`).join(""), signedHeaders, UNSIGNED_PAYLOAD].join("\n");
  const stringToSign = [ALGORITHM, input.amzDate, scope, toHex(await crypto.subtle.digest("SHA-256", utf8(canonicalRequest)))].join("\n");
  const key = await signingKey(input.credentials.secret.reveal(), input.amzDate.slice(0, 8), input.region, input.service);
  const signature = toHex(await hmac(key, stringToSign));
  return { canonicalRequest, stringToSign, signature, url: `https://${input.host}${path}?${query}&X-Amz-Signature=${signature}` };
}

/** @internal The signing key: HMAC of the date, region, service and "aws4_request", starting from "AWS4" and the secret. */
export async function signingKey(secret: string, date: string, region: string, service: string): Promise<ArrayBuffer> {
  let key = await hmac(utf8(`AWS4${secret}`), date);
  for (const part of [region, service, "aws4_request"]) key = await hmac(key, part);
  return key;
}

async function hmac(key: ArrayBuffer | Uint8Array<ArrayBuffer>, data: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, utf8(data));
}

function utf8(text: string): Uint8Array<ArrayBuffer> {
  // Copied into a fresh ArrayBuffer: Node's types give TextEncoder an ArrayBufferLike, which Web Crypto does not take.
  return new Uint8Array(new TextEncoder().encode(text));
}

function toHex(buf: ArrayBuffer): string {
  let out = "";
  for (const b of new Uint8Array(buf)) out += b.toString(16).padStart(2, "0");
  return out;
}

/** RFC 3986 encoding of each UTF-8 byte outside A-Z a-z 0-9 - _ . ~, as %XX in upper case. */
function uriEncode(text: string): string {
  let out = "";
  for (const byte of utf8(text)) {
    const c = String.fromCharCode(byte);
    out += /[A-Za-z0-9\-_.~]/.test(c) ? c : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/** Each name and value encoded, sorted by name and then value, joined with &. */
function canonicalQuery(pairs: readonly (readonly [string, string])[]): string {
  const encoded = pairs.map(([k, v]) => [uriEncode(k), uriEncode(v)] as const);
  encoded.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return encoded.map(([k, v]) => `${k}=${v}`).join("&");
}

/** YYYYMMDDTHHMMSSZ in UTC. */
function amzDate(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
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

function checkKeyPatterns(patterns: readonly RegExp[]): void {
  if (!Array.isArray(patterns) || patterns.length === 0) throw new PresignError("keyPatterns");
  for (const p of patterns) {
    if (!(p instanceof RegExp) || p.global || p.sticky || !p.source.startsWith("^") || !p.source.endsWith("$")) throw new PresignError("keyPatterns");
  }
}

function checkKey(key: string, patterns: readonly RegExp[]): void {
  if (typeof key !== "string" || key === "" || key.startsWith("/") || utf8(key).length > MAX_KEY_BYTES) throw new PresignError("key");
  if (/[\u0000-\u001f\u007f]/.test(key)) throw new PresignError("key");
  for (const segment of key.split("/")) if (segment === "" || segment === "." || segment === "..") throw new PresignError("key");
  if (!patterns.some((p) => p.test(key))) throw new PresignError("key");
}

function checkContentType(type: string, allowed: readonly string[]): void {
  // Printable ASCII with single inner spaces only, so the header sent is the header signed.
  if (typeof type !== "string" || !/^[\x21-\x7e]+(?: [\x21-\x7e]+)*$/.test(type)) throw new PresignError("contentType");
  if (!Array.isArray(allowed) || !allowed.includes(type)) throw new PresignError("contentType");
}
