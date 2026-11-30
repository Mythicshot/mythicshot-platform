// How the real storage takes or refuses a write made with a signed upload address (Plan 7a), for
// the tests only: the stand-in storage (test/node-r2-standin.ts) and the Worker tests' thin shim in
// front of the local binding both decide through this one function. Web Crypto only, so it runs
// under both configs. It follows what the storage answered in the two trials of 2026-11-30
// (projects/Demo Platform/Plan 7a): the signature and the time through the independent checker
// (test/presign-verify.ts) with all five headers of an upload required, then the body against the
// signed length and checksum, then the bucket, then if-none-match against what is stored.
//
// Taken unsigned and stored as labels: cache-control, content-encoding and content-disposition
// (the second trial). Refused: any x-amz-* header not signed (a copy source, a customer key, a
// storage class, metadata), a further query parameter (it changes the signature), and a GET, HEAD
// or DELETE made with the address.
import { verifyPresigned } from "./presign-verify.ts";

/** The five headers an upload address must have signed. */
export const UPLOAD_SIGNED = ["host", "content-length", "content-type", "if-none-match", "x-amz-checksum-sha256"] as const;

/** What a write that is taken stores beside its bytes. */
export type TakenWrite = {
  bucket: string;
  key: string;
  contentType: string;
  /** The checksum the storage keeps for the object: base64, as x-amz-checksum-sha256 carries it. */
  checksumSha256: string;
  cacheControl: string | null;
  contentEncoding: string | null;
  contentDisposition: string | null;
  /** Kept as well when sent unsigned. The trials did not try these two; the storage is taken to keep them as S3 does, so a look finds them labelled. */
  contentLanguage: string | null;
  expires: string | null;
};

export type PutDecision = { ok: true; write: TakenWrite } | { ok: false; status: number; code: string };

export type PutContext = {
  accountId: string;
  accessKeyId: string;
  secret: string;
  /** The storage's clock. */
  now: number;
  hasBucket(bucket: string): boolean;
  hasObject(bucket: string, key: string): boolean | Promise<boolean>;
};

const refuse = (status: number, code: string): PutDecision => ({ ok: false, status, code });

async function sha256Base64(body: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(body)));
  return btoa(String.fromCharCode(...digest));
}

/** True when the URL is one made with a signed address (its query carries the signature). */
export function isPresignedUrl(url: string): boolean {
  return /[?&]X-Amz-Signature=/.test(url);
}

/**
 * The storage's answer to one request made with a signed address. `headers` are the headers as
 * sent (any case); the host comes from the URL, as on the wire.
 */
export async function decidePresigned(req: { method: string; url: string; headers: Readonly<Record<string, string>>; body: Uint8Array }, ctx: PutContext): Promise<PutDecision> {
  // An upload address allows a write only: a read, a look or a delete with it is refused.
  if (req.method !== "PUT") return refuse(403, "AccessDenied");
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return refuse(400, "InvalidRequest");
  }
  if (url.host !== `${ctx.accountId}.r2.cloudflarestorage.com`) return refuse(400, "InvalidRequest");
  const checked = await verifyPresigned(req, ctx.secret, ctx.now, UPLOAD_SIGNED);
  if (!checked.ok) {
    if (checked.reason === "expired") return refuse(403, "AccessDenied");
    if (checked.reason === "signature") return refuse(403, "SignatureDoesNotMatch");
    return refuse(403, "AccessDenied");
  }
  if (checked.accessKeyId !== ctx.accessKeyId) return refuse(403, "InvalidAccessKeyId");
  const lower = new Map(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v] as const));
  // The body must be the length that was signed, and its SHA-256 the checksum that was signed.
  if (String(req.body.byteLength) !== lower.get("content-length")) return refuse(403, "SignatureDoesNotMatch");
  const checksum = lower.get("x-amz-checksum-sha256") ?? "";
  if ((await sha256Base64(req.body)) !== checksum) return refuse(400, "BadDigest");
  const segments = url.pathname.split("/").slice(1).map(decodeURIComponent);
  const bucket = segments[0] ?? "";
  const key = segments.slice(1).join("/");
  if (bucket === "" || !ctx.hasBucket(bucket)) return refuse(404, "NoSuchBucket");
  if (key === "") return refuse(400, "InvalidRequest");
  if (lower.get("if-none-match") === "*" && (await ctx.hasObject(bucket, key))) return refuse(412, "PreconditionFailed");
  return {
    ok: true,
    write: {
      bucket,
      key,
      contentType: lower.get("content-type") ?? "application/octet-stream",
      checksumSha256: checksum,
      cacheControl: lower.get("cache-control") ?? null,
      contentEncoding: lower.get("content-encoding") ?? null,
      contentDisposition: lower.get("content-disposition") ?? null,
      contentLanguage: lower.get("content-language") ?? null,
      expires: lower.get("expires") ?? null,
    },
  };
}
