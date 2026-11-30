// The signing steps behind src/presign.ts: Signature Version 4 in its query-string form, with
// Web Crypto (crypto.subtle) only, so it runs on Node and in a Worker. Nothing here guards
// anything. Only src/presign.ts may import this file, which test/node-presign-fence.test.ts
// checks; the tests import it to reproduce the published worked examples step by step.

/** The algorithm name, the value of X-Amz-Algorithm and the first line of the string to sign. */
export const ALGORITHM = "AWS4-HMAC-SHA256";
/** The payload is not hashed into the signature; a signed x-amz-checksum-sha256 holds the content instead. */
export const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";

/** The key pair. The secret is read only through reveal(). */
export type SigningCredentials = { accessKeyId: string; secret: { reveal(): string } };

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
  credentials: SigningCredentials;
};

export type SignQueryResult = { canonicalRequest: string; stringToSign: string; signature: string; url: string };

/** A presigned address of the query-string form, step by step. No guards. */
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

/** The signing key: HMAC of the date, region, service and "aws4_request", starting from "AWS4" and the secret. */
export async function signingKey(secret: string, date: string, region: string, service: string): Promise<ArrayBuffer> {
  let key = await hmac(utf8(`AWS4${secret}`), date);
  for (const part of [region, service, "aws4_request"]) key = await hmac(key, part);
  return key;
}

/** YYYYMMDDTHHMMSSZ in UTC. */
export function amzDate(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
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
