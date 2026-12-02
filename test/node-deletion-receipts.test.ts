// Deletion receipts on the Node target (src/node/file-stores.ts): the site's R2 stores and its direct
// store write a receipt before each delete; the disk store writes none (no copy program there).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { fileStoreFromEnv } from "../src/node/config.ts";
import { siteDirect, siteFileStores } from "../src/node/file-stores.ts";
import { NodeFileStore } from "../src/node/files.ts";
import { ALWAYS_PRESENT, RECEIPT_PREFIX, ReceiptedStore, SAFETY_MARKER_KEY, flushNodeReceipts, keyPrefix } from "../src/deletion-receipts.ts";
import type { DirectKey } from "../src/object-keys.ts";
import { startStandIn, type StandIn } from "./node-r2-standin.ts";

let st: StandIn | null = null;
afterAll(async () => {
  await st?.close();
});

async function r2(n: number) {
  st ??= await startStandIn();
  const priv = `receipts-private-${n}`;
  const pub = `receipts-public-${n}`;
  st.createBucket(priv);
  st.createBucket(pub);
  const settings = fileStoreFromEnv({ FILE_STORE: "r2", R2_ACCOUNT_ID: st.accountId, R2_ACCESS_KEY_ID: st.accessKeyId, R2_SECRET_ACCESS_KEY: st.secret, R2_PRIVATE_BUCKET: priv, R2_PUBLIC_BUCKET: pub });
  const receipts = () => [...(st!.buckets.get(priv)?.entries() ?? [])].filter(([k]) => k.startsWith(RECEIPT_PREFIX)).map(([, o]) => JSON.parse(o.body.toString("utf8")) as { private: string[]; public: string[] });
  return { st, settings, priv, pub, receipts };
}

describe("deletion receipts on the Node target", () => {
  it("the site's R2 stores write one after their deletes, in the private bucket, hash prefixes only", async () => {
    const x = await r2(1);
    const stores = siteFileStores(x.settings, "", { endpoint: x.st.url, presence: ALWAYS_PRESENT });
    await stores.pub.put("p/t/a.png", new Uint8Array([1]), { contentType: "image/png" });
    await stores.pub.delete(["p/t/a.png"]);
    await flushNodeReceipts();
    expect(x.receipts()).toEqual([expect.objectContaining({ private: [], public: [await keyPrefix("p/t/a.png")] })]);
    // Its prefixes went as S3 custom metadata (x-amz-meta-q), which R2 gives the copy program as customMetadata;
    // no empty field for the private side.
    const stored = [...x.st.buckets.get(x.priv)!.entries()].find(([k]) => k.startsWith(RECEIPT_PREFIX))![1];
    expect(stored.metadata).toEqual({ q: await keyPrefix("p/t/a.png") });
    expect(x.st.buckets.get(x.pub)?.has("p/t/a.png")).toBe(false);
    // The listing the admin tools use is kept.
    expect(await stores.drafts.keys()).toEqual(expect.arrayContaining([expect.stringMatching(/^r2-check\/deleted\//)]));
  });

  it("without the copy program's install marker they write none", async () => {
    const x = await r2(2);
    const stores = siteFileStores(x.settings, "", { endpoint: x.st.url });
    await stores.drafts.put("u/a/step-001.png", new Uint8Array([1]), { contentType: "image/png" });
    await stores.drafts.delete(["u/a/step-001.png"]);
    await flushNodeReceipts();
    expect(x.receipts()).toEqual([]);
  });

  it("with the marker they do, and the direct store's removals too", async () => {
    const x = await r2(3);
    const stores = siteFileStores(x.settings, "", { endpoint: x.st.url });
    await stores.drafts.put(SAFETY_MARKER_KEY, new TextEncoder().encode("demo-platform safety private 0123456789abcdef0123456789abcdef\n"), { contentType: "text/plain" });
    const direct = siteDirect(x.settings, { endpoint: x.st.url });
    const key = "m/med_0123456789abcdef01234567/part-001.0123456789abcdef01234567" as DirectKey;
    await direct!.remove(key);
    await flushNodeReceipts();
    expect(x.receipts()).toEqual([expect.objectContaining({ private: [await keyPrefix(key)] })]);
  });

  it("the disk store writes none: it is the plain folder store", async () => {
    const root = await mkdtemp(join(tmpdir(), "dp-receipts-"));
    const stores = siteFileStores(fileStoreFromEnv({}), root);
    expect(stores.drafts).toBeInstanceOf(NodeFileStore);
    expect(stores.drafts).not.toBeInstanceOf(ReceiptedStore);
    expect(siteDirect(fileStoreFromEnv({}))).toBeUndefined();
    await rm(root, { recursive: true, force: true });
  });
});
