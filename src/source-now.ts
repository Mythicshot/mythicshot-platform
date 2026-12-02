// Before an editor saves a new item made from an item it opened ("Save as a new image", "Save as a new
// clip"), the item as it is on the site now against the version the editor drew on (Plan 18c, card I1;
// the clip editor, card W4a). Shared by both editors, pure, tested in test/image-editor-page.test.ts and
// through the clip editor's page in test/node-clip-dom.test.ts.
//
// A new item is made only while the file is the one the editor opened (its last_replace unchanged),
// else "changed" and nothing is sent; and it is made with who may view it as it is NOW, never wider
// (a public item makes a public one; one narrowed since makes one for its owner alone), and its title
// as it is now. A replace needs none of this: its commit carries if_last_replace, which the server checks.

/** The fields this reads of an item (GET /api/v1/media/{id}). */
export type SourceFields = { last_replace?: string | null; access: string; title: string | null };

export function sourceNow(opened: Pick<SourceFields, "last_replace">, now: SourceFields): { ok: true; access: string; title: string | null } | { ok: false } {
  if ((now.last_replace ?? null) !== (opened.last_replace ?? null)) return { ok: false };
  return { ok: true, access: now.access === "public" ? "public" : "me", title: now.title };
}

/** An answer of the dashboard's request helper. */
type Answer = { status: number; data: unknown };

/**
 * The item read again for a "Save as a new …" (once before the new file is sent, once right before its
 * commit): the item, or why there is none to use. Signed out and the terms waiting are their own
 * reasons; no item is "gone"; any other answer, or none at all (a rejection, a timeout), is "failed".
 * The caller sends nothing in every case but the first.
 */
export async function readSource(get: () => Promise<Answer>): Promise<{ ok: true; item: SourceFields } | { ok: false; reason: "signed_out" | "terms" | "gone" | "failed" }> {
  let a: Answer;
  try {
    a = await get();
  } catch {
    return { ok: false, reason: "failed" };
  }
  const code = a.data !== null && typeof a.data === "object" ? (a.data as { error?: unknown }).error : undefined;
  if (a.status === 401) return { ok: false, reason: "signed_out" };
  if (a.status === 403 && code === "terms_required") return { ok: false, reason: "terms" };
  if (a.status === 404) return { ok: false, reason: "gone" };
  if (a.status !== 200 || a.data === null || typeof a.data !== "object") return { ok: false, reason: "failed" };
  return { ok: true, item: a.data as SourceFields };
}

/** How wide each setting of who may view an item is: anyone with the link, then the listed people, then the owner alone. */
const WIDTH: Readonly<Record<string, number>> = { public: 3, people: 2, me: 1 };

/**
 * Right before a new item's commit: still the version opened, and the item's access now at least as
 * wide as the access chosen for the copy (a copy is never wider than its source: people to me passes,
 * me to people or public, people to public, does not).
 */
export function stillSource(opened: Pick<SourceFields, "last_replace">, chosenAccess: string, now: SourceFields): boolean {
  if ((now.last_replace ?? null) !== (opened.last_replace ?? null)) return false;
  return (WIDTH[now.access] ?? 0) >= (WIDTH[chosenAccess] ?? Infinity);
}
