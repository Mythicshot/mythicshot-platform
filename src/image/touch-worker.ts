// The image editor's worker for the touch-up engine (Plan 21): the editor's own script, started a second
// time as a Web Worker from its own address (so the page's policy, which already allows that script, is
// all it needs: no other file, no worker-src, no blob: or data: address). Here it only answers the
// page's requests with the engine (src/image/touch.ts, `answer`), handing the patch's bytes back; it
// keeps nothing, reads nothing else and sends nothing anywhere but to the page.
import { answer, transferOf, type FillAnswer, type FillRequest } from "./touch.ts";

/** The part of a worker's global scope this uses. */
export type WorkerScope = { onmessage: ((e: { data: unknown }) => void) | null; postMessage(message: unknown, transfer: unknown): void };

/** Answers every request; one it cannot do (a bad message, an engine failure) is answered as failed, so the page says nothing was erased. */
export function serveTouch(scope: WorkerScope): void {
  scope.onmessage = (e) => {
    const req = e.data as FillRequest | null;
    const id = req !== null && typeof req === "object" && typeof req.id === "number" ? req.id : -1;
    let out: FillAnswer;
    try {
      out = answer(req as FillRequest);
    } catch {
      out = { id, ok: false };
    }
    scope.postMessage(out, transferOf(out));
  };
}
