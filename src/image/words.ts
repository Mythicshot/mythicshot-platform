// Every word the image editor's script shows (src/image/main.ts), each marked with where it comes
// from: the approved mockup (verbatim, which takes most of them from the desktop editor), an existing
// page, or NEW for the owner's yes. The document's own words are in IMAGE_WORDS (src/dash/image-editor.ts).
import type { ToolId } from "../draw/tools.ts";
import type { UploadFailure } from "../clip/upload.ts";

/** mockup (the desktop's labels): each tool's name in the rail and its tooltip. */
export const TOOL_LABEL: Record<ToolId, string> = {
  select: "Select tool",
  freehand: "Pen (freehand) tool",
  arrow: "Arrow tool",
  line: "Line tool",
  circle: "Circle tool",
  group: "Group tool (dashed area)",
  cone: "Cone tool",
  rect: "Rectangle tool",
  ellipse: "Ellipse tool",
  text: "Text tool",
  slice: "Pizza slice tool",
  bubble: "Speech bubble tool",
  step: "Step label tool",
  picture: "Picture tool",
  highlight: "Highlight tool",
  obfuscate: "Obfuscate tool",
  crop: "Crop tool",
  // Approved wording (Alex, mockup of 3 Dec 2026)
  erase: "Erase tool",
  // Approved wording (Alex, mockup of 3 Dec 2026)
  retext: "Replace text tool",
};

/** The line under a working tool's name in its tooltip (the desktop's tool_hint); a tool not listed draws by a drag (TEXT.dragHint). */
export const TOOL_HINT: Partial<Record<ToolId, string>> = {
  // mockup
  select: "Click an item to select it. Drag to move, drag a handle to resize, double-click text to edit.",
  text: "Click where the text goes, type, then Enter.",
  step: "Click to drop the next numbered step.",
  obfuscate: "Drag over anything private to pixelate or blur it.",
  // The desktop's own hints for the tools of slice 2, new to the web.
  freehand: "Draw with the mouse held down.",
  circle: "Drag out a circle. It stays round.",
  group: "Drag around an area to mark it as a group.",
  cone: "Drag from the point of the cone to its wide end.",
  slice: "Drag from the point of the slice to the middle of its curved edge.",
  bubble: "Drag out the bubble, then type. Drag the tail handle to point it.",
  highlight: "Drag over text to highlight it.",
  crop: "Drag the area to keep, then Enter.",
  // Approved wording (Alex, mockup of 3 Dec 2026): the hover's second line, and the status line when chosen.
  erase: "Drag over something to remove it. The gap is filled from what is around it.",
  // Approved wording (Alex, mockup of 3 Dec 2026)
  retext: "Drag over a word or number, then type the new text.",
};

export const TEXT = {
  // mockup
  dragHint: "Drag on the image to draw.",
  groupDraw: "Draw",
  groupShapes: "Shapes",
  groupMore: "More",
  // Approved wording (Alex, mockup of 3 Dec 2026): the touch-up tools' group heading.
  groupTouch: "Touch up",
  later: "Later",
  // Changed after review (the mockup had " comes in a later slice."): the status line for a dimmed tool or button.
  notYet: " is not available yet.",
  saved: "Saved",
  unsaved: "Unsaved changes",
  fitTo: "Fit to window",
  fit: "Fit ",
  percent: "%",
  dash: " – ",
  by: " × ",
  dragValue: "; drag sideways, use the arrow keys, or press Enter to type",
  px: " px",
  pt: " pt",
  resizes: ["25%", "50%", "75%", "125%", "150%", "200%"],
  effects: ["Drop shadow", "Torn edge", "Border (current colour and width)", "Greyscale", "Invert", "Rotate right", "Rotate left"],
  // The Images page's own word for an image without a title (src/dash/media.ts).
  untitled: "Untitled image",
  // NEW: while the image's file is read for the editor.
  loading: "Loading the image…",
  // NEW: an id that is no image of the workspace (another workspace's, deleted, or no image at all).
  notFound: "This image does not exist any more.",
  // NEW: the image's file changed on the site between two reads of it (another replace); it is read again.
  reloaded: "The image changed on the site while it was being loaded, so it was loaded again.",
  // NEW: the image's file is not a picture this browser can open.
  unreadable: "This browser cannot open this image.",
  // NEW: the status line while Save runs, and its outcomes.
  saving: "Saving…",
  replaced: "The image is replaced.",
  savedNew: "Saved as a new image.",
  // Approved on 3 December (card I3): the result of the save dialog's Download image.
  downloaded: "Downloaded a copy. The image on the site stays as it is.",
  // NEW: a picture larger than this browser can hold in its canvases while editing (or no canvas at all).
  tooLarge: "This image is too large to edit in this browser.",
  // NEW: the replace was saved, but reading the image back for the editor failed.
  reloadFailed: "The image is replaced, but it could not be loaded again. Reload the page to see it.",
  // NEW: the colour picker's parts (labels for a screen reader and tooltips).
  hue: "Hue",
  shade: "Saturation and brightness",
  opacity: "Opacity",
  code: "Colour code",
  // NEW (proposed): a pen stroke at its most points ends there; said once per stroke.
  penFull: "This stroke is as long as one can be, so it ended here. Draw on with a new stroke.",
  // NEW (proposed): Save opened while a crop frame waited for Apply crop: the frame is removed, never saved as if applied.
  cropDropped: "The crop frame was not applied, so it was removed.",
  // The save dialog's caution as before (mockup), and its two touch-up variants.
  cautionHid: "What you hid cannot be brought back once saved.",
  // Approved wording (Alex, mockup of 3 Dec 2026): caution, erase or replace only.
  cautionTouched: "What you erased or replaced cannot be brought back once saved.",
  // Approved wording (Alex, mockup of 3 Dec 2026): caution, with Obfuscate too.
  cautionBoth: "What you hid, erased or replaced cannot be brought back once saved.",
  // Approved wording (Alex, mockup of 3 Dec 2026): Replace text's text box, its placeholder and the hint under it.
  retextPlaceholder: "Type the new text",
  // Approved wording (Alex, mockup of 3 Dec 2026)
  retextKeys: "Enter places it · Esc cancels",
} as const;

/** The touch-up tools' status lines (Plan 21). */
export const TOUCH_WORDS = {
  // Approved wording (Alex, mockup of 3 Dec 2026): after an erase.
  erased: "Erased. The gap is filled from what is around it. Press Delete to bring it back.",
  // Approved wording (Alex, mockup of 3 Dec 2026): after an erase in a busy area.
  erasedBusy: "Erased. The area around it is busy, so the gap is a smooth blend. Check it closely.",
  // Approved wording (Alex, mockup of 3 Dec 2026): a box too small.
  bigger: "Drag a bigger box.",
  // Approved wording (Alex, mockup of 3 Dec 2026): Replace text, box read.
  read: "Type the new text. Size, colour and weight are guessed from the old text: change them in the toolbar if they look wrong.",
  // Approved wording (Alex, mockup of 3 Dec 2026): Replace text, placed.
  placed: "Text replaced. Double-click it to change the words; drag it to move it.",
  // Approved wording (Alex, mockup of 3 Dec 2026): Replace text, re-edited.
  changed: "Text changed.",
  // Approved wording (Alex, mockup of 3 Dec 2026): Replace text, Enter with nothing typed.
  nothingTyped: "Nothing typed, so nothing changed.",
  // Approved wording (Alex, mockup of 3 Dec 2026): Replace text, Esc.
  cancelled: "Cancelled. Nothing changed.",
  // Approved wording (Alex, mockup of 3 Dec 2026): Replace text, no text in the box (and every other refusal of the reading).
  noText: "No text found in that box. Drag closer around the words.",
  // Approved wording (Alex, 11 Dec 2026): the engine refuses a box over its size limit, so nothing was erased.
  tooLarge: "That area is too large to erase at once. Drag a smaller box.",
  // Approved wording (Alex, 11 Dec 2026): an erase box that does not touch the picture (dragged in the margin beside it).
  outside: "Nothing was erased: the box is outside the picture.",
  // Approved wording (Alex, 11 Dec 2026): the browser's worker failed to make a fill (or could not start), so nothing was erased.
  fillFailed: "Nothing was erased: the browser could not fill the gap. Delete it or move it to try again.",
  // Approved wording (Alex, 11 Dec 2026): Save or Download with a fill that failed, or did not finish.
  saveBlocked: "A touch-up could not be filled, so nothing was saved. Delete it or move it, then save again.",
  // Approved wording (Alex, 11 Dec 2026): a box refused only because it would be filled together with a touch-up next to it.
  joint: "That area and the touch-up next to it are too large to fill together. Use a smaller box, or one further away.",
  // Approved wording (Alex, 11 Dec 2026): a Replace text box over the size limit.
  retextLarge: "That box is too large. Drag closer around the words.",
  // Approved wording (Alex, 11 Dec 2026): the worker could not read the old text (nothing was made).
  readFailed: "The text could not be read. Drag the box again.",
  // Approved wording (Alex, 11 Dec 2026): Save or Download waiting for the touch-ups' fills (Cancel stops it).
  finishing: "Finishing the touch-ups before saving…",
  // Approved wording (Alex, 11 Dec 2026): Save or Ctrl+S while something is being dragged.
  finishFirst: "Finish what you are doing, then save.",
  // Approved wording (Alex, 11 Dec 2026): a Replace text box over an earlier touch-up.
  covered: "That box is over a touch-up. Drag beside it, or double-click a replaced text to change it.",
} as const;

/** NEW: why the new picture was not made in the browser. */
export const MAKE_FAILED = {
  failed: "Your browser could not make the new picture. Nothing was changed.",
  too_large: "The new picture is larger than this site takes. Nothing was changed.",
} as const;

/** NEW: the restricted limit for "Save as a new image" from an image that is not public, whose copy only its owner may view. `{mb}` is the limit. */
export const NEW_RESTRICTED_TOO_LARGE = "A new image that only you may view can be at most {mb} MB. Nothing was changed.";

/** NEW: why the new picture was not saved (src/clip/upload.ts), the clip editor's lines said of an image. `{mb}` is the restricted limit. */
export const SEND_FAILED: Record<UploadFailure, string> = {
  cancelled: "Cancelled. Nothing was changed.",
  storage_full: "There is not enough storage left for the new picture. Delete something you no longer need, then try again. Nothing was changed.",
  too_large: "The new picture is larger than this site takes. Nothing was changed.",
  too_large_to_restrict: "An image that only some people may view can be replaced only by one of {mb} MB or less. Nothing was changed.",
  too_many_replaces: "This image has other replacements still being sent. Try again later. Nothing was changed.",
  changed: "This image was changed on the site since you opened it, so nothing was saved. Reload the page to see it.",
  rate_limited: "Too many images were sent in the last hour. Try again later. Nothing was changed.",
  read_only: "This workspace is read-only for now, so nothing can be saved. Nothing was changed.",
  gone: "This image was deleted meanwhile. Nothing was saved.",
  signed_out: "You were signed out, so the new picture was not saved. Sign in and try again.",
  terms: "The site's terms have changed and wait for your agreement, so the new picture was not saved. Reload the page to read them.",
  unconfirmed: "The connection was lost while finishing, so it is not known whether the image was saved. Reload the page to see.",
  failed: "The new picture could not be sent. Nothing was changed.",
};

/** The status line for a dimmed tool or button: its name without its key hint ("Copy …  (Ctrl+C)" is "Copy …"), then TEXT.notYet. */
export function notYet(label: string): string {
  const at = label.indexOf("  (");
  return (at >= 0 ? label.slice(0, at) : label).trim() + TEXT.notYet;
}

/**
 * The status line for a Replace text reading that made nothing: the worker failed (null), the box too small
 * or too large, or any other reason, known or not, as no text found.
 */
export function readingLine(reason: string | null): string {
  if (reason === null) return TOUCH_WORDS.readFailed;
  if (reason === "small") return TOUCH_WORDS.bigger;
  if (reason === "large") return TOUCH_WORDS.retextLarge;
  if (reason === "covered") return TOUCH_WORDS.covered;
  return TOUCH_WORDS.noText;
}

/** The status line for a touch-up the engine would refuse (nothing is erased): an Erase's, or a Replace text's (`retext`). */
export function refusalLine(reason: "invalid" | "outside" | "large" | "joint", retext: boolean): string {
  if (reason === "joint") return TOUCH_WORDS.joint;
  if (reason === "large") return retext ? TOUCH_WORDS.retextLarge : TOUCH_WORDS.tooLarge;
  if (reason === "outside") return TOUCH_WORDS.outside;
  return TOUCH_WORDS.bigger;
}
