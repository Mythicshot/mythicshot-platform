// The workspace's brand columns (migration 0032, src/workspace-brand.ts) and the fallback for a
// database that migration has not reached yet (the code started before its migrations ran). Kept
// apart from the brand's routes so that src/usage.ts, which imports no route module, can use it.

/** The columns migration 0032 adds to the workspace's row. */
export const BRAND_COLUMNS = ["brand_logo_key", "brand_logo_type", "brand_logo_bytes", "brand_logo_width", "brand_logo_height", "brand_logo_hash", "brand_link", "brand_color_mode", "brand_color"] as const;

const BEFORE_BRAND = new RegExp(`(?:^|: )no such column: (?:[a-z]{1,9}\\.)?(?:${BRAND_COLUMNS.join("|")})(?:$|:| at offset )`);

/**
 * True for the failure of a statement on a database migration 0032 has not reached: one of the
 * brand's columns by its name, as the two runtimes write it (`no such column:
 * workspace.brand_logo_hash` on Node, the same after `D1_ERROR: ` and before ` at offset ` on
 * Workers). Any other failure, another missing name included, is a real failure.
 */
export function isBeforeBrand(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) {
    if (BEFORE_BRAND.test(e.message)) return true;
  }
  return false;
}

/**
 * A statement with the brand folded in, and on a database migration 0032 has not reached the
 * same statement without it. One call, or two only on such a database. Any other failure is a
 * failure.
 */
export async function beforeBrandToo<T>(withColumn: () => Promise<T>, without: () => Promise<T>): Promise<T> {
  try {
    return await withColumn();
  } catch (err) {
    if (!isBeforeBrand(err)) throw err;
    return without();
  }
}
