/**
 * Handing YouTube's player the queue, and following it when it moves.
 *
 * The app used to give the player one clip at a time. With one clip loaded,
 * YouTube's player tells the phone it can play, pause and seek, and it
 * switches "next track" and "previous track" off: there is nothing to skip to.
 * That is why the buttons on a car's screen, a headset and the lock screen did
 * nothing. Given a list (`loadPlaylist`, a documented call) the same player
 * switches them on, and moves through the list by itself — on a press from the
 * car, or when a clip ends.
 *
 * So the player gets a stretch of the queue, and the app follows. This file is
 * the arithmetic of that, kept free of the player and of React so it can be
 * tested: which clips go in the stretch, and what the player's account of
 * itself means afterwards.
 *
 * What YouTube's player was seen to do — its real embedded player, driven by
 * hand on 2026-12-05 and 2026-12-06, first inside YouTube's own embed page and
 * then through the iframe API from a page of this site, with the same options
 * the app gives it. Every rule below exists because of one of these, and
 * e2e/lib/yt-stub.js behaves the same way so the browser tests meet them too.
 * The hook itself (useYouTubePlayer.ts, unmodified) was then run against the
 * real player from this site and did what the tests say it does: a list with
 * a missing clip, next and previous from outside the page, a clip that may
 * not be played, a clip running out, the end of the list, a cue and a play.
 *
 *   1. **It drops the clips it has no upload for.** Ask for [a, gone, c] and
 *      its list is [a, c]. Positions are then counted in *its* list, and
 *      nothing reports the drop. A clip that exists but that its owner will
 *      not let play outside YouTube is *kept*.
 *   2. **A position past the end plays the first clip while saying it is on
 *      the last.** Asked for number 2 of [a, gone, c] it played a and reported
 *      position 1. So a position is never trusted by itself, and a list is
 *      only ever started at its first clip — which is why the stretch handed
 *      over begins at the clip that is wanted.
 *   3. **The address of the clip (`getVideoUrl`, documented) is right from
 *      the moment a clip starts to load**, every time, both ways of driving
 *      it. The position was not: inside YouTube's page, after a jump to a
 *      numbered clip, it read the old one until the new clip played. So the
 *      address says which clip the player is on, and the position only breaks
 *      a tie. (Through the iframe API all three of these answers are
 *      `undefined` for a few milliseconds after any call that loads.)
 *   4. **It does not say "ended" between two clips of a list**, only after the
 *      last. At either end, next and previous start the clip again.
 *   5. **On a clip it will not play it stops, and stays.** It reports the
 *      error and waits; it does not move on by itself.
 *   6. **A list whose first clip it will not play does nothing at all.** No
 *      error, no change of state; whatever was playing carries on, and from
 *      then on asking for another clip of the list only moves its counter.
 *      The same when it has none of the clips. Asking for a clip by itself
 *      (`loadVideoById`) gets it out of that, and does report an error.
 *   7. **It keeps repeats**, and a list of 71 arrived whole.
 *
 * `PLAYER_OWNS_QUEUE` is the switch. Off, the app loads one clip at a time
 * exactly as it did, and the skip buttons outside the page go back to doing
 * nothing.
 */
export const PLAYER_OWNS_QUEUE = true;

/**
 * A track picked by hand — a row in the collection, a search result, a record
 * being explored — starts by itself, at once. Its stretch of the queue goes to
 * the player with the track after it.
 *
 * Because a list costs time, and this is a player for going through a crate.
 * Measured on 2026-12-06 with the real player inside this site's own page,
 * three clips each way, none of them loaded before: a clip by itself was
 * playing 217, 266 and 277 ms after it was asked for; a clip handed over with
 * its stretch, 546, 598 and 956 ms. A third of a second and more on every
 * needle-drop is a lot to ask, and nobody dropping the needle from row to row
 * is steering by a car's buttons while they do it.
 *
 * A set, a shuffle, and the track that was on when the page was reloaded are
 * handed over at once: that is listening, and the buttons outside the page
 * should work from the first track. So is everything the queue moves on to by
 * itself. Off, every track is handed over at once, picked or not.
 */
export const PICKED_PLAYS_ALONE = true;

/**
 * How many clips after the wanted one go to the player with it. Sixty in all:
 * about five hours, and inside what was seen to arrive whole (7).
 *
 * None before it. A stretch that began earlier would have to be started
 * part-way in, by position — and a position is wrong as soon as YouTube has
 * dropped a clip ahead of it (1, 2). What has played since is still behind
 * the current clip in the player's list, so "previous" goes back through
 * that; at the clip that was picked, it starts it again.
 */
export const WINDOW_AFTER = 59;

/** A stretch of the queue as the player was given it. */
export interface QueueWindow {
  /** Index in the queue of the stretch's first clip. */
  start: number;
  /** The clips' YouTube ids, in queue order. */
  ids: string[];
  /** The same clips' keys in the app (`release:video`), for finding them again if the queue changes. */
  keys: string[];
  /** Their titles, for the messages a stall or a skip produces. */
  titles: string[];
}

/** What the app needs from a queue entry. */
export interface QueueClip {
  key: string;
  videoId: string | null;
  title: string;
}

/**
 * The stretch to hand the player for the clip at `index`.
 *
 * The one already loaded is kept whenever it still holds that clip: a new list
 * is a request to YouTube and a reload. A new one is cut — beginning at the
 * clip — when the clip is outside the old stretch, when the queue under it has
 * changed, or when the clip is the last one the player has while the queue
 * goes on beyond the stretch: at the end of its list the player's "next" only
 * starts the clip again (4), so its list must not end where the queue doesn't.
 *
 * `kept` is the player's own list for the loaded stretch, when it is known:
 * with the tail of the stretch dropped (1), its last clip comes sooner.
 *
 * Returns null when there is nothing at `index` to play.
 */
export function windowFor(
  queue: readonly QueueClip[],
  index: number,
  loaded: QueueWindow | null = null,
  kept: readonly string[] | null = null,
  after: number = WINDOW_AFTER,
): { window: QueueWindow; at: number } | null {
  const target = queue[index];
  if (!target || target.videoId === null) return null;

  if (loaded && stillDescribes(loaded, queue)) {
    const at = index - loaded.start;
    const last = loaded.ids.length - 1;
    if (at >= 0 && at <= last) {
      const more = queue[loaded.start + last + 1]?.videoId != null;
      if (!(more && at >= lastHeld(loaded, kept))) return { window: loaded, at };
    }
  }

  // Every entry in a queue has a clip (CrateApp.loadQueue drops the ones that
  // don't), but a stretch must never carry a hole, so stop at the first one.
  let end = index + 1;
  while (end < queue.length && end - index - 1 < after && queue[end]?.videoId != null) end += 1;

  const slice = queue.slice(index, end);
  return {
    window: {
      start: index,
      ids: slice.map((clip) => clip.videoId as string),
      keys: slice.map((clip) => clip.key),
      titles: slice.map((clip) => clip.title),
    },
    at: 0,
  };
}

/** Position in the stretch of the last clip the player has: its end, unless the player has said otherwise. */
function lastHeld(loaded: QueueWindow, kept: readonly string[] | null): number {
  const last = loaded.ids.length - 1;
  if (!kept || kept.length === 0) return last;
  const map = alignLists(loaded.ids, kept);
  const end = map === null ? undefined : map[map.length - 1];
  return end === undefined ? last : end;
}

/** Whether the queue still has exactly these clips where the stretch says they are. */
export function stillDescribes(window: QueueWindow, queue: readonly QueueClip[]): boolean {
  if (window.start + window.keys.length > queue.length) return false;
  for (let i = 0; i < window.keys.length; i += 1) {
    const clip = queue[window.start + i];
    if (!clip || clip.key !== window.keys[i] || clip.videoId !== window.ids[i]) return false;
  }
  return true;
}

/**
 * Line the player's list up against the one it was given.
 *
 * The player's list is ours with some clips taken out and nothing moved, so
 * walking both in step finds each of its entries in ours. The answer is, for
 * each position in the player's list, the position in ours.
 *
 * Returns null if the player's list is not ours with clips removed — a list
 * from some earlier load, most likely — and the caller should wait rather
 * than guess.
 */
export function alignLists(given: readonly string[], players: readonly string[]): number[] | null {
  const map: number[] = [];
  let from = 0;
  for (const id of players) {
    let found = -1;
    for (let i = from; i < given.length; i += 1) {
      if (given[i] === id) {
        found = i;
        break;
      }
    }
    if (found === -1) return null;
    map.push(found);
    from = found + 1;
  }
  return map;
}

/**
 * The same, when the player was handed the stretch from `base` onwards: for
 * each position in the player's list, the position in the whole stretch.
 */
export function playerMap(given: readonly string[], base: number, players: readonly string[]): number[] | null {
  const map = alignLists(given.slice(base), players);
  return map === null ? null : map.map((i) => i + base);
}

/**
 * Positions, from `from` on, in the list we gave that the player's list does
 * not have: clips YouTube has no upload for.
 */
export function droppedFrom(given: readonly string[], map: readonly number[], from: number = 0): number[] {
  const kept = new Set(map);
  const dropped: number[] = [];
  for (let i = Math.max(0, from); i < given.length; i += 1) if (!kept.has(i)) dropped.push(i);
  return dropped;
}

/**
 * Where to send the player so that it plays the clip we meant.
 *
 * `wanted` is a position in the list we gave. If the player kept that clip,
 * the answer is where it sits in the player's list. If the player dropped it,
 * the answer is the next clip after it that survived — the queue moves on past
 * a clip that cannot be played, as it always has — and `skipped` says so.
 * `null` when nothing from `wanted` onwards survived.
 */
export function playerPositionFor(
  map: readonly number[],
  wanted: number,
): { position: number; lands: number; skipped: boolean } | null {
  for (let position = 0; position < map.length; position += 1) {
    const lands = map[position] as number;
    if (lands >= wanted) return { position, lands, skipped: lands !== wanted };
  }
  return null;
}

/**
 * The id of the clip in a youtube.com watch address — what the player's
 * `getVideoUrl()` answers with — or null when there is none to read.
 */
export function clipInAddress(address: unknown): string | null {
  if (typeof address !== "string") return null;
  const found = /[?&]v=([A-Za-z0-9_-]{11})(?:[&#]|$)/.exec(address);
  return found ? (found[1] as string) : null;
}

/**
 * Which position of its own list the player is on.
 *
 * The clip's address decides, because it is right first (3) and the position
 * has been seen to be wrong (2). The position only breaks a tie: the same
 * clip twice in a list. With no address to go by, the position is all there
 * is. `null` when the player is on something that is not in its list.
 */
export function locate(players: readonly string[], position: number, clip: string | null): number | null {
  const valid = Number.isInteger(position) && position >= 0 && position < players.length;
  if (clip === null) return valid ? position : null;
  if (valid && players[position] === clip) return position;
  let best: number | null = null;
  for (let i = 0; i < players.length; i += 1) {
    if (players[i] !== clip) continue;
    if (best === null || Math.abs(i - position) < Math.abs(best - position)) best = i;
  }
  return best;
}

/**
 * The player moved by itself, from one position in our list to another:
 * which clips did it pass over because YouTube had dropped them?
 *
 * Only a step forward counts. Going back over a gap is the same gap, already
 * reported on the way out.
 */
export function passedOver(from: number, to: number, dropped: readonly number[]): number[] {
  if (to <= from) return [];
  return dropped.filter((i) => i > from && i < to);
}

/**
 * Where in the queue a clip of the stretch is now.
 *
 * Usually where the stretch says. If the queue has changed underneath — a new
 * shuffle, a set reloaded — the clip is looked for by its key, nearest first,
 * and `null` means it is no longer in the queue at all.
 */
export function queueIndexOf(window: QueueWindow, at: number, queue: readonly QueueClip[]): number | null {
  const key = window.keys[at];
  if (key === undefined) return null;
  const expected = window.start + at;
  if (queue[expected]?.key === key) return expected;
  let best: number | null = null;
  for (let i = 0; i < queue.length; i += 1) {
    if (queue[i]?.key !== key) continue;
    if (best === null || Math.abs(i - expected) < Math.abs(best - expected)) best = i;
  }
  return best;
}

/** Two lists that are the same list to the player, whatever part of the queue they came from. */
export function sameList(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === null || b === null) return false;
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * What is playing, and what follows it, as one address on YouTube: its own
 * app plays that with the screen off for a Premium member, and answers a
 * car's buttons, neither of which a player inside a web page can promise.
 *
 * `watch_videos` takes a list of ids and answers with an unlisted, untitled
 * list of them. It is not part of any documented API — it is a page on
 * youtube.com that has taken this parameter for years — so it is used as a
 * link a person presses and nothing more. What it was seen to do (2026-12-05):
 *
 *   - it keeps the first fifty ids and silently drops the rest;
 *   - **given one id YouTube has no upload for, it throws the whole list
 *     away** and opens the first clip alone.
 *
 * The second is why this takes the ids from the player's own list and from
 * nowhere else: that list is ours with exactly those clips already taken out
 * (1), so a link built from it is one YouTube will accept. A set that has not
 * been played here has no such list, and no link.
 *
 * Ids are checked again here although every clip in the crate already was:
 * this builds an address, and an address is not the place to trust a caller.
 * They are eleven characters from an alphabet with nothing in it that an
 * address needs escaped, so they are joined with plain commas.
 */
export const YOUTUBE_LIST_MAX = 50;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

export function youTubeListUrl(ids: readonly string[]): { url: string; sent: number; total: number } | null {
  const seen = new Set<string>();
  const good: string[] = [];
  for (const id of ids) {
    if (typeof id !== "string" || !VIDEO_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    good.push(id);
  }
  if (good.length === 0) return null;
  const sent = good.slice(0, YOUTUBE_LIST_MAX);
  return {
    url: `https://www.youtube.com/watch_videos?video_ids=${sent.join(",")}`,
    sent: sent.length,
    total: good.length,
  };
}

/**
 * The player's list from the clip that is playing onwards: what "carry on in
 * YouTube" should open. Empty when the clip is not in the list — the player
 * holds a single clip, or has not said what it kept yet.
 */
export function fromHereOn(playable: readonly string[], videoId: string | null | undefined): string[] {
  if (!videoId) return [];
  const at = playable.indexOf(videoId);
  return at === -1 ? [] : playable.slice(at);
}
