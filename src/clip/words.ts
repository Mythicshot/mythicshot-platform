// Every word the clip editor's script shows (src/clip/main.ts), each marked with where it comes
// from: the approved mockup (verbatim, with the numbers filled in), an existing page, or NEW for the
// owner's yes. The document's own words are in CLIP_WORDS (src/dash/clip.ts).
import type { EditProblem, SourceProblem, Support } from "./decide.ts";
import type { UploadFailure } from "./upload.ts";

export const TEXT = {
  // mockup: the top bar's state while the edit list changes something.
  unsaved: "Unsaved changes",
  // mockup, the "This clip" line: "1280 × 752 · 14.2 s · MP4 · 3.1 MB"; the frame line "Frame 88 / 213 · 5.8 s"; "After your edits": "9.9 s · about 2.2 MB".
  by: " × ",
  dot: " · ",
  seconds: " s",
  mp4: "MP4",
  frame: "Frame ",
  of: " / ",
  about: "about ",
  // mockup, "Clip: saving": "42% · about 20 seconds left. Then it uploads, and the clip is replaced only once the upload has finished."
  secondsLeft: " seconds left",
  thenReplace: "Then it uploads, and the clip is replaced only once the upload has finished.",
  // NEW: the same line for "Save as a new clip", where nothing is replaced.
  thenSave: "Then it uploads, and the new clip is saved only once the upload has finished.",
  // NEW: while the progress has not yet said how long it will take.
  starting: "Starting.",
  // NEW: while the new clip is being sent, and while it is being finished on the site.
  uploading: "Uploading: ",
  uploadReplace: "%. The clip is replaced only once the upload has finished.",
  uploadSave: "%. The new clip is saved only once the upload has finished.",
  finishing: "Finishing. This takes a moment.",
  // NEW: the Play button while the preview plays.
  pause: "Pause",
  // NEW: while the clip's file is read for the editor.
  loading: "Loading the clip…",
  // NEW: the outcomes.
  replaced: "The clip is replaced.",
  // NEW: the replace was saved, but reading the clip back for the editor failed.
  replacedNotLoaded: "The clip is replaced, but it could not be loaded again. Reload the page to see it.",
  saved: "Saved as a new clip.",
  cancelled: "Cancelled. Nothing was changed.",
  // NEW: the clip has sound; the new one will not.
  sound: "The new clip has no sound.",
  // NEW: a GIF item, which this slice does not edit.
  gif: "GIFs cannot be edited here yet.",
  // NEW: an id that is no clip of the workspace.
  notFound: "This clip does not exist any more.",
  // The GIFs page's own word for a clip without a title (src/dash/media.ts).
  untitled: "Untitled GIF",
  // NEW: the size limit passed while making; the worker makes it once more at a lower bitrate.
  retrying: "The new clip came out larger than this site takes, so your browser is making it again at a lower quality.",
  // NEW: the clip's file changed on the site between two reads of it (another replace); it is read again from the start.
  reloaded: "The clip changed on the site while it was being loaded, so it was loaded again.",
  // NEW: the button after the browser stopped making the clip.
  again: "Start again",
} as const;

/** NEW: why this browser cannot make a clip (the support check). Replace and Save stay off. */
export const UNSUPPORTED: Record<Exclude<Support, { ok: true }>["reason"], string> = {
  no_worker: "This browser cannot make a new clip. Try a current version of Chrome, Edge or Firefox.",
  no_webcodecs: "This browser cannot make a new clip. Try a current version of Chrome, Edge or Firefox.",
  no_h264: "This browser cannot make H.264 video, which a clip needs. Try a current version of Chrome, Edge or Firefox.",
  trial_failed: "This browser's video encoder did not work in a short test, so it cannot make a new clip here. Try a current version of Chrome, Edge or Firefox.",
};

/** NEW: why this clip cannot be made again. Refused, never changed quietly. */
export const PROBLEM: Record<SourceProblem, string> = {
  unreadable: "This clip's file cannot be read here.",
  not_h264: "This clip is not H.264 video, which the editor cannot make again yet.",
  rotated: "This clip is stored turned or mirrored, which the editor cannot keep yet.",
  odd_pixels: "This clip's pixels are not square, which the editor cannot keep yet.",
  too_large: "This clip's picture is too large to make again in the browser.",
  too_long: "This clip is longer than 10 minutes.",
  frames: "This clip's frames have no times the editor can use.",
  cannot_decode: "This browser cannot play this clip's video.",
};

/** NEW: why this edit list cannot be made, said before anything is made. Replace and Save stay off. */
export const EDIT_PROBLEM: Record<EditProblem, string> = {
  too_long: "The new clip would be longer than 10 minutes. Choose a faster speed or trim it.",
  frame_size: "The new clip's picture is too wide or too tall for H.264 video at this scale. Choose a smaller scale.",
};

/** NEW: why the new clip was not made (the worker's reasons). */
export const MAKE_FAILED: Record<"codec" | "too_large" | "unreadable" | "nothing_kept" | "no_encoder" | "short" | "failed", string> = {
  short: "The browser decoded fewer frames than the clip has, so the new clip was not saved. Nothing was changed.",
  codec: "The browser stopped making the clip, as it can when the tab is hidden or the computer sleeps. Nothing was changed.",
  too_large: "The new clip would be larger than this site takes. Try a smaller scale or a shorter clip. Nothing was changed.",
  unreadable: "This clip's file cannot be read here. Nothing was changed.",
  nothing_kept: "Keep at least a moment of the clip.",
  no_encoder: "This browser cannot make a clip of this size. Try a smaller scale. Nothing was changed.",
  failed: "The browser could not make the new clip. Nothing was changed.",
};

/** NEW: the restricted limit for "Save as a new clip" from a clip that is not public, whose copy only its owner may view. `{mb}` is the limit. */
export const NEW_RESTRICTED_TOO_LARGE = "A new clip that only you may view can be at most {mb} MB. Try a smaller scale or a shorter clip. Nothing was changed.";

/** NEW: why the new clip was not saved (src/clip/upload.ts). `{mb}` is the restricted limit. */
export const SEND_FAILED: Record<Exclude<UploadFailure, "cancelled">, string> = {
  storage_full: "There is not enough storage left for the new clip. Delete something you no longer need, then try again. Nothing was changed.",
  too_large: "The new clip is larger than this site takes. Try a smaller scale or a shorter clip. Nothing was changed.",
  too_large_to_restrict: "A clip that only some people may view can be replaced only by one of {mb} MB or less. Try a smaller scale or a shorter clip. Nothing was changed.",
  too_many_replaces: "This clip has other replacements still being sent. Try again later. Nothing was changed.",
  // NEW: the clip's file was replaced on the site after this page read it (another tab, the app), so this one was not saved over it.
  changed: "This clip was changed on the site since you opened it, so nothing was saved. Reload the page to see it.",
  rate_limited: "Too many clips were sent in the last hour. Try again later. Nothing was changed.",
  read_only: "This workspace is read-only for now, so nothing can be saved. Nothing was changed.",
  gone: "This clip was deleted meanwhile. Nothing was saved.",
  signed_out: "You were signed out, so the new clip was not saved. Sign in and try again.",
  terms: "The site's terms have changed and wait for your agreement, so the new clip was not saved. Reload the page to read them.",
  unconfirmed: "The connection was lost while finishing, so it is not known whether the clip was saved. Reload the page to see.",
  failed: "The new clip could not be sent. Nothing was changed.",
};
