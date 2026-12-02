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
