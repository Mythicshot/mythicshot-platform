// Undo and redo for the picture editor (Plan 18c), as the desktop's: whole snapshots of the item list
// (the picture itself never changes in an edit, so a snapshot is small), at most UNDO_LIMIT of them, the
// redo list emptied by any new change. One drag is one step; a burst of style changes to one item
// within STYLE_BURST_MS is one step (the caller asks `burst` before it records one).

export const UNDO_LIMIT = 100;
export const STYLE_BURST_MS = 700;

export class History<T> {
  private past: T[] = [];
  private future: T[] = [];
  private last: { key: string; at: number } | null = null;
  /** The redo list the last record emptied, given back if that record is taken back (drop). */
  private cleared: T[] = [];

  constructor(private readonly limit = UNDO_LIMIT) {}

  /** Records `before`, the state a change is about to leave: one undo step. */
  record(before: T): void {
    this.past.push(before);
    if (this.past.length > this.limit) this.past.splice(0, this.past.length - this.limit);
    this.cleared = this.future;
    this.future = [];
    this.last = null;
  }

  /**
   * For a style change to the thing named `key` at `now`: true when it continues a burst already
   * recorded (nothing to record), false when it starts one (record the state first).
   */
  burst(key: string, now: number): boolean {
    const goesOn = this.last !== null && this.last.key === key && now - this.last.at < STYLE_BURST_MS;
    return goesOn;
  }

  /** Marks a style change to `key` at `now`, after it was recorded (or found to continue a burst). */
  touched(key: string, now: number): void {
    this.last = { key, at: now };
  }

  /** The state before the last step, given the state now (which redo then gives back); null when there is none. */
  undo(now: T): T | null {
    this.cleared = [];
    const prev = this.past.pop();
    if (prev === undefined) return null;
    this.future.push(now);
    this.last = null;
    return prev;
  }

  redo(now: T): T | null {
    this.cleared = [];
    const next = this.future.pop();
    if (next === undefined) return null;
    this.past.push(now);
    this.last = null;
    return next;
  }

  /** Takes back the last record without a redo (a drag cancelled with Escape after it recorded): the redo list it emptied comes back. */
  drop(): T | null {
    this.last = null;
    this.future = this.cleared;
    this.cleared = [];
    return this.past.pop() ?? null;
  }

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  get size(): number {
    return this.past.length;
  }

  clear(): void {
    this.past = [];
    this.future = [];
    this.cleared = [];
    this.last = null;
  }
}
