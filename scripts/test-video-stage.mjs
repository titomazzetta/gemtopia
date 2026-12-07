/**
 * Where the YouTube player sits on a phone, and what the playhead says.
 *
 *   npm run test:video-stage
 *
 * With a set open on a phone the list takes the screen and the player sits
 * behind it. That is outside YouTube's embedded-player rules and is the
 * owner's decision (client/videoStage.ts says so, and so does the README), so
 * these pin the three things that keep it a decision rather than a drift:
 *
 *   - the rule is one small function, and one constant turns it off;
 *   - everything around it is still what the rules ask for — 200 by 200, and
 *     on screen in every other view, and always on the public share page;
 *   - the README says what the app does. Flip the constant and this suite
 *     fails until the README is changed to match, in either direction.
 *
 * And the two things built with it: the player's messages reaching a phone,
 * and a bin on every row of the Whole list.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { SET_VIEW_TUCKS_VIDEO, videoButton, videoPlacement } from "../src/client/videoStage.ts";
import { currentNotice, noPreviewNotice, SKIP_NOTICE_MS } from "../src/client/playerNotice.ts";
import { describePlaybackError } from "../src/client/playbackErrors.ts";
import { describeBlockedPlay, describeStall } from "../src/client/playbackWatchdog.ts";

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

/** Every combination of the four things the rule looks at. */
const STAGES = [];
for (const setOpen of [false, true])
  for (const digging of [false, true])
    for (const asked of [false, true])
      for (const needsPress of [false, true]) STAGES.push({ setOpen, digging, asked, needsPress });

/* ---------- the rule ---------- */

check("the collection, a wantlist and search show the player, whatever else is true", () => {
  for (const stage of STAGES.filter((s) => !s.setOpen)) {
    assert.equal(videoPlacement(stage, true), "shown", JSON.stringify(stage));
  }
});

check("a set, and nothing else going on, tucks it behind the list", () => {
  assert.equal(videoPlacement({ setOpen: true, digging: false, asked: false, needsPress: false }, true), "tucked");
});

check("Dig is a listening view, even opened from inside a set", () => {
  for (const stage of STAGES.filter((s) => s.digging)) {
    assert.equal(videoPlacement(stage, true), "shown", JSON.stringify(stage));
  }
});

check("asking for the video shows it", () => {
  assert.equal(videoPlacement({ setOpen: true, digging: false, asked: true, needsPress: false }, true), "shown");
});

check("a browser that wants the player pressed gets it uncovered, asked or not", () => {
  // A covered player cannot be pressed, and pressing it is the only cure.
  assert.equal(videoPlacement({ setOpen: true, digging: false, asked: false, needsPress: true }, true), "shown");
});

check("tucked means exactly: a set open, not digging, not asked, nothing to press", () => {
  for (const stage of STAGES) {
    const expected = stage.setOpen && !stage.digging && !stage.asked && !stage.needsPress ? "tucked" : "shown";
    assert.equal(videoPlacement(stage, true), expected, JSON.stringify(stage));
  }
});

check("the constant is the only switch: off, nothing is ever tucked", () => {
  for (const stage of STAGES) assert.equal(videoPlacement(stage, false), "shown", JSON.stringify(stage));
});

check("with no second argument the rule follows the constant", () => {
  const set = { setOpen: true, digging: false, asked: false, needsPress: false };
  assert.equal(videoPlacement(set), SET_VIEW_TUCKS_VIDEO ? "tucked" : "shown");
});

check("the Video button is lit only when you asked, and says what a press will do", () => {
  const set = { setOpen: true, digging: false, asked: false, needsPress: false };
  assert.deepEqual(videoButton(set), { pressed: false, label: "Show the video" });
  assert.deepEqual(videoButton({ ...set, asked: true }), { pressed: true, label: "Hide the video" });
  // Brought forward by the app for a press: not lit, because it will go back by itself.
  assert.deepEqual(videoButton({ ...set, needsPress: true }), { pressed: false, label: "Show the video" });
});

/* ---------- what the playhead says ---------- */

check("a skipped clip is named, with the player's own reason and its error code", () => {
  const { message } = describePlaybackError(100);
  const notice = noPreviewNotice("Antimatter", message);
  assert.match(notice, /^No preview for “Antimatter”\. /);
  // The player's own sentence, less the "— skipping." it ends on: held for
  // six seconds, that has already happened (playerNotice.ts, settled).
  assert.equal(notice, "No preview for “Antimatter”. That video has been removed or made private (error 100).");
  assert.ok(message.startsWith(notice.slice("No preview for “Antimatter”. ".length, -1)), "the reason was changed on the way");
  assert.match(notice, /error 100/);
});

check("every reason the player skips for makes a notice that starts the same way", () => {
  for (const code of [2, 100, 101, 150]) {
    const failure = describePlaybackError(code);
    assert.equal(failure.permanent, true, `code ${code} no longer skips`);
    assert.match(noPreviewNotice("Shiva (Dub)", failure.message), /^No preview for “Shiva \(Dub\)”\. /);
  }
});

check("a reason that already names the track is not given the name twice", () => {
  const stall = describeStall("Antimatter", true);
  const notice = noPreviewNotice("Antimatter", stall);
  assert.equal(notice, "No preview. Antimatter wouldn't start — the YouTube upload looks unavailable.");
  assert.ok(stall.startsWith(notice.slice("No preview. ".length)), "the reason was changed on the way");
  assert.equal(notice.split("Antimatter").length - 1, 1);
});

check("no title, or no reason, still makes a sentence", () => {
  assert.equal(noPreviewNotice("", "It was removed."), "No preview. It was removed.");
  assert.equal(noPreviewNotice("   ", "It was removed."), "No preview. It was removed.");
  assert.equal(noPreviewNotice("Lucid", ""), "No preview for “Lucid”.");
  assert.equal(noPreviewNotice("", ""), "No preview.");
});

check("nothing held: the player's own message, or none", () => {
  assert.equal(currentNotice(null, null), null);
  assert.equal(currentNotice("live", null), "live");
});

check("a held notice outlasts the message it was made from", () => {
  const held = { text: "No preview for “X”. Removed.", from: "Removed." };
  // While the clip is failing, and after the next one has loaded and cleared it.
  assert.equal(currentNotice("Removed.", held), held.text);
  assert.equal(currentNotice(null, held), held.text);
});

check("a held notice gives way to different news", () => {
  const held = { text: "No preview for “X”. Removed.", from: "Removed." };
  const blocked = describeBlockedPlay();
  assert.equal(currentNotice(blocked, held), blocked);
});

check("the notice is held long enough to read and short enough to be gone", () => {
  assert.ok(SKIP_NOTICE_MS >= 4_000 && SKIP_NOTICE_MS <= 10_000, String(SKIP_NOTICE_MS));
});

/* ---------- the code around the rule ---------- */

const nowPlaying = read("src/components/NowPlaying.tsx");
const app = read("src/components/CrateApp.tsx");
const bar = read("src/components/MobileBar.tsx");
const list = read("src/components/PullList.tsx");
const hook = read("src/client/useYouTubePlayer.ts");

check("the player's box is 200px wide whatever the phone, and square", () => {
  const box = nowPlaying.match(/<div\s+inert=\{covered\}\s+className="([^"]+)"/);
  assert.ok(box, "the player's box has moved or lost `inert`");
  const classes = box[1].split(/\s+/);
  assert.ok(classes.includes("w-[200px]"), "the box is no longer 200px wide on a phone");
  assert.ok(classes.includes("aspect-square"), "the box is no longer square");
  assert.ok(classes.includes("shrink-0"), "a zero-height strip could squeeze the box");
  // A width that follows the screen is how it came to be 187px on a 360px phone.
  assert.ok(!classes.some((c) => /^w-\[.*(vw|%)/.test(c)), "the box's width follows the screen again");
});

check("tucking is CSS under one prop, undone at the desktop breakpoint", () => {
  const tucked = nowPlaying.match(/tucked \? "([^"]+)" : ""/);
  assert.ok(tucked, "the tucked classes have moved");
  const classes = tucked[1].split(/\s+/);
  for (const c of ["relative", "-z-10", "h-0"]) assert.ok(classes.includes(c), `missing ${c}`);
  for (const c of ["lg:static", "lg:z-auto", "lg:h-auto"]) assert.ok(classes.includes(c), `a desktop would tuck too: missing ${c}`);
  // Hiding the frame is the thing this is not: a hidden frame is throttled.
  assert.ok(!/hidden|invisible|opacity-0/.test(tucked[1]), "tucked now hides the frame");
  // In class lists, not in the comment that explains them.
  const behind = nowPlaying.match(/"[^"\n]*-z-10[^"\n]*"/g) ?? [];
  assert.equal(behind.length, 1, "something else in the player is behind the page");
});

check("the list that covers the player is opaque", () => {
  assert.match(app, /<main className="[^"]*\bbg-ink-950\b[^"]*">/, "`main` is transparent: the player would show through the rows");
});

check("the app asks the rule, and only the rule", () => {
  assert.match(app, /const videoTucked = videoPlacement\(videoStage\) === "tucked";/);
  assert.match(app, /tucked=\{videoTucked\}/);
  // Covered is a fact about a phone; a desktop has a column for the player.
  assert.match(app, /covered=\{!isDesktop && current !== null && videoTucked\}/);
  assert.equal(app.split("videoPlacement(").length - 1, 1, "placement is decided in two places");
});

check("the Video button exists only while the switch is on, on a phone, in a set", () => {
  const button = app.match(/\{SET_VIEW_TUCKS_VIDEO && activePlaylist && !digTarget && current && \(\s*<button[\s\S]*?<\/button>\s*\)\}/);
  assert.ok(button, "the Video button is no longer behind the switch");
  assert.match(button[0], /lg:hidden/, "the Video button shows on a desktop");
  assert.match(button[0], /aria-pressed=\{videoToggle\.pressed\}/);
  assert.match(button[0], /aria-label=\{videoToggle\.label\}/);
});

check("a visit to a set starts with its list full height", () => {
  assert.match(app, /if \(videoAskedIn !== activePlaylistId\) \{\s*setVideoAskedIn\(activePlaylistId\);\s*setVideoAsked\(false\);\s*\}/);
});

check("the player says when it needs a press, and stops saying it", () => {
  assert.equal(hook.split("setNeedsPress(true)").length - 1, 2, "the two refusals: a stalled start, and a press that did nothing");
  assert.equal(
    hook.split("setNeedsPress(false)").length - 1,
    4,
    "cleared on playing, on a new clip, on an error, and when the player moves on by itself",
  );
  assert.match(hook, /setStatus\("playing"\);\s*setError\(null\);\s*setNeedsPress\(false\);/);
  assert.match(hook, /needsPress,\s*playable,\s*load,/, "the hook no longer returns it");
});

check("a skip hands over its reason, and the app keeps it for the playhead", () => {
  // A stalled start, an error YouTube reports, and a clip its list has dropped
  // — each with which clip it was, so the message can name it.
  assert.equal(hook.split("onUnplayableRef.current(").length - 1, 3);
  assert.match(hook, /onUnplayableRef\.current\(reason, stalled\)/);
  assert.match(hook, /onUnplayableRef\.current\(failure\.message, failed\)/);
  assert.match(hook, /onUnplayableRef\.current\(GONE_REASON, request\.at\)/);
  assert.match(app, /onUnplayable: \(reason, at\) => \{[\s\S]{0,900}?noteSkip\(reason, known \? \(given\.titles\[at\] \?\? ""\) : undefined\);/);
  assert.match(app, /const playerNotice = currentNotice\(api\.error, skipNotice\);/);
});

check("the phone's bar shows the player's message, read out as it arrives", () => {
  assert.match(app, /<MobileBar[\s\S]*?notice=\{playerNotice\}/);
  const strip = bar.match(/\{notice && \(\s*<div[\s\S]*?<\/div>\s*\)\}/);
  assert.ok(strip, "the bar's notice has gone");
  assert.match(strip[0], /role="status"/);
  assert.ok(!/truncate|line-clamp/.test(strip[0]), "the notice is cut short: its last words say what to do");
  assert.match(strip[0], /min-h-\[44px\]/, "Show video is under 44px tall");
});

check("the bar offers the video only for something wrong now, and only while it is covered", () => {
  assert.match(app, /videoCovered && api\.error !== null && playerNotice === api\.error/);
  assert.match(app, /const videoCovered = !isDesktop && current !== null && \(videoTucked \|\| pullListOpen\);/);
});

check("the desktop player shows the same notice, not the raw error", () => {
  assert.match(app, /<NowPlaying[\s\S]*?notice=\{playerNotice\}/);
  assert.ok(!/api\.error/.test(nowPlaying), "the player column reads the raw error again");
});

/* ---------- the share page is not part of this ---------- */

check("the public share page never tucks its player", () => {
  for (const path of ["src/components/SharedPlayer.tsx", "src/app/s/[token]/page.tsx"]) {
    const source = read(path);
    assert.ok(!/videoStage|videoPlacement|SET_VIEW_TUCKS_VIDEO/.test(source), `${path} reads the phone's rule`);
    assert.ok(!/-z-10|\binert\b/.test(source), `${path} puts something behind the page`);
  }
});

/* ---------- the Whole list's bin ---------- */

check("every row of the Whole list has a bin named for its track, when the set can be changed", () => {
  assert.match(list, /aria-label=\{`Remove \$\{row\.title\} from this playlist`\}/);
  assert.match(list, /\{onRemove && \(!canRemove \|\| canRemove\(index\)\) && \(/);
  assert.match(app, /onRemove=\{canChangeSet \? removeFromPlaylist : undefined\}/);
});

check("on a shared set, what isn't yours shows a lock that says whose it is", () => {
  assert.match(list, /\{onRemove && canRemove && !canRemove\(index\) && \(/);
  assert.match(list, /onClick=\{\(\) => onRemoveRefused\?\.\(index\)\}/);
  assert.match(app, /canRemoveEntry\(activePlaylist\.role, activePlaylist\.entries\[index\]\?\.addedBy, username\)/);
  assert.match(app, /onRemoveRefused=\{refuseRemove\}/);
});

check("the message with Undo on it is above the Whole list, not under it", () => {
  const panel = Number(list.match(/className="fixed inset-x-0 top-0 z-(\d+) /)?.[1]);
  const lifted = Number(app.match(/\$\{pullListOpen \? "z-(\d+)" : "z-50"\}/)?.[1]);
  assert.ok(Number.isInteger(panel) && Number.isInteger(lifted), "the layers have moved");
  assert.ok(lifted > panel, `the message (z-${lifted}) is under the Whole list (z-${panel})`);
});

/* ---------- the art on a row ---------- */

check("a row's artwork is the cover Discogs sent, and nothing builds a YouTube thumbnail", () => {
  const rows = read("src/components/TrackList.tsx");
  assert.match(rows, /<img\s+src=\{item\.thumb\}/, "the row's artwork no longer comes from the record");
  const client = read("src/lib/discogs.ts");
  assert.match(client, /thumb: info\.thumb \?\? ""/, "a collection row's thumb is no longer Discogs' own");
  // The image policy still allows YouTube's thumbnail host; no code may use it.
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(new URL(`../${dir}`, import.meta.url), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(entry.name) && path !== "src/lib/csp.ts" && /ytimg|img\.youtube/.test(read(path))) {
        offenders.push(path);
      }
    }
  };
  walk("src");
  assert.deepEqual(offenders, [], "something loads an image from YouTube");
});

/* ---------- the documents say what the code does ---------- */

const readme = read("README.md");
const threats = read("THREAT_MODEL.md");

check("the README says a set covers the player exactly when the constant says so", () => {
  const says = /\*\*On a phone, with a set open, it is not\.\*\*/.test(readme);
  assert.equal(
    says,
    SET_VIEW_TUCKS_VIDEO,
    SET_VIEW_TUCKS_VIDEO
      ? "the set view covers the player and the README no longer says so"
      : "SET_VIEW_TUCKS_VIDEO is off: the README's section on the player still says a set covers it",
  );
});

check("the README names the switch, the rule it departs from, and whose decision it is", () => {
  if (!SET_VIEW_TUCKS_VIDEO) return;
  const section = readme.split("### YouTube's player, and the one place it is covered")[1]?.split("\n### ")[0] ?? "";
  assert.ok(section.length > 0, "the section has gone");
  assert.match(section, /SET_VIEW_TUCKS_VIDEO/);
  assert.match(section, /src\/client\/videoStage\.ts/);
  assert.match(section, /outside YouTube's rules/);
  assert.match(section, /no exception for a private\s+or non-commercial app/);
  assert.match(section, /the owner's decision/);
  // The two pages the rules are on, as links. Parsed and compared whole: a
  // pattern that finds a host name anywhere in a string is the shape of a
  // broken URL check, and the scanner is right to say so wherever it sees one.
  const links = [...section.matchAll(/\]\((https:[^)\s]+)\)/g)].map((m) => new URL(m[1]));
  for (const path of ["/youtube/terms/required-minimum-functionality", "/youtube/terms/developer-policies"]) {
    assert.ok(
      links.some((url) => url.host === "developers.google.com" && url.pathname === path),
      `the section no longer links YouTube's own page: ${path}`,
    );
  }
  assert.match(section, /The public page a share link opens has its own player\s+and never covers it/);
});

check("nowhere does the README still claim the player is always visible", () => {
  assert.ok(!/shown as a visible player per YouTube's terms/.test(readme));
  assert.ok(!/see the hard constraints above/.test(readme), "a pointer to a section that does not exist");
});

check("the threat model lists it as a risk taken on purpose", () => {
  if (!SET_VIEW_TUCKS_VIDEO) return;
  const risks = threats.split("## 12. Residual risks")[1]?.split("\n## ")[0] ?? "";
  assert.match(risks, /a set's list covers the YouTube player/);
  assert.match(risks, /SET_VIEW_TUCKS_VIDEO/);
});

check("the code's own comments don't claim otherwise", () => {
  assert.ok(!/cannot be hidden/.test(nowPlaying), "NowPlaying still says the video cannot be hidden");
  assert.match(hook, /client\/videoStage\.ts/, "the player hook's note on visibility no longer points at the exception");
});

console.log(`${ran - failed}/${ran} video stage tests passed`);
if (failed) process.exit(1);
