/**
 * Handing YouTube's player the queue, and following it.
 *
 *   npm run test:player-queue
 *
 * The buttons on a car's screen and a lock screen did nothing because the
 * player was given one clip at a time, and with one clip it tells the phone
 * there is no next or previous. Given a list it switches them on and moves
 * through the list by itself — so the app now has to work out, from a player
 * that says very little, where it is.
 *
 * `client/playerQueue.ts` is that working-out, and these pin it against what
 * YouTube's real player was seen to do on 2026-12-05 and 2026-12-06 (the
 * account is at the top of that file, numbered):
 *
 *   - it drops the clips it has no upload for, and counts positions in what
 *     is left; it keeps repeats; its list is ours with clips taken out, never
 *     reordered;
 *   - a position past the end plays the first clip and claims the last, and
 *     after a jump the position reads the old clip for a while — so the
 *     clip's address is what says which clip it is on;
 *   - a list whose first clip it will not play does nothing and says nothing.
 *
 * Plus the one address built here, `watch_videos`, which was seen to throw a
 * whole list away over a single clip YouTube does not have.
 *
 * The second half reads the code around it: the rules that only hold if the
 * hook goes on doing things in a particular order.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  alignLists,
  clipInAddress,
  droppedFrom,
  fromHereOn,
  locate,
  passedOver,
  playerMap,
  playerPositionFor,
  queueIndexOf,
  sameList,
  stillDescribes,
  windowFor,
  youTubeListUrl,
  PICKED_PLAYS_ALONE,
  PLAYER_OWNS_QUEUE,
  WINDOW_AFTER,
  YOUTUBE_LIST_MAX,
} from "../src/client/playerQueue.ts";
import { noPreviewNotice, passedOverNotice, settled, GONE_REASON } from "../src/client/playerNotice.ts";

let ran = 0, failed = 0;
const check = (name, fn) => {
  ran += 1;
  try {
    fn();
  } catch (e) {
    failed += 1;
    console.error(`FAIL  ${name}\n      ${e.message}`);
  }
};
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/** Eleven characters, like a YouTube id, different for every n. */
const id = (n) => `v${String(n).padStart(10, "0")}`;
const clip = (n) => ({ key: `${1000 + n}:${id(n)}`, videoId: id(n), title: `Track ${n}` });
const queueOf = (count) => Array.from({ length: count }, (_, n) => clip(n));

/* ---------- the stretch handed over ---------- */

check("the stretch begins at the clip that is wanted, and runs on from it", () => {
  const queue = queueOf(5);
  const cut = windowFor(queue, 2);
  assert.equal(cut.at, 0);
  assert.equal(cut.window.start, 2);
  assert.deepEqual(cut.window.ids, [id(2), id(3), id(4)]);
  assert.deepEqual(cut.window.keys, queue.slice(2).map((c) => c.key));
  assert.deepEqual(cut.window.titles, ["Track 2", "Track 3", "Track 4"]);
});

check("nothing before it: a list is only ever started at its first clip", () => {
  // A position further in is wrong as soon as YouTube has dropped a clip
  // ahead of it, and one past the end plays the first clip (1, 2).
  const queue = queueOf(1500);
  for (const index of [0, 1, 20, 700, 1499]) {
    const cut = windowFor(queue, index);
    assert.equal(cut.at, 0, `clip ${index} was not first in its stretch`);
    assert.equal(cut.window.start, index);
    assert.equal(cut.window.ids[0], id(index));
  }
});

check("a long queue: sixty clips, inside what was seen to arrive whole", () => {
  const queue = queueOf(1500);
  const cut = windowFor(queue, 700);
  assert.equal(cut.window.ids.length, 1 + WINDOW_AFTER);
  assert.equal(cut.window.ids.at(-1), id(700 + WINDOW_AFTER));
  assert.ok(cut.window.ids.length <= 71, "a list of 71 is the longest that was seen to arrive whole");
});

check("at the end of the queue the stretch stops where the queue does", () => {
  const queue = queueOf(1500);
  const last = windowFor(queue, 1499);
  assert.deepEqual(last.window.ids, [id(1499)]);
  const near = windowFor(queue, 1490);
  assert.equal(near.window.ids.length, 10);
});

check("nothing to play at that position: no stretch", () => {
  const queue = queueOf(3);
  assert.equal(windowFor(queue, 9), null);
  assert.equal(windowFor(queue, -1), null);
  assert.equal(windowFor([{ key: "1:t.A1", videoId: null, title: "Record only" }], 0), null);
  assert.equal(windowFor([], 0), null);
});

check("a stretch never carries a clip with nothing to play", () => {
  const queue = queueOf(10);
  queue[3] = { key: "1:t.B2", videoId: null, title: "Record only" };
  queue[8] = { key: "1:t.B3", videoId: null, title: "Record only" };
  const cut = windowFor(queue, 5);
  assert.deepEqual(cut.window.ids, [id(5), id(6), id(7)]);
  assert.equal(cut.window.start, 5);
});

check("the next clip is in the stretch already: the same stretch comes back, not a new list", () => {
  const queue = queueOf(1500);
  const first = windowFor(queue, 700);
  for (const step of [1, 2, 10, WINDOW_AFTER - 1]) {
    const next = windowFor(queue, 700 + step, first.window);
    assert.equal(next.window, first.window, `a step of ${step} cut a new stretch`);
    assert.equal(next.at, step);
    assert.equal(next.window.ids[next.at], id(700 + step));
  }
  // …and back to where it began.
  assert.equal(windowFor(queue, 700, first.window).window, first.window);
});

check("a clip outside the stretch cuts a new one, beginning at it", () => {
  const queue = queueOf(1500);
  const first = windowFor(queue, 700);
  for (const index of [1200, 699, 0]) {
    const cut = windowFor(queue, index, first.window);
    assert.notEqual(cut.window, first.window);
    assert.equal(cut.window.start, index);
    assert.equal(cut.at, 0);
  }
});

check("the last clip of a stretch with more queue after it cuts a new one, so 'next' has somewhere to go", () => {
  const queue = queueOf(1500);
  const first = windowFor(queue, 700);
  const lastInWindow = first.window.start + first.window.ids.length - 1;
  const again = windowFor(queue, lastInWindow, first.window);
  assert.notEqual(again.window, first.window, "the player's next would start the clip again at the end of its list");
  assert.equal(again.window.start, lastInWindow);
  assert.ok(again.window.ids.length > 1);
});

check("the end of the queue itself is not a reason to cut again", () => {
  const queue = queueOf(5);
  const whole = windowFor(queue, 0);
  assert.equal(windowFor(queue, 4, whole.window).window, whole.window);
  assert.equal(windowFor(queue, 4, whole.window).at, 4);
});

check("the player's list ends sooner than the stretch: its last clip is where the new one is cut", () => {
  // YouTube dropped the last three of the sixty. The player's "next" on the
  // 57th would start it again, with a thousand tracks still to come.
  const queue = queueOf(1500);
  const first = windowFor(queue, 700);
  const kept = first.window.ids.slice(0, -3);
  const lastHeld = first.window.start + kept.length - 1;
  assert.equal(windowFor(queue, lastHeld - 1, first.window, kept).window, first.window, "one before the last it has: nothing to do");
  const again = windowFor(queue, lastHeld, first.window, kept);
  assert.notEqual(again.window, first.window);
  assert.equal(again.window.start, lastHeld);
  // A clip beyond the last it has is one it does not have: cut from there too.
  assert.equal(windowFor(queue, lastHeld + 1, first.window, kept).window.start, lastHeld + 1);
});

check("a list that is not this stretch's says nothing about where it ends", () => {
  const queue = queueOf(1500);
  const first = windowFor(queue, 700);
  const someoneElses = [id(3), id(4)];
  assert.equal(windowFor(queue, 730, first.window, someoneElses).window, first.window);
  assert.equal(windowFor(queue, 730, first.window, []).window, first.window);
  assert.equal(windowFor(queue, 730, first.window, null).window, first.window);
});

check("a queue that changed underneath is not described by the old stretch", () => {
  const queue = queueOf(30);
  const first = windowFor(queue, 10);
  assert.equal(stillDescribes(first.window, queue), true);
  const shuffled = [...queue].reverse();
  assert.equal(stillDescribes(first.window, shuffled), false);
  const cut = windowFor(shuffled, 12, first.window);
  assert.notEqual(cut.window, first.window);
  assert.equal(cut.window.ids[cut.at], shuffled[12].videoId);
  // Shorter than the stretch says it is.
  assert.equal(stillDescribes(first.window, queue.slice(0, 15)), false);
});

/* ---------- lining the player's list up against ours ---------- */

check("nothing dropped: every position is its own", () => {
  const given = ["a", "b", "c", "d"];
  assert.deepEqual(alignLists(given, given), [0, 1, 2, 3]);
  assert.deepEqual(droppedFrom(given, [0, 1, 2, 3]), []);
});

check("a dropped clip shifts every position after it", () => {
  const given = ["a", "gone", "c", "d"];
  const map = alignLists(given, ["a", "c", "d"]);
  assert.deepEqual(map, [0, 2, 3]);
  assert.deepEqual(droppedFrom(given, map), [1]);
});

check("repeats are kept by the player, and lined up in order", () => {
  // Seen on the real player: [a, b, a, b] stays four long.
  assert.deepEqual(alignLists(["a", "b", "a", "b"], ["a", "b", "a", "b"]), [0, 1, 2, 3]);
  // The first of a repeated pair dropped is not something YouTube does (it
  // drops an upload, so every copy goes), but the walk must still be in step.
  assert.deepEqual(alignLists(["a", "x", "a", "b"], ["a", "a", "b"]), [0, 2, 3]);
});

check("a list that is not ours with clips removed is not guessed at", () => {
  assert.equal(alignLists(["a", "b", "c"], ["c", "a"]), null, "reordered");
  assert.equal(alignLists(["a", "b", "c"], ["a", "z"]), null, "a stranger");
  assert.equal(alignLists(["a", "b"], ["a", "b", "b"]), null, "longer than ours");
});

check("an empty list from the player lines up with nothing", () => {
  assert.deepEqual(alignLists(["a", "b"], []), []);
  assert.deepEqual(droppedFrom(["a", "b"], []), [0, 1]);
});

check("handed the stretch from part-way in: positions are still the whole stretch's", () => {
  const given = ["a", "b", "c", "gone", "e"];
  // The player was given c onwards, and has dropped one.
  assert.deepEqual(playerMap(given, 2, ["c", "e"]), [2, 4]);
  assert.deepEqual(droppedFrom(given, [2, 4], 2), [3], "what came before was never sent: it is not 'dropped'");
  assert.deepEqual(playerMap(given, 0, ["a", "b", "c", "e"]), [0, 1, 2, 4]);
  // A clip from before the part it was given is not in its list: an earlier list.
  assert.equal(playerMap(given, 2, ["b", "c"]), null);
});

/* ---------- which clip the player is on ---------- */

check("the clip is read from the address the player gives for it", () => {
  assert.equal(clipInAddress("https://www.youtube.com/watch?v=jNQXAC9IVRw"), "jNQXAC9IVRw");
  assert.equal(clipInAddress("https://www.youtube.com/watch?t=17&v=jNQXAC9IVRw"), "jNQXAC9IVRw");
  assert.equal(clipInAddress("https://www.youtube.com/watch?v=jNQXAC9IVRw&list=TLGG1&index=2"), "jNQXAC9IVRw");
  assert.equal(clipInAddress("https://www.youtube.com/watch?v=jNQXAC9IVRw#t=3"), "jNQXAC9IVRw");
});

check("an address with no clip in it, or that is not an address, is no clip", () => {
  for (const nothing of ["https://www.youtube.com/watch", "", "https://www.youtube.com/watch?v=short", "https://www.youtube.com/watch?v=twelve_chars1", "https://www.youtube.com/watch?list=PLv=jNQXAC9IVRw", null, undefined, 42, {}]) {
    assert.equal(clipInAddress(nothing), null, `${String(nothing)} gave a clip`);
  }
});

check("the address and the position agree: that position", () => {
  assert.equal(locate(["a", "b", "c"], 1, "b"), 1);
  assert.equal(locate(["a", "b", "c"], 0, "a"), 0);
});

check("after a jump the position still reads the old clip: the address wins", () => {
  // Seen: playVideoAt(2) from position 0 — "buffering" with the new clip's
  // address and the position still 0.
  assert.equal(locate(["a", "b", "c"], 0, "c"), 2);
});

check("a position past the end played the first clip and claimed the last: the address wins", () => {
  // Seen: index 2 of [a, gone, c] — a plays, the position says 1.
  assert.equal(locate(["a", "c"], 1, "a"), 0);
});

check("the same clip twice: the position says which, and failing that the nearer one", () => {
  const twice = ["a", "b", "a", "c"];
  assert.equal(locate(twice, 2, "a"), 2);
  assert.equal(locate(twice, 0, "a"), 0);
  assert.equal(locate(twice, 3, "a"), 2);
  assert.equal(locate(twice, 1, "a"), 0, "equally near: the earlier");
});

check("no address to go by: the position is all there is", () => {
  assert.equal(locate(["a", "b"], 1, null), 1);
  assert.equal(locate(["a", "b"], 5, null), null);
  assert.equal(locate(["a", "b"], -1, null), null);
  assert.equal(locate(["a", "b"], 0.5, null), null);
});

check("a clip that is not in the player's list is nowhere in it", () => {
  assert.equal(locate(["a", "b"], 0, "z"), null);
  assert.equal(locate([], 0, "a"), null);
  assert.equal(locate(["a", "b"], -1, "b"), 1);
});

/* ---------- where to send the player ---------- */

check("the clip we asked for survived: its position in the player's list", () => {
  const map = alignLists(["a", "gone", "c", "d"], ["a", "c", "d"]);
  // Asked for c, our number 2. The player calls it number 1.
  assert.deepEqual(playerPositionFor(map, 2), { position: 1, lands: 2, skipped: false });
  assert.deepEqual(playerPositionFor(map, 0), { position: 0, lands: 0, skipped: false });
});

check("asked for 'number 2' of ours, the player's number 2 is the wrong clip: that is the shift this corrects", () => {
  const given = ["a", "gone", "c", "d"];
  const players = ["a", "c", "d"];
  const map = alignLists(given, players);
  const where = playerPositionFor(map, 2);
  assert.equal(players[2], "d", "what the player would play if told 2");
  assert.equal(players[where.position], "c", "what it is sent to instead");
});

check("the clip we asked for was dropped: the next one that survived, and it says so", () => {
  const map = alignLists(["a", "gone", "gone2", "d"], ["a", "d"]);
  assert.deepEqual(playerPositionFor(map, 1), { position: 1, lands: 3, skipped: true });
  assert.deepEqual(playerPositionFor(map, 2), { position: 1, lands: 3, skipped: true });
});

check("nothing from the asked-for clip onwards survived: there is nowhere to send it", () => {
  const map = alignLists(["a", "b", "gone", "gone2"], ["a", "b"]);
  assert.equal(playerPositionFor(map, 2), null);
  assert.equal(playerPositionFor([], 0), null);
});

/* ---------- following it ---------- */

check("the player stepped over clips it had dropped: those are the ones to name", () => {
  const given = ["a", "gone", "gone2", "d", "e"];
  const map = alignLists(given, ["a", "d", "e"]);
  const dropped = droppedFrom(given, map);
  assert.deepEqual(passedOver(0, 3, dropped), [1, 2]);
  assert.deepEqual(passedOver(3, 4, dropped), []);
});

check("going back over a gap reports nothing: it was said on the way out", () => {
  const dropped = [1, 2];
  assert.deepEqual(passedOver(3, 0, dropped), []);
  assert.deepEqual(passedOver(3, 3, dropped), []);
});

check("a clip of the stretch is found in the queue where the stretch says", () => {
  const queue = queueOf(300);
  const cut = windowFor(queue, 100);
  assert.equal(queueIndexOf(cut.window, 0, queue), 100);
  assert.equal(queueIndexOf(cut.window, 7, queue), 107);
  assert.equal(queueIndexOf(cut.window, WINDOW_AFTER, queue), 100 + WINDOW_AFTER);
});

check("a queue that changed: the clip is found by its key, nearest first, or not at all", () => {
  const queue = queueOf(40);
  const cut = windowFor(queue, 20);
  // Two clips taken out ahead of it: everything is two places earlier.
  const shorter = queue.filter((_, i) => i !== 3 && i !== 4);
  assert.equal(queueIndexOf(cut.window, 0, shorter), 18);
  // The same key twice: the one nearer to where it was.
  const doubled = [...queue, queue[20]];
  assert.equal(queueIndexOf(cut.window, 0, doubled), 20);
  // Gone from the queue altogether.
  assert.equal(queueIndexOf(cut.window, 0, queue.filter((_, i) => i !== 20)), null);
  // A position the stretch does not have.
  assert.equal(queueIndexOf(cut.window, 999, queue), null);
});

check("the same list is the same list wherever it was cut from", () => {
  assert.equal(sameList(["a", "b"], ["a", "b"]), true);
  const one = ["a", "b"];
  assert.equal(sameList(one, one), true);
  assert.equal(sameList(["a", "b"], ["b", "a"]), false);
  assert.equal(sameList(["a", "b"], ["a"]), false);
  assert.equal(sameList(null, ["a"]), false);
  assert.equal(sameList(["a"], null), false);
  assert.equal(sameList(null, null), false, "no list is not a list the player is on");
});

/* ---------- what the playhead says about a clip passed over ---------- */

const GONE = "YouTube has no upload it will play for this one any more.";

check("one clip passed over is named, with why", () => {
  assert.equal(passedOverNotice(["Antimatter"]), `No preview for “Antimatter”. ${GONE}`);
});

check("several: the first is named and the rest are counted", () => {
  assert.equal(passedOverNotice(["Antimatter", "Mirror", "Shiva"]), `No preview for “Antimatter” and 2 more. ${GONE}`);
});

check("a notice that is held drops the player's last word, and nothing else", () => {
  // "— skipping." is news as it happens. Six seconds later it has happened.
  assert.equal(settled(GONE_REASON), GONE);
  assert.equal(settled("The uploader doesn't allow this one to play outside YouTube (error 101) — skipping."), "The uploader doesn't allow this one to play outside YouTube (error 101).");
  assert.equal(settled("Antimatter wouldn't start — the YouTube upload looks unavailable. Skipping."), "Antimatter wouldn't start — the YouTube upload looks unavailable.");
  // A sentence with something to do in it is left whole.
  const press = "Antimatter is ready, but this browser won't let the player start on its own. Press play on the video once and the controls will work from then on.";
  assert.equal(settled(press), press);
  assert.equal(settled("Skipping is in the middle — skipping. Not at the end"), "Skipping is in the middle — skipping. Not at the end");
  assert.equal(noPreviewNotice("Lucid", "That video has been removed or made private (error 100) — skipping."), "No preview for “Lucid”. That video has been removed or made private (error 100).");
});

check("none passed over: nothing to say", () => {
  assert.equal(passedOverNotice([]), null);
});

check("clips with no titles are still counted", () => {
  assert.equal(passedOverNotice(["", " "]), `No preview for 2 tracks. ${GONE}`);
});

/* ---------- the one address ---------- */

check("the player's list from the playing clip onwards is what YouTube is asked to open", () => {
  assert.deepEqual(fromHereOn([id(1), id(2), id(3)], id(2)), [id(2), id(3)]);
  assert.deepEqual(fromHereOn([id(1), id(2), id(3)], id(1)), [id(1), id(2), id(3)]);
});

check("a clip the player's list does not hold opens nothing: there is no list to trust", () => {
  assert.deepEqual(fromHereOn([id(1), id(2)], id(9)), []);
  assert.deepEqual(fromHereOn([], id(1)), []);
  assert.deepEqual(fromHereOn([id(1)], null), []);
  assert.deepEqual(fromHereOn([id(1)], undefined), []);
});

check("the address is youtube.com's own, with the ids in order and nothing else", () => {
  const made = youTubeListUrl([id(1), id(2), id(3)]);
  const url = new URL(made.url);
  assert.equal(url.protocol, "https:");
  assert.equal(url.host, "www.youtube.com");
  assert.equal(url.pathname, "/watch_videos");
  assert.deepEqual([...url.searchParams.keys()], ["video_ids"]);
  assert.equal(url.searchParams.get("video_ids"), [id(1), id(2), id(3)].join(","));
  assert.equal(url.hash, "");
  assert.equal(made.sent, 3);
  assert.equal(made.total, 3);
});

check("fifty at most, and it says how many there were", () => {
  // Seen on youtube.com: sixty ids make a list of fifty, with no word about the rest.
  assert.equal(YOUTUBE_LIST_MAX, 50);
  const made = youTubeListUrl(Array.from({ length: 80 }, (_, n) => id(n)));
  assert.equal(made.sent, 50);
  assert.equal(made.total, 80);
  assert.equal(new URL(made.url).searchParams.get("video_ids").split(",").length, 50);
  assert.equal(new URL(made.url).searchParams.get("video_ids").split(",")[0], id(0), "it starts with the clip that is playing");
});

check("anything that is not a YouTube id never reaches the address", () => {
  const hostile = [
    id(1),
    "",
    "short",
    "twelve_chars",
    "has space  ",
    "a&list=PLx0",
    "a,b,c,d,e,f",
    "../../../..",
    "%2C%2C%2C%2C",
    "abcdefghij\n",
    "abc#efghijk",
    "abc?efghijk",
    "abc/efghijk",
    id(2),
  ];
  const made = youTubeListUrl(hostile);
  assert.equal(made.url, `https://www.youtube.com/watch_videos?video_ids=${id(1)},${id(2)}`);
  for (const value of [null, undefined, 42, {}, []]) {
    assert.equal(youTubeListUrl([value]), null, `${String(value)} made an address`);
  }
});

check("the address never needs escaping, so a comma is a comma", () => {
  // Every character an id may hold, in one id.
  const made = youTubeListUrl(["AZaz09_-AZa", "09_-AZaz09_"]);
  assert.equal(made.url, "https://www.youtube.com/watch_videos?video_ids=AZaz09_-AZa,09_-AZaz09_");
  assert.equal(new URL(made.url).href, made.url, "a URL parser would write it differently");
});

check("a repeat is sent once, and an empty list is no address at all", () => {
  assert.equal(youTubeListUrl([id(1), id(1), id(2)]).sent, 2);
  assert.equal(youTubeListUrl([]), null);
  assert.equal(youTubeListUrl(["nope"]), null);
});

/* ---------- the code around it ---------- */

const hook = read("src/client/useYouTubePlayer.ts");
const app = read("src/components/CrateApp.tsx");
const link = read("src/components/YouTubeLink.tsx");
const stub = read("e2e/lib/yt-stub.js");
/** The body of one `useCallback` in the hook, by its name. */
const callback = (name) => {
  const from = hook.indexOf(`const ${name} = useCallback(`);
  assert.ok(from !== -1, `${name} has gone from the hook`);
  const next = hook.indexOf("\n  const ", from + 1);
  const effect = hook.indexOf("\n  useEffect(", from + 1);
  const ends = [next, effect].filter((i) => i !== -1);
  return hook.slice(from, Math.min(...ends));
};

check("the switch is on, and off means one clip at a time as before", () => {
  assert.equal(PLAYER_OWNS_QUEUE, true);
  assert.match(hook, /if \(!PLAYER_OWNS_QUEUE\) \{\s*startSingle\(videoId, request\.at, request\.autoplay, start\);\s*return;/);
});

check("a track picked by hand starts by itself, unless the player already has it in its list", () => {
  assert.equal(PICKED_PLAYS_ALONE, true);
  const start = callback("startPlayback");
  const inList = start.indexOf("player.playVideoAt(where.position);");
  const alone = start.indexOf("if (picked || lastOfItsStretch) {");
  const tried = start.indexOf("probe.current = { request, start };");
  assert.ok(inList !== -1 && alone !== -1 && tried !== -1, "one of the three ways in has gone");
  assert.ok(inList < alone && alone < tried, "the order is: a place in the list it has, then alone, then a new list");
  assert.match(start, /const picked = request\.alone === true && request\.autoplay;/, "a clip that is only cued has no hurry: it gets its list");
  assert.match(start, /if \(picked \|\| lastOfItsStretch\) \{[\s\S]{0,460}?startSingle\(videoId, request\.at, request\.autoplay, start\);\s*return;/);
});

check("a stretch of one is a clip: nothing follows it, so nothing is handed over", () => {
  assert.match(callback("startPlayback"), /const lastOfItsStretch = request\.ids\.length - request\.at <= 1;/);
});

check("picked means a row outside a set, a search result or a record — and only the load that follows it", () => {
  assert.match(app, /onPlay=\{\(index\) => playFrom\(visible, index, activePlaylist === null\)\}/);
  assert.match(app, /playFrom\(previewables, 0, true\);/);
  assert.match(app, /if \(!loadQueue\(items, index, true\)\) return;/);
  // A set, a shuffle and a reload are handed over at once.
  assert.match(app, /onPlay=\{\(index\) => playFrom\(playlistItems, index\)\}/);
  assert.match(app, /playFrom\(spreadShuffle\(scope\), 0\);/);
  assert.match(app, /if \(!loadQueue\(items, index\)\) pendingResume\.current = null;/);
  // Used once, and cleared by anything that moves the queue on.
  assert.match(app, /const alone = PICKED_PLAYS_ALONE && pickedAlone\.current;\s*pickedAlone\.current = false;/);
  assert.match(app, /const advance = useCallback\(\s*\(delta: number\) => \{[\s\S]{0,160}?pickedAlone\.current = false;/);
});

check("a list is only ever started at its first clip, and is the stretch from the wanted clip on", () => {
  // (1, 2) A position further in means another clip once YouTube has dropped
  // one ahead of it, and one past the end plays the first.
  const lists = [...hook.matchAll(/const list = \{([^}]*)\};/g)].map((m) => m[1]);
  assert.equal(lists.length, 1, "lists are built in more than one place");
  assert.match(lists[0], /playlist: request\.ids\.slice\(request\.at\), index: 0, startSeconds: start/);
  assert.equal((hook.match(/\.loadPlaylist\(/g) ?? []).length, 1);
  assert.equal((hook.match(/\.cuePlaylist\(/g) ?? []).length, 1);
  assert.match(callback("startList"), /if \(request\.autoplay\) player\.loadPlaylist\(list\);\s*else player\.cuePlaylist\(list\);/);
});

check("the clip is tried by itself before its stretch goes over", () => {
  // (6) A list whose first clip the player will not play does nothing and
  // says nothing. A clip cued alone answers: cued, or an error with its code.
  const start = callback("startPlayback");
  assert.match(start, /probe\.current = \{ request, start \};/);
  assert.match(start, /player\.cueVideoById\(videoId, start\);\s*\},/, "the cue is not the last thing a new list does");
  assert.ok(!/loadPlaylist|cuePlaylist/.test(start), "a list is handed over without its first clip being tried");
  // …and its stretch follows only when it says it is cued, and is the clip that was tried.
  assert.match(hook, /if \(trying !== null && state === PLAYER_STATE\.CUED\) \{[\s\S]{0,260}?if \(held === null \|\| held === trying\.request\.ids\[trying\.request\.at\]\) \{\s*startList\(\);\s*return;/);
});

check("what is sounding is stopped before the clip is tried, and only then", () => {
  const start = callback("startPlayback");
  const pause = start.indexOf("player.pauseVideo();", start.indexOf("probe.current = { request, start };"));
  const cue = start.indexOf("player.cueVideoById(videoId, start);");
  assert.ok(pause !== -1 && cue !== -1 && pause < cue);
  assert.match(start, /if \(sounding === PLAYER_STATE\.PLAYING \|\| sounding === PLAYER_STATE\.BUFFERING\) player\.pauseVideo\(\);/);
});

check("a clip that fails while it is being tried takes its stretch with it", () => {
  assert.match(hook, /onError: \(event: \{ data: number \}\) => \{[\s\S]{0,900}?clearStallTimer\(\);\s*probe\.current = null;/);
  assert.match(callback("startPlayback"), /lengthKnown\.current = false;\s*probe\.current = null;/, "a new request leaves the last one's stretch waiting");
});

check("inside the list it has, the player is sent by a position read from its own list", () => {
  const start = callback("startPlayback");
  assert.match(start, /map !== null &&\s*request\.at >= base\.current &&\s*sameList\(given\.current\?\.ids \?\? null, request\.ids\)/);
  assert.match(start, /const where = playerPositionFor\(map, request\.at\);/);
  assert.match(start, /want\.current = where\.lands;\s*player\.playVideoAt\(where\.position\);/);
  assert.equal((hook.match(/\.playVideoAt\(/g) ?? []).length, 1, "the player is sent somewhere from a second place");
});

check("asked for a clip YouTube dropped, the app is told at once where the player was sent instead", () => {
  const start = callback("startPlayback");
  assert.match(start, /if \(where\.skipped\) \{[\s\S]*?onMovedRef\.current\?\.\(\s*where\.lands,\s*gone,/);
  assert.match(start, /if \(where === null\) \{[\s\S]*?onUnplayableRef\.current\(GONE_REASON, request\.at\);\s*return;/);
});

check("which clip the player is on is read from its address, and only when a clip begins or fails", () => {
  const settle = callback("settle");
  assert.match(settle, /clip = clipInAddress\(player\.getVideoUrl\(\)\);/);
  assert.match(settle, /const here = locate\(players, position, clip\);/);
  assert.match(hook, /if \(state === PLAYER_STATE\.BUFFERING \|\| state === PLAYER_STATE\.PLAYING \|\| state === PLAYER_STATE\.CUED\) \{\s*settle\(state\);/);
  assert.equal((hook.match(/settle\(/g) ?? []).length, 2, "the player is asked where it is at some other moment");
  // The 4 Hz timer drives the playhead and nothing else.
  const poll = hook.slice(hook.indexOf("pollRef.current = window.setInterval("), hook.indexOf("}, 250);"));
  assert.ok(!/settle|getPlaylist|getVideoUrl/.test(poll));
});

check("following never sends the player anywhere", () => {
  const settle = callback("settle");
  assert.ok(!/playVideoAt|loadPlaylist|cuePlaylist|loadVideoById|cueVideoById|pauseVideo|seekTo/.test(settle), "the part that reads the player also steers it");
});

check("the clip being left, still talking, is not taken for the one that was asked for", () => {
  assert.match(callback("settle"), /if \(wanted !== null && clip !== null && clip === leaving\.current && clip !== list\.ids\[wanted\]\) return;/);
  assert.match(callback("startPlayback"), /leaving\.current = loadedClip\(player\);/);
});

check("a failure names its clip: the player is asked before the app is told", () => {
  const error = hook.slice(hook.indexOf("onError: (event: { data: number }) => {"), hook.indexOf(".catch((err: Error) => {"));
  const asked = error.indexOf("settle(null);");
  const told = error.indexOf("onUnplayableRef.current(failure.message, failed);");
  assert.ok(asked !== -1 && told !== -1 && asked < told);
  assert.match(error, /const failed = want\.current \?\? at\.current \?\? alone\.current;/);
  // …and a clip that never starts is named the same way.
  assert.match(hook, /const stalled = want\.current \?\? at\.current \?\? alone\.current;[\s\S]{0,400}?onUnplayableRef\.current\(reason, stalled\);/);
});

check("a load's own pause of the old clip does not count as the new clip starting, or as 'paused'", () => {
  assert.match(hook, /if \(state !== PLAYER_STATE\.PAUSED && state !== PLAYER_STATE\.ENDED\) stirred\.current = true;/);
  assert.match(hook, /if \(stirred\.current\) \{\s*const action = watchdogAction\(state\);/);
  assert.match(hook, /\} else if \(state === YT\.PlayerState\.PAUSED\) \{[\s\S]{0,220}?if \(stirred\.current\) setStatus\("paused"\);/);
});

check("a length is not kept until the clip it belongs to is cued or playing", () => {
  assert.match(hook, /if \(d > 0 && lengthKnown\.current\) setDuration\(d\);/);
});

check("the app follows the player, and skips a dead clip once, by the clip's own name", () => {
  assert.match(app, /onMoved: followPlayer,/);
  assert.match(app, /const index = queueIndexOf\(given, at, queueRef\.current\);/);
  assert.match(app, /const again = windowFor\(queueRef\.current, index, given, kept\);/);
  // Which clip failed comes from the player, not from what the page last drew.
  assert.match(app, /const failed = known \? \(given\.keys\[at\] as string\) : \(currentRef\.current\?\.key \?\? null\);/);
  assert.match(app, /if \(\(currentRef\.current\?\.key \?\? null\) === failed\) advanceRef\.current\(1\);/);
});

check("the stretch is cut knowing where the player's own list ends", () => {
  assert.match(app, /const cut = windowFor\(queue, queueIndex, loadedWindow\.current, api\.playable\);/);
});

check("the tempo evidence is thrown away for a track the player moved to by itself, too", () => {
  const effect = app.match(/const heardKey = useRef<string \| null>\(null\);\s*useEffect\(\(\) => \{[\s\S]*?\}, \[current, detector\]\);/);
  assert.ok(effect, "the new-track effect has gone");
  assert.match(effect[0], /detector\.reset\(\);/);
  assert.match(effect[0], /setTapCount\(0\);/);
});

check("'continue in YouTube' is built from the player's own list, opens elsewhere, and says nothing of where it came from", () => {
  assert.match(app, /const youTubeQueue = useMemo\(\(\) => fromHereOn\(api\.playable, current\?\.videoId\), \[api\.playable, current\]\);/);
  const component = link.split("export function YouTubeQueueLink")[1] ?? "";
  assert.match(component, /youTubeListUrl\(ids\)/);
  assert.match(component, /target: "_blank",/);
  assert.match(component, /rel: "noopener noreferrer",/);
  assert.equal((component.match(/\{\.\.\.shared\}/g) ?? []).length, 2, "one of its two shapes does not carry the address, the new tab and the rel");
  assert.match(component, /if \(!list \|\| list\.sent < 2\) return null;/, "one clip is 'Open on YouTube' already");
});

check("it takes no room of its own: an aside to what was already there, never a row", () => {
  const player = read("src/components/NowPlaying.tsx");
  // A desktop: on the line that counts the queue.
  const line = player.match(/<p className="[^"]*font-mono[^"]*">\s*<span>\s*\{queueLength > 0[\s\S]*?<\/p>/);
  assert.ok(line, "the queue line has gone");
  assert.match(line[0], /<YouTubeQueueLink ids=\{youTubeQueue\} variant="inline"/);
  assert.equal((player.match(/<YouTubeQueueLink/g) ?? []).length, 1);
  // A phone: in the row "Open on YouTube" already had.
  assert.match(app, /<div className="mt-2 flex gap-2">\s*<YouTubeLink videoId=\{current\.videoId\} className="min-w-0 flex-1" \/>[\s\S]{0,200}?<YouTubeQueueLink ids=\{youTubeQueue\} variant="beside" \/>\s*<\/div>/);
  assert.equal((app.match(/<YouTubeQueueLink/g) ?? []).length, 1);
});

check("the desktop player's message is under the transport, so Pause and Next stay where they were", () => {
  const player = read("src/components/NowPlaying.tsx");
  const transport = player.indexOf('title="Next (→)"');
  const message = player.indexOf("{notice && (");
  const tempo = player.indexOf("<TempoPanel {...tempo}");
  assert.ok(transport !== -1 && message !== -1 && tempo !== -1);
  assert.ok(transport < message && message < tempo, "the message is drawn above the transport again");
  assert.equal(player.split("{notice && (").length - 1, 1);
});

check("the share page's player is not part of this", () => {
  const shared = read("src/components/SharedPlayer.tsx");
  assert.ok(!/playerQueue|loadPlaylist|cuePlaylist/.test(shared), "the public share page hands YouTube a list");
});

check("the browser tests' player misbehaves in the ways the real one was seen to", () => {
  // The flows in e2e/ are only worth what this stand-in is. Each of these is
  // one of the numbered observations at the top of playerQueue.ts.
  assert.match(stub, /const kept = asked\.filter\(\(id\) => !dead\(id\)\);/, "(1) a list keeps clips it has no upload for");
  assert.match(stub, /const past = wanted >= kept\.length;\s*const first = past \? kept\[0\] : kept\[wanted\];/, "(2) a position past the end is honoured");
  assert.match(stub, /this\.index = past \? kept\.length - 1 : wanted;/, "(2) …and reported truthfully");
  assert.match(stub, /playVideoAt\(index\) \{\s*this\.calls\.push\("playVideoAt"\);\s*this\.go\(index, true\);/, "(3) a jump by number moves the position at once");
  assert.match(stub, /if \(!lag\) this\.index = index;/, "(3) a jump by number moves the position at once");
  assert.match(stub, /if \(first === undefined \|\| unplayable\(first\)\) \{\s*this\.stuck = true;[^\n]*\n\s*return;/, "(6) a list that cannot start says so");
  assert.match(stub, /if \(this\.stuck\) \{\s*this\.index = index;[^\n]*\n\s*return;/, "(6) a stuck player can be moved");
  assert.match(stub, /this\.opts\.events\?\.onError\?\.\(\{ data: 150, target: this \}\);\s*this\.set\(PS\.UNSTARTED\);/, "(5) it moves on from a clip it will not play");
  assert.ok(!/ENDED/.test(stub.slice(stub.indexOf("finish() {"), stub.indexOf("this.t = this.d;"))), "(4) it says 'ended' between two clips of a list");
});

/* ---------- where a visitor reads it ---------- */

const readme = read("README.md");
const threats = read("THREAT_MODEL.md");

check("the README says what the player is handed, what it costs, and what was not checked", () => {
  const section = readme.split("### The buttons outside the page: a car, a headset, the lock screen")[1]?.split("\n### ")[0] ?? "";
  assert.ok(section.length > 1500, "the section has gone, or been cut to a line");
  assert.match(section, /`loadPlaylist`/);
  assert.match(section, /sixty clips/);
  assert.equal(1 + WINDOW_AFTER, 60, "the README says sixty");
  assert.match(section, /`PLAYER_OWNS_QUEUE`/);
  assert.match(section, /`PICKED_PLAYS_ALONE`/);
  assert.match(section, /What a desk could not check/, "it no longer says a phone and a car were not tried");
  assert.match(section, /an address YouTube does\s+not document/);
  assert.match(section, /first fifty clips/);
  assert.equal(YOUTUBE_LIST_MAX, 50, "the README says fifty");
});

check("the README's privacy list says YouTube is told the queue ahead, and how much of it", () => {
  const privacy = readme.split("\n## Privacy")[1]?.split("\n## ")[0] ?? "";
  assert.match(privacy, /learns up to the next fifty-nine/);
  assert.equal(WINDOW_AFTER, 59, "the README says fifty-nine");
  assert.match(privacy, /clip ids, in order, nothing else/);
});

check("the threat model lists it, with its switch", () => {
  const risks = threats.split("## 12. Residual risks")[1]?.split("\n## ")[0] ?? "";
  const item = risks.split("**YouTube's player is handed the queue, not one clip.**")[1]?.split(/\n\d+\. \*\*/)[0] ?? "";
  assert.ok(item.length > 400, "the item has gone from the residual risks");
  assert.match(item, /up to sixty\s+clip ids/);
  assert.match(item, /`PLAYER_OWNS_QUEUE`/);
  assert.match(item, /YouTube does not document/);
});

console.log(`${ran - failed}/${ran} player queue tests passed`);
if (failed) process.exit(1);
