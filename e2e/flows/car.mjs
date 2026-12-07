// The buttons outside the page: a car's screen, a headset, the lock screen.
//
// They did nothing because the player was handed one clip at a time, and with
// one clip it tells the phone there is no next or previous. Now it is handed
// the queue from the clip that is wanted onwards, moves through it by itself,
// and the app follows (client/playerQueue.ts).
//
// The stand-in player (lib/yt-stub.js) misbehaves the way YouTube's real one
// was seen to, so this is where those are met: a clip it has no upload for
// and silently drops, a clip it has and will not play, a list that will not
// start, a position that lags behind a jump. What is checked throughout is the
// one thing that must never be wrong — the track the page names is the clip
// that is sounding.
import { Rig, actor, vis, waitToast, PHONE, playlistKeys } from "../lib/harness.mjs";

const SET = "Drive";
// In this order in the set. The ids are the fake Discogs' clips for them.
const TRACKS = [
  ["Antimatter", "jjjjjjjjjjj"],
  ["Mirror / ʀoʀʀiM", "iiiiiiiiiii"],
  ["Can You Feel It", "hhhhhhhhhhh"],
  ["Shiva", "aaaaaaaaaaa"],
  ["Lucid", "ggggggggggg"],
  ["Dolphin Dreams", "ddddddddddd"],
  ["Illusions", "fffffffffff"],
];
const IDS = TRACKS.map(([, id]) => id);
// Every clip on the shelf, for the collection: the set's seven and the three not in it.
const TITLE = {
  ...Object.fromEntries(TRACKS.map(([title, id]) => [id, title])),
  bbbbbbbbbbb: "Shiva (Dub)",
  ccccccccccc: "Mirror",
  eeeeeeeeeee: "Shiva (Compilation Edit)",
};
const esc = (text) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const PLAYING = 1;
const CUED = 5;

/** What the page says is playing, and what the player is doing. */
function look() {
  const stub = window.__ytStub;
  const video = [...document.querySelectorAll("div")].find((d) => d.children.length === 0 && d.textContent === "stub video");
  const column = video?.closest("aside") ?? null;
  const notice = column?.querySelector('p[role="status"]') ?? document.querySelector("[data-player-notice]");
  // "continue in YouTube" on a desktop, "+ next 4" on a phone: one link, drawn where it fits.
  const carryOn = [...document.querySelectorAll("a[data-youtube-queue]")].find((a) => a.getBoundingClientRect().height > 0);
  return {
    title: column?.querySelector("h2")?.textContent ?? null,
    // On a phone the bar at the bottom is what names the track.
    barTitle: document.querySelector('button[aria-label="Open player"] span span')?.textContent ?? null,
    clip: stub?.vid ?? null,
    state: stub?.state ?? null,
    t: stub?.t ?? null,
    list: stub?.list ?? null,
    keys: stub?.mediaKeys() ?? [],
    calls: stub?.calls.slice() ?? [],
    loads: (stub?.loads ?? []).map((l) => ({ asked: l.asked, kept: l.kept, index: l.index, cue: l.cue })),
    notice: notice ? notice.textContent : null,
    carryOn: carryOn
      ? {
          href: carryOn.getAttribute("href"),
          target: carryOn.getAttribute("target"),
          rel: carryOn.getAttribute("rel"),
          text: carryOn.textContent.replace(/\s+/g, " ").trim(),
          name: carryOn.getAttribute("aria-label"),
          // On the line that counts the queue, and no taller than it.
          line: carryOn.parentElement?.textContent.replace(/\s+/g, " ").trim() ?? "",
          height: Math.round(carryOn.getBoundingClientRect().height),
          rowHeight: Math.round(carryOn.parentElement?.getBoundingClientRect().height ?? 0),
        }
      : null,
  };
}

/** How many times the page asked the player for something that loads or moves it. */
const asks = (seen) => seen.calls.filter((c) => /^(loadVideoById|cueVideoById|loadPlaylist|cuePlaylist|playVideoAt)$/.test(c)).length;
/** The track the page names is the clip the player has, and it is playing. */
const inStep = (seen, id) => seen.clip === id && seen.title === TITLE[id] && seen.state === PLAYING;
const brief = (seen) => `page says “${seen.title}”, player has ${seen.clip} (${TITLE[seen.clip] ?? "?"}) state ${seen.state}`;

export default async function run() {
  const rig = await new Rig("car").launch();
  const owner = actor("e2e_car");

  /** A desktop page with the set open. `world` is what YouTube will not play, set before the player exists. */
  async function openSet(world = {}) {
    const { ctx } = await rig.context(owner);
    await ctx.addInitScript((w) => {
      window.__ytDead = new Set(w.dead ?? []);
      window.__ytBlocked = new Set(w.blocked ?? []);
    }, world);
    const page = await rig.page(ctx);
    await rig.open(page);
    await vis(page.getByRole("button", { name: /^playlists/i })).click();
    await vis(page.getByRole("button", { name: new RegExp(`^${esc(SET)}\\s*${TRACKS.length} tracks`) })).click();
    await page.waitForTimeout(900);
    return { ctx, page };
  }
  // A row's button is named "<side> <title> …". Not the bin or the + beside it.
  const row = (page, title) => vis(page.getByRole("button", { name: new RegExp(`^(?!Remove |Add |Tick )\\S+\\s*${esc(title)}(?!\\s*\\()`) }));
  const car = (page, action) => page.evaluate((a) => window.__ytStub.mediaKey(a), action);
  const settle = (page, ms = 700) => page.waitForTimeout(ms);

  /* ---------------- a set to drive through ---------------- */
  {
    const { ctx } = await rig.context(owner);
    const page = await rig.page(ctx);
    await rig.open(page);
    if ((await playlistKeys(owner, SET)) === null) {
      const picker = page.getByRole("dialog", { name: /Add to playlist/ });
      let first = true;
      for (const [title] of TRACKS) {
        await vis(page.getByRole("button", { name: new RegExp(`^Add to (playlist|${esc(SET)}): ${esc(title)}$`) })).click();
        if (first) {
          await picker.waitFor({ timeout: 5000 });
          const name = vis(picker.getByRole("textbox"));
          await name.fill(SET);
          await name.press("Enter");
          await waitToast(page, /Started/);
          first = false;
        } else {
          await waitToast(page, new RegExp(esc(title.slice(0, 8))));
        }
        await page.waitForTimeout(400);
      }
    }
    const built = await playlistKeys(owner, SET);
    rig.ok("a set of seven to drive through, in order", same(built?.map((k) => k.split(":")[1]), IDS), JSON.stringify(built));
    await ctx.close();
  }

  /* ---------------- the buttons, with nothing wrong ---------------- */
  {
    const { ctx, page } = await openSet();
    await row(page, "Antimatter").click();
    await settle(page, 900);
    const started = await page.evaluate(look);
    rig.ok(
      "a row in a set: the clip is tried by itself, then the player is handed it and all that follows",
      same(started.calls.filter((c) => /^(cue|load)/.test(c)), ["cueVideoById", "loadPlaylist"]) && started.loads.length === 1 && same(started.loads[0].asked, IDS),
      `${started.calls.join(" ")} · asked ${JSON.stringify(started.loads[0]?.asked)}`,
    );
    rig.ok("…started at its first clip, never part-way in", started.loads[0]?.index === 0 && started.loads[0]?.cue === false, JSON.stringify(started.loads[0]));
    rig.ok("…and it plays, named", inStep(started, IDS[0]), brief(started));
    rig.ok("the player now answers a car's next and previous", started.keys.includes("nexttrack") && started.keys.includes("previoustrack"), started.keys.join(" "));
    const base = asks(started);

    rig.ok("next, from the car: the player takes it", (await car(page, "nexttrack")) === true);
    await settle(page);
    const next = await page.evaluate(look);
    rig.ok("…and the page follows to the second track", inStep(next, IDS[1]), brief(next));
    rig.ok("…having asked the player for nothing", asks(next) === base, next.calls.slice(started.calls.length).join(" "));

    await car(page, "previoustrack");
    await settle(page);
    const back = await page.evaluate(look);
    rig.ok("previous, from the car: back to the first, followed", inStep(back, IDS[0]) && asks(back) === base, brief(back));

    await car(page, "previoustrack");
    await settle(page);
    const again = await page.evaluate(look);
    rig.ok("previous at the track that was picked starts it again, and the page stays on it", inStep(again, IDS[0]) && again.t < 1, `${brief(again)} at ${again.t}s`);

    // A clip runs out. Inside a list the player never says "ended".
    await page.evaluate(() => window.__ytStub.finish());
    await settle(page);
    const ran = await page.evaluate(look);
    rig.ok("a clip runs out: the player goes on by itself and the page follows", inStep(ran, IDS[1]) && asks(ran) === base, brief(ran));

    // The page's own buttons move inside the list the player has.
    await vis(page.getByTitle("Next (→)")).click();
    await settle(page);
    const own = await page.evaluate(look);
    rig.ok("the page's own Next: on to the third", inStep(own, IDS[2]), brief(own));
    rig.ok(
      "…by a place in the player's own list, not a new list",
      own.loads.length === 1 && same(own.calls.slice(ran.calls.length).filter((c) => c !== "pauseVideo"), ["playVideoAt"]),
      own.calls.slice(ran.calls.length).join(" "),
    );
    await row(page, "Dolphin Dreams").click();
    await settle(page);
    const far = await page.evaluate(look);
    rig.ok("a row further down the same set: the same list, another place in it", inStep(far, IDS[5]) && far.loads.length === 1, `${brief(far)} · ${far.loads.length} lists`);
    await page.keyboard.press("ArrowLeft");
    await settle(page);
    const left = await page.evaluate(look);
    rig.ok("the page's Previous: back one, in step", inStep(left, IDS[4]) && left.loads.length === 1, brief(left));

    // What follows, as a link to YouTube itself.
    rig.ok(
      "continue in YouTube: this clip and the ones after it, in order, and nothing else",
      left.carryOn?.href === `https://www.youtube.com/watch_videos?video_ids=${IDS.slice(4).join(",")}`,
      left.carryOn?.href ?? "(no link)",
    );
    rig.ok("…in a new tab, saying nothing of where it came from", left.carryOn?.target === "_blank" && /noopener/.test(left.carryOn?.rel ?? "") && /noreferrer/.test(left.carryOn?.rel ?? ""), `${left.carryOn?.target} ${left.carryOn?.rel}`);
    rig.ok("…named for what it does, and how many it takes", left.carryOn?.name === "Continue in YouTube: this clip and the next 2 clips", left.carryOn?.name ?? "");
    rig.ok(
      "…a few words on the line that counts the queue, not a button of its own",
      /^5 \/ 7 in queue\s*·?\s*continue in YouTube$/.test(left.carryOn?.line ?? "") && (left.carryOn?.rowHeight ?? 99) <= 20,
      `“${left.carryOn?.line}” · ${left.carryOn?.rowHeight}px tall`,
    );

    // The last clip of the list: nothing follows, so no list to open.
    await row(page, "Illusions").click();
    await settle(page);
    const last = await page.evaluate(look);
    rig.ok("on the last track there is nothing to carry on with: no link", inStep(last, IDS[6]) && last.carryOn === null, `${brief(last)} · ${last.carryOn?.href ?? "no link"}`);
    // After the last clip the player does say "ended". Repeat is on by default.
    await page.evaluate(() => window.__ytStub.finish());
    await settle(page, 900);
    const round = await page.evaluate(look);
    rig.ok("after the last clip, with Repeat on, the set starts over — in the list the player has", inStep(round, IDS[0]) && round.loads.length === 1, `${brief(round)} · ${round.loads.length} lists`);
    await vis(page.getByTitle("Repeat queue (R)")).click();
    await row(page, "Illusions").click();
    await settle(page);
    await page.evaluate(() => window.__ytStub.finish());
    await settle(page, 900);
    const ended = await page.evaluate(look);
    rig.ok("…and with Repeat off it stops there, still named", ended.state === 0 && ended.clip === IDS[6] && ended.title === TITLE[IDS[6]], brief(ended));

    // A row before the list's first clip: a new list, begun there.
    const { ctx: ctx2, page: page2 } = await openSet();
    await row(page2, "Shiva").click();
    await settle(page2, 900);
    const mid = await page2.evaluate(look);
    rig.ok("picked part-way down a set: the list is from that track on", inStep(mid, IDS[3]) && same(mid.loads[0]?.asked, IDS.slice(3)) && mid.loads[0]?.index === 0, `${brief(mid)} · ${JSON.stringify(mid.loads[0])}`);
    await row(page2, "Antimatter").click();
    await settle(page2, 900);
    const earlier = await page2.evaluate(look);
    rig.ok(
      "a track before that: a new list from it, again started at its first clip",
      inStep(earlier, IDS[0]) && earlier.loads.length === 2 && same(earlier.loads[1].asked, IDS) && earlier.loads[1].index === 0,
      `${brief(earlier)} · ${JSON.stringify(earlier.loads[1])}`,
    );
    rig.ok("no page errors", page.errors.length === 0 && page2.errors.length === 0, [...page.errors, ...page2.errors].join(" | "));
    await rig.shot(page, "car-in-step");
    await ctx.close();
    await ctx2.close();
  }

  /* ---------------- a clip YouTube has no upload for ---------------- */
  {
    // The third track's clip has gone. YouTube's player drops it from the list
    // without a word, and counts its places in what is left.
    const { ctx, page } = await openSet({ dead: [IDS[2]] });
    await row(page, "Antimatter").click();
    await settle(page, 900);
    const started = await page.evaluate(look);
    const kept = IDS.filter((id) => id !== IDS[2]);
    rig.ok("the player's list is the set without the clip YouTube does not have", same(started.list, kept) && inStep(started, IDS[0]), JSON.stringify(started.list));
    rig.ok("continue in YouTube leaves it out too: one clip YouTube lacks would cost the whole list", started.carryOn?.href === `https://www.youtube.com/watch_videos?video_ids=${kept.join(",")}`, started.carryOn?.href ?? "(no link)");

    await car(page, "nexttrack");
    await settle(page);
    await car(page, "nexttrack");
    await settle(page);
    const over = await page.evaluate(look);
    rig.ok("two presses of next from the car: the second lands on the fourth track, and the page says the fourth", inStep(over, IDS[3]), brief(over));
    rig.ok(
      "…and says which track it went over, and why",
      /^No preview for “Can You Feel It”\. YouTube has no upload it will play for this one any more/.test(over.notice ?? ""),
      over.notice ?? "(no notice)",
    );

    // The page's own Next and a tap on the row itself meet the same gap.
    await car(page, "previoustrack");
    await settle(page);
    const second = await page.evaluate(look);
    rig.ok("previous from the car goes back over the gap to the second", inStep(second, IDS[1]), brief(second));
    await page.waitForTimeout(6200);
    await vis(page.getByTitle("Next (→)")).click();
    await settle(page);
    const stepped = await page.evaluate(look);
    rig.ok(
      "the page's own Next onto the missing clip: straight to the one after, named, with the reason",
      inStep(stepped, IDS[3]) && /^No preview for “Can You Feel It”\./.test(stepped.notice ?? "") && stepped.loads.length === 1,
      `${brief(stepped)} · ${stepped.notice ?? "(no notice)"}`,
    );
    await row(page, "Antimatter").click();
    await settle(page);
    await page.waitForTimeout(6200);
    await row(page, "Can You Feel It").click();
    await settle(page);
    const tapped = await page.evaluate(look);
    rig.ok(
      "the missing track tapped: the next one plays under its own name, never the missing one's",
      inStep(tapped, IDS[3]) && /^No preview for “Can You Feel It”\./.test(tapped.notice ?? ""),
      `${brief(tapped)} · ${tapped.notice ?? "(no notice)"}`,
    );
    rig.ok("no page errors", page.errors.length === 0, page.errors.join(" | "));
    await rig.shot(page, "car-missing-clip");
    await ctx.close();
  }

  /* ---------------- a clip YouTube has and will not play here ---------------- */
  {
    // The second track's owner does not allow it outside YouTube. The player
    // keeps it in the list, and when it gets there it stops and stays.
    const { ctx, page } = await openSet({ blocked: [IDS[1]] });
    await row(page, "Antimatter").click();
    await settle(page, 900);
    const started = await page.evaluate(look);
    rig.ok("a clip that may not be played here is still in the player's list", same(started.list, IDS) && inStep(started, IDS[0]), JSON.stringify(started.list));

    await car(page, "nexttrack");
    await page.waitForTimeout(350);
    const stopped = await page.evaluate(look);
    rig.ok(
      "next from the car lands on it: the page names that track, with YouTube's reason",
      stopped.title === TITLE[IDS[1]] && /^No preview for “Mirror \/ ʀoʀʀiM”\. The uploader doesn't allow this one to play outside YouTube \(error 101\)/.test(stopped.notice ?? ""),
      `${brief(stopped)} · ${stopped.notice ?? "(no notice)"}`,
    );
    await page.waitForTimeout(1900);
    const moved = await page.evaluate(look);
    rig.ok("…and moves on by itself to the third — once, not twice", inStep(moved, IDS[2]), brief(moved));
    rig.ok("…by a place in the list the player already has", moved.loads.length === 1, `${moved.loads.length} lists`);

    // The clip before it runs out into it.
    await row(page, "Antimatter").click();
    await settle(page);
    await page.waitForTimeout(6200);
    await page.evaluate(() => window.__ytStub.finish());
    await page.waitForTimeout(2400);
    const ranInto = await page.evaluate(look);
    rig.ok("a clip that runs out into it: the same — named, skipped once", inStep(ranInto, IDS[2]) && /Mirror \/ ʀoʀʀiM/.test(ranInto.notice ?? ""), `${brief(ranInto)} · ${ranInto.notice ?? "(no notice)"}`);
    await ctx.close();

    // Picked first: a list that began with it would do nothing and say nothing.
    const { ctx: ctx2, page: page2 } = await openSet({ blocked: [IDS[1]] });
    await row(page2, "Mirror / ʀoʀʀiM").click();
    await page2.waitForTimeout(450);
    const tried = await page2.evaluate(look);
    rig.ok(
      "picked first: it is tried by itself, fails with its reason, and no list is handed over for it",
      tried.loads.length === 0 && same(tried.calls.filter((c) => /^(cue|load)/.test(c)), ["cueVideoById"]) && /^No preview for “Mirror \/ ʀoʀʀiM”\. The uploader doesn't allow this one to play outside YouTube \(error 101\)/.test(tried.notice ?? ""),
      `${tried.calls.join(" ")} · ${tried.notice ?? "(no notice)"}`,
    );
    await page2.waitForTimeout(1900);
    const onward = await page2.evaluate(look);
    rig.ok("…then the next track, handed over with what follows it", inStep(onward, IDS[2]) && onward.loads.length === 1 && same(onward.loads[0].asked, IDS.slice(2)), `${brief(onward)} · ${JSON.stringify(onward.loads[0]?.asked)}`);
    rig.ok("…so the car's buttons work from the first track that plays", onward.keys.includes("nexttrack"), onward.keys.join(" "));
    rig.ok("no page errors", page.errors.length === 0 && page2.errors.length === 0, [...page.errors, ...page2.errors].join(" | "));
    await rig.shot(page2, "car-blocked-clip");
    await ctx2.close();
  }

  /* ---------------- after a reload ---------------- */
  {
    const { ctx, page } = await openSet({ dead: [IDS[2]] });
    await row(page, "Mirror / ʀoʀʀiM").click();
    await page.waitForTimeout(3200);
    const before = await page.evaluate(look);
    await page.reload({ waitUntil: "networkidle" }).catch(() => {});
    await vis(page.getByText("Bar A Thym")).waitFor({ timeout: 20_000 }).catch(() => {});
    await page.waitForTimeout(1800);
    const cued = await page.evaluate(look);
    rig.ok("after a reload the same clip is cued where it was, and nothing plays", cued.clip === IDS[1] && cued.state === CUED && cued.title === TITLE[IDS[1]] && cued.t >= 2 && cued.t <= before.t + 1, `${brief(cued)} at ${cued.t}s (was ${before.t}s)`);
    rig.ok(
      "…with its list already in place, so the first press of next needs no tap in the page",
      same(cued.calls, ["cueVideoById", "cuePlaylist"]) && cued.loads.length === 1 && cued.loads[0].cue === true && cued.loads[0].index === 0 && same(cued.loads[0].asked, IDS.slice(1)) && cued.keys.includes("nexttrack"),
      `${cued.calls.join(" ")} · ${JSON.stringify(cued.loads[0])}`,
    );
    await vis(page.getByTitle("Play / pause (Space)")).click();
    await settle(page, 900);
    const resumed = await page.evaluate(look);
    rig.ok("play: it carries on from there", inStep(resumed, IDS[1]) && resumed.t >= 2, `${brief(resumed)} at ${resumed.t}s`);
    await car(page, "nexttrack");
    await settle(page);
    const onward = await page.evaluate(look);
    rig.ok("…and next from the car goes over the missing clip to the fourth, named", inStep(onward, IDS[3]), brief(onward));
    rig.ok("no page errors", page.errors.length === 0, page.errors.join(" | "));
    await ctx.close();
  }

  /* ---------------- picking, on a phone ---------------- */
  {
    // A row in the collection is a track being picked: it starts by itself, at
    // once, and its stretch goes over with the track after it.
    const { ctx } = await rig.context(owner, { viewport: PHONE });
    const page = await rig.page(ctx);
    await rig.open(page);
    await page.waitForTimeout(2800);
    await vis(page.getByRole("button", { name: /^B1\s*Antimatter/ })).tap();
    await settle(page, 900);
    const picked = await page.evaluate(look);
    rig.ok(
      "phone: a track picked from the collection starts by itself — one call, no list to wait for",
      picked.clip === IDS[0] && picked.state === PLAYING && same(picked.calls.filter((c) => /^(cue|load|playVideoAt)/.test(c)), ["loadVideoById"]) && picked.loads.length === 0,
      `${picked.clip} · ${picked.calls.join(" ")}`,
    );
    rig.ok("phone: the bar names the track that is playing", picked.barTitle === TITLE[IDS[0]], `bar says “${picked.barTitle}”`);
    rig.ok("…and by itself it has no next for a lock screen to press", !picked.keys.includes("nexttrack"), picked.keys.join(" "));

    // It runs out. What the queue moves on to is handed over.
    await page.evaluate(() => window.__ytStub.finish());
    await settle(page, 1100);
    const moved = await page.evaluate(look);
    rig.ok(
      "phone: when it ends, the next track goes to the player with what follows it",
      moved.state === PLAYING && moved.clip !== IDS[0] && moved.loads.length === 1 && moved.loads[0].index === 0 && moved.loads[0].asked[0] === moved.clip && moved.loads[0].asked.length > 1,
      `${moved.clip} · ${JSON.stringify(moved.loads[0])}`,
    );
    rig.ok("…the bar names it", moved.barTitle === TITLE[moved.clip], `bar says “${moved.barTitle}”, that clip is “${TITLE[moved.clip] ?? "?"}”`);
    rig.ok("…and from here the lock screen's next works", moved.keys.includes("nexttrack"), moved.keys.join(" "));

    // The player sheet: the list to YouTube shares the row "Open on YouTube"
    // already had, rather than adding one.
    await vis(page.getByRole("button", { name: "Open player" })).tap();
    await page.waitForTimeout(700);
    const sheet = await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"]');
      // By host, compared whole: a pattern would also match youtube.com.example.net.
      const links = [...(dialog?.querySelectorAll("a") ?? [])].filter((a) => a.hostname === "www.youtube.com");
      return links.map((a) => {
        const b = a.getBoundingClientRect();
        return { text: a.textContent.replace(/\s+/g, " ").trim(), href: a.getAttribute("href"), queue: a.hasAttribute("data-youtube-queue"), top: Math.round(b.top), h: Math.round(b.height), w: Math.round(b.width) };
      });
    });
    const single = sheet.find((l) => !l.queue);
    const list = sheet.find((l) => l.queue);
    const after = (moved.list?.length ?? 0) - 1;
    rig.ok(
      "phone sheet: “+ next” sits beside Open on YouTube, in the same row, and is as tall",
      sheet.length === 2 && single?.text === "Open on YouTube" && list?.text === `+ next ${after}` && single.top === list.top && single.h === list.h && list.w < single.w,
      JSON.stringify(sheet),
    );
    rig.ok(
      "…and opens this clip with what follows, the way the player has them",
      list?.href === `https://www.youtube.com/watch_videos?video_ids=${(moved.list ?? []).join(",")}`,
      list?.href ?? "(no link)",
    );
    await vis(page.getByRole("button", { name: "Done" })).tap();
    await page.waitForTimeout(400);

    const follows = moved.list?.[1];
    await car(page, "nexttrack");
    await settle(page);
    const next = await page.evaluate(look);
    rig.ok(
      "phone: next from the lock screen moves the player on, and the bar names the new track",
      follows !== undefined && next.clip === follows && next.state === PLAYING && next.barTitle === TITLE[follows],
      `${moved.clip} → ${next.clip}; bar says “${next.barTitle}”, that clip is “${TITLE[next.clip] ?? "?"}”`,
    );

    // Picked again, further down: a place in the list the player now has.
    // (One whose title no other row starts with.)
    const later = (await page.evaluate(look)).list?.slice(2).find((id) => ["ggggggggggg", "ddddddddddd", "fffffffffff"].includes(id));
    if (later) {
      await vis(page.getByRole("button", { name: new RegExp(`^(?!Remove |Add |Tick )\\S+\\s*${esc(TITLE[later])}(?!\\s*\\()`) })).tap();
      await settle(page);
      const again = await page.evaluate(look);
      rig.ok("phone: a track picked from further down the list the player has: a place in it, the list kept", again.clip === later && again.state === PLAYING && again.loads.length === 1 && again.barTitle === TITLE[later], `${again.clip} · ${again.loads.length} lists · bar “${again.barTitle}”`);
    } else {
      rig.ok("phone: a track picked from further down the list the player has: a place in it, the list kept", false, "the list was too short to try");
    }
    rig.ok("phone: nothing sideways", !(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)));
    rig.ok("phone: no page errors", page.errors.length === 0, page.errors.join(" | "));
    await ctx.close();
  }

  return rig.done();
}
