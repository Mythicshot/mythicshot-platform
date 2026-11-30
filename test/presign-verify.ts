// A checker of presigned addresses for the tests only (U1), written apart from the signer in
// src/presign.ts and sharing none of its code, so a mistake in one is not repeated in the other.
// Given a request as it would reach the storage (method, URL, headers) and the secret, it works
// out the signature again from the request itself and checks the time limit, the way the real
// storage does. Web Crypto only, so it runs under both test configs. The stand-in storage
// (test/node-r2-standin.ts) can use it later to take or refuse a presigned write.
//
// It checks the signature and the time only: whether the body has the declared length and
// checksum, and whether the key is already there, are the stand-in's own checks.

export type VerifyResult =
  | { ok: true; accessKeyId: string }
  | { ok: false; reason: "malformed" | "algorithm" | "expired" | "not-yet-valid" | "missing-header" | "not-signed" | "unsigned-header" | "path-encoding" | "signature" };

const enc = { encode: (text: string): Uint8Array<ArrayBuffer> => new Uint8Array(new TextEncoder().encode(text)) };

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function digestHex(text: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", enc.encode(text)));
}

async function mac(key: ArrayBuffer | Uint8Array<ArrayBuffer>, text: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(text));
}

/** RFC 3986: every byte but A-Z a-z 0-9 - . _ ~ as %XX, upper-case hex. */
function rfc3986(text: string): string {
  return encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** The query exactly as the URL carries it, each pair split on its first "=" and decoded. */
function rawPairs(search: string): [string, string][] {
  if (search === "" || search === "?") return [];
  return search
    .replace(/^\?/, "")
    .split("&")
    .map((p) => {
      const i = p.indexOf("=");
      const name = i < 0 ? p : p.slice(0, i);
      const value = i < 0 ? "" : p.slice(i + 1);
      return [decodeURIComponent(name), decodeURIComponent(value)];
    });
}

/** Parses YYYYMMDDTHHMMSSZ into milliseconds, or NaN. */
function parseAmzDate(s: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(s);
  if (m === null) return NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}

/**
 * Checks one presigned request. `headers` are the headers the client sends (any case); the host
 * comes from the URL, as it would on the wire. `nowMs` is the storage's clock. `requiredSigned`
 * names the headers (lower case) the address must have signed, such as the four of an upload:
 * an address that signed fewer is refused even when its signature is right. Any x-amz-* header
 * that is sent but not signed is refused, and the payload is always UNSIGNED-PAYLOAD.
 */
export async function verifyPresigned(
  req: { method: string; url: string; headers: Readonly<Record<string, string>> },
  secret: string,
  nowMs: number,
  requiredSigned: readonly string[],
): Promise<VerifyResult> {
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  let pairs: [string, string][];
  try {
    pairs = rawPairs(url.search);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  const get = (name: string): string | null => {
    const found = pairs.filter(([k]) => k === name);
    return found.length === 1 ? found[0][1] : null;
  };
  const algorithm = get("X-Amz-Algorithm");
  const credential = get("X-Amz-Credential");
  const date = get("X-Amz-Date");
  const expires = get("X-Amz-Expires");
  const signedList = get("X-Amz-SignedHeaders");
  const signature = get("X-Amz-Signature");
  if (credential === null || date === null || expires === null || signedList === null || signature === null) return { ok: false, reason: "malformed" };
  if (algorithm !== "AWS4-HMAC-SHA256") return { ok: false, reason: "algorithm" };

  const cred = credential.split("/");
  if (cred.length !== 5 || cred[4] !== "aws4_request" || cred[1] !== date.slice(0, 8)) return { ok: false, reason: "malformed" };
  const [accessKeyId, day, region, service] = cred;

  const start = parseAmzDate(date);
  if (!/^\d{1,6}$/.test(expires) || Number.isNaN(start)) return { ok: false, reason: "malformed" };
  const lifetime = Number(expires);
  if (lifetime < 1 || lifetime > 604_800) return { ok: false, reason: "malformed" };
  if (nowMs > start + lifetime * 1000) return { ok: false, reason: "expired" };
  if (nowMs < start - 15 * 60 * 1000) return { ok: false, reason: "not-yet-valid" };

  // The headers as the storage reads them: the host from the URL, names in lower case.
  const sent = new Map<string, string>([["host", url.host]]);
  for (const [k, v] of Object.entries(req.headers)) if (k.toLowerCase() !== "host") sent.set(k.toLowerCase(), v);
  const names = signedList.split(";");
  if (!names.includes("host")) return { ok: false, reason: "malformed" };
  for (const name of requiredSigned) if (!names.includes(name.toLowerCase())) return { ok: false, reason: "not-signed" };
  for (const name of sent.keys()) if (name.startsWith("x-amz-") && !names.includes(name)) return { ok: false, reason: "unsigned-header" };
  const headerLines: string[] = [];
  for (const name of names) {
    const value = sent.get(name);
    if (value === undefined) return { ok: false, reason: "missing-header" };
    headerLines.push(`${name}:${value.trim().replace(/\s+/g, " ")}\n`);
  }

  const query = pairs
    .filter(([k]) => k !== "X-Amz-Signature")
    .map(([k, v]) => [rfc3986(k), rfc3986(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  // The path as it came over the wire must be the encoded form of what it decodes to, so a path
  // sent unencoded (or encoded some other way) cannot verify. S3 never normalises it.
  const path = req.url.slice(url.origin.length).split("?")[0];
  let reencoded: string;
  try {
    reencoded = path
      .split("/")
      .map((segment) => rfc3986(decodeURIComponent(segment)))
      .join("/");
  } catch {
    return { ok: false, reason: "path-encoding" };
  }
  if (reencoded !== path) return { ok: false, reason: "path-encoding" };
  // Always UNSIGNED-PAYLOAD: an x-amz-content-sha256 header is never taken as the payload's marker.
  const canonical = [req.method, path, query, headerLines.join(""), signedList, "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", date, `${day}/${region}/${service}/aws4_request`, await digestHex(canonical)].join("\n");

  let key: ArrayBuffer = await mac(enc.encode(`AWS4${secret}`), day);
  for (const part of [region, service, "aws4_request"]) key = await mac(key, part);
  const expected = toHex(await mac(key, toSign));
  return expected === signature ? { ok: true, accessKeyId } : { ok: false, reason: "signature" };
}
