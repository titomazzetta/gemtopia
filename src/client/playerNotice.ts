/**
 * What the player says when a clip can't be heard.
 *
 * A clip YouTube will not play is skipped after about a second, and the
 * message that explained it went with it: on a desktop it flashed under the
 * title, and on a phone it was never shown at all — the only sign was the
 * card YouTube draws inside its own player, which is no help when the list is
 * what you are looking at. So the reason is held for a few seconds, and it
 * names the track, because by the time you read it the next one is playing.
 */

/** Long enough to read two lines on a phone held in one hand; short enough to be gone by the next skip. */
export const SKIP_NOTICE_MS = 6_000;

/**
 * "No preview for “Antimatter”. That video has been removed or made private
 * (error 100) — skipping."
 *
 * The reason is the player's own sentence, unchanged, so the error code a bug
 * report needs is still in it. A reason that already names the track (the
 * stall message does) is not given the name twice.
 */
export function noPreviewNotice(title: string, reason: string): string {
  const name = title.trim();
  const why = reason.trim();
  if (name === "" || why.includes(name)) return why === "" ? "No preview." : `No preview. ${why}`;
  return why === "" ? `No preview for “${name}”.` : `No preview for “${name}”. ${why}`;
}

/**
 * Which message the player shows: the one being held about a skipped track,
 * or whatever the player is saying now.
 *
 * A held notice gives way to a *different* live message — the next clip being
 * refused matters more than why the last one was skipped — but not to the
 * sentence it was made from, which is the same news without the track's name.
 */
export function currentNotice(live: string | null, held: { text: string; from: string } | null): string | null {
  if (held === null) return live;
  if (live !== null && live !== held.from) return live;
  return held.text;
}
