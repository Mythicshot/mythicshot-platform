// Save and Download waiting for the touch-ups' fills (Plan 21): one attempt, one wait, one state. While fills
// are still being made the dialog stays open with its buttons off but Cancel, and the status line says
// so; Cancel ends the attempt at any moment and nothing after it touches the dialog or saves; when the wait
// ends (the fills made, or SAVE_WAIT_MS gone) the states are checked once, without waiting again: all
// filled, the dialog closes and the save goes on; not, it is refused. The page gives the steps
// (src/image/main.ts); tested with a fake clock in test/image-save-wait.test.ts.
import { TOUCH_WORDS } from "./words.ts";

/** How long a save waits for the touch-ups' fills (one at the engine's cap takes seconds). */
export const SAVE_WAIT_MS = 60_000;

/** What an attempt needs from the page. `say("")` takes the waiting line off the status line. */
export type AttemptSteps = {
  pending(): boolean;
  ready(): boolean;
  idle(): Promise<void>;
  later(fn: () => void, ms: number): () => void;
  say(line: string): void;
  waiting(on: boolean): void;
  close(): void;
  go(): void;
  blocked(): void;
};

/** Starts a save or download attempt; `cancel` ends it (the dialog's Cancel or Esc, which close the dialog themselves). */
export function attemptSave(steps: AttemptSteps): { cancel(): void; done: Promise<"saved" | "blocked" | "cancelled"> } {
  let cancelled = false;
  let endWait: (() => void) | null = null;
  const run = async (): Promise<"saved" | "blocked" | "cancelled"> => {
    if (steps.pending()) {
      steps.waiting(true);
      steps.say(TOUCH_WORDS.finishing);
      await new Promise<void>((resolve) => {
        const stop = steps.later(() => resolve(), SAVE_WAIT_MS);
        endWait = () => {
          stop();
          resolve();
        };
        void steps.idle().then(() => {
          stop();
          resolve();
        });
      });
      endWait = null;
      if (cancelled) return "cancelled";
      steps.say("");
      steps.waiting(false);
    }
    if (cancelled) return "cancelled";
    const ready = steps.ready();
    steps.close();
    if (!ready) {
      steps.blocked();
      return "blocked";
    }
    steps.go();
    return "saved";
  };
  // Anything that throws on the way ends the attempt refused (the dialog closed, the line said), never hanging.
  const done = run().catch((): "blocked" | "cancelled" => {
    if (cancelled) return "cancelled";
    const quiet = (f: () => void) => {
      try {
        f();
      } catch {
        // Each step on its own: a later one still runs.
      }
    };
    quiet(() => steps.say(""));
    quiet(() => steps.waiting(false));
    quiet(() => steps.close());
    quiet(() => steps.blocked());
    return "blocked";
  });
  return {
    cancel() {
      cancelled = true;
      (endWait as (() => void) | null)?.();
    },
    done,
  };
}
