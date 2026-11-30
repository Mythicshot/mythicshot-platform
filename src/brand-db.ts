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

// ---- The own stamp's columns (migration 0033) ----

/** The columns migration 0033 adds to the workspace's row: the own stamp's choice and its corner. */
export const STAMP_COLUMNS = ["brand_stamp", "brand_stamp_corner"] as const;

const BEFORE_STAMP = new RegExp(`(?:^|: )no such column: (?:[a-z]{1,9}\.)?(?:${STAMP_COLUMNS.join("|")})(?:$|:| at offset )`);

/**
 * True for the failure of a statement on a database migration 0033 has not reached: one of the
 * own stamp's columns by its name, as the two runtimes write it. Any other failure, a brand
 * column of 0032 included, is not this one.
 */
export function isBeforeStamp(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) {
    if (BEFORE_STAMP.test(e.message)) return true;
  }
  return false;
}

/** As beforeBrandToo, for the own stamp's columns: the same statement without them on a database migration 0033 has not reached. */
export async function beforeStampToo<T>(withColumn: () => Promise<T>, without: () => Promise<T>): Promise<T> {
  try {
    return await withColumn();
  } catch (err) {
    if (!isBeforeStamp(err)) throw err;
    return without();
  }
}

// ---- The own stamp's shape (migration 0035) ----

/** The column migration 0035 adds to the workspace's row: the own stamp's shape, 'pill' (the default) or 'rectangle'. */
export const SHAPE_COLUMNS = ["brand_stamp_shape"] as const;

const BEFORE_SHAPE = new RegExp(`(?:^|: )no such column: (?:[a-z]{1,9}\\.)?(?:${SHAPE_COLUMNS.join("|")})(?:$|:| at offset )`);

/**
 * True for the failure of a statement on a database migration 0035 has not reached: the own
 * stamp's shape column by its name, as the two runtimes write it. Any other failure, a column of
 * 0032 or 0033 included, is not this one.
 */
export function isBeforeShape(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) {
    if (BEFORE_SHAPE.test(e.message)) return true;
  }
  return false;
}

/** As beforeStampToo, for the own stamp's shape: the same statement without it on a database migration 0035 has not reached. */
export async function beforeShapeToo<T>(withColumn: () => Promise<T>, without: () => Promise<T>): Promise<T> {
  try {
    return await withColumn();
  } catch (err) {
    if (!isBeforeShape(err)) throw err;
    return without();
  }
}

/**
 * How much of the brand a statement may read: "shape" (migrations 0032, 0033 and 0035: the brand,
 * the own stamp and its shape), "stamp" (0032 and 0033: the brand and the own stamp, always a
 * pill), "brand" (0032 alone: the brand, no stamp) or "none" (neither).
 */
export type BrandLevel = "shape" | "stamp" | "brand" | "none";

/**
 * A statement at the highest level the database allows: one call on a database with every
 * migration, two on one without 0035, without 0033 or without 0032 (whose missing column a
 * statement names before the later ones'), more only if a runtime ever named a later column first.
 */
export function brandLevels<T>(run: (level: BrandLevel) => Promise<T>): Promise<T> {
  return beforeBrandToo(() => beforeStampToo(() => beforeShapeToo(() => run("shape"), () => run("stamp")), () => run("brand")), () => run("none"));
}
