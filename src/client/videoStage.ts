/**
 * Where the YouTube player sits on a phone.
 *
 * Two kinds of view, and they want different things from 852 pixels.
 *
 * **Listening** — your collection, a wantlist, search, Dig. The player is on
 * screen at 200x200, uncovered, which is what YouTube's embedded-player rules
 * ask for (Required Minimum Functionality: a viewport of at least 200px by
 * 200px, nothing in front of it).
 *
 * **Working on a set** — a playlist open in the list, and the Whole list. Here
 * the list takes the screen and the player stays loaded behind it. On a
 * 393x852 phone that is ten records instead of seven; on a 375x667 one, seven
 * instead of four.
 *
 * The second one is outside YouTube's rules, and that is said plainly here
 * rather than argued around: they ask for the player to stay visible and
 * uncovered while it plays, with no exception for a private or non-commercial
 * app. It is the owner's decision for an invite-only tool (2026-11-28), taken
 * knowing that, and it is one constant: set `SET_VIEW_TUCKS_VIDEO` to `false`
 * and every view shows the player again. The public share page has its own
 * player and never does this.
 *
 * Two things bring the player forward in a set without being asked twice: the
 * Video button in the set's top row, and the browser refusing to start the
 * player until it is pressed — a covered player cannot be pressed, so the app
 * uncovers it for exactly as long as that takes.
 */
export const SET_VIEW_TUCKS_VIDEO = true;

export type VideoPlacement = "shown" | "tucked";

export interface VideoStage {
  /** A playlist is the open view, rather than the collection, a wantlist or search. */
  setOpen: boolean;
  /** Dig is open over it: a listening view, wherever it was opened from. */
  digging: boolean;
  /** The person asked to see the video in this set. */
  asked: boolean;
  /** The browser will not start the player until it is pressed (useYouTubePlayer). */
  needsPress: boolean;
}

/**
 * The phone's answer. A desktop has a column for the player and never asks.
 *
 * `tucks` is a parameter so a test can prove the constant is the only switch:
 * with it off, no combination of the rest tucks anything.
 */
export function videoPlacement(stage: VideoStage, tucks: boolean = SET_VIEW_TUCKS_VIDEO): VideoPlacement {
  if (!tucks) return "shown";
  if (!stage.setOpen || stage.digging) return "shown";
  if (stage.asked || stage.needsPress) return "shown";
  return "tucked";
}

/**
 * What the Video button in a set's top row says and does next.
 *
 * Pressed means the video is on screen because you asked. When the app brought
 * it forward by itself for a press, the button is not lit — it will tuck away
 * again once the clip is playing — and pressing it keeps the video there.
 */
export function videoButton(stage: VideoStage): { pressed: boolean; label: string } {
  return stage.asked
    ? { pressed: true, label: "Hide the video" }
    : { pressed: false, label: "Show the video" };
}
