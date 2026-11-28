// Where the player sits on a phone (client/videoStage.ts): on screen while you
// listen, behind the list while you work on a set, forward again when asked or
// when a browser wants it pressed — and what the bar says when a clip can't be
// heard. Then the Whole list's bin, with its Undo above the list.
import { Rig, actor, vis, waitToast, PHONE, playlistKeys } from "../lib/harness.mjs";

const SET = "Night three";
const TRACKS = ["Antimatter", "Mirror / ʀoʀʀiM", "Can You Feel It", "Shiva", "Lucid"];
const esc = (text) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** The player, the list and the bar, measured where they are drawn. */
function probe() {
  const rect = (el) => {
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) };
  };
  const player = [...document.querySelectorAll("div")].find((d) => d.children.length === 0 && d.textContent === "stub video");
  const lists = [...document.querySelectorAll("main .overflow-y-auto")].filter((e) => e.getBoundingClientRect().height > 0);
  const list = lists.sort((a, b) => b.getBoundingClientRect().height - a.getBoundingClientRect().height)[0] ?? null;
  const row = list?.querySelector("li[data-index]") ?? null;
  // How much of the player has something of ours drawn on top of it.
  let covered = null;
  let onScreen = null;
  if (player) {
    const b = player.getBoundingClientRect();
    onScreen = b.top >= 0 && b.left >= 0 && b.bottom <= innerHeight && b.right <= innerWidth;
    let hits = 0;
    for (let i = 1; i <= 5; i += 1) {
      for (let j = 1; j <= 5; j += 1) {
        const el = document.elementFromPoint(b.left + (b.width * i) / 6, b.top + (b.height * j) / 6);
        if (el !== player && !player.contains(el)) hits += 1;
      }
    }
    covered = hits * 4;
  }
  const notice = document.querySelector("[data-player-notice]");
  return {
    player: rect(player),
    onScreen,
    covered,
    inert: player ? player.closest("[inert]") !== null : null,
    list: rect(list),
    fits: list && row ? Math.floor(list.getBoundingClientRect().height / row.getBoundingClientRect().height) : null,
    clip: window.__ytStub?.vid ?? null,
    state: window.__ytStub?.state ?? null,
    notice: notice ? notice.textContent : null,
    sideways: document.documentElement.scrollWidth > innerWidth + 1,
  };
}

/** The browser refuses to start the player from the page's own controls. */
async function refusePlay(page) {
  await vis(page.getByRole("button", { name: "Pause", exact: true })).tap();
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    const player = window.__ytStub;
    player.__play = player.playVideo;
    player.playVideo = () => {};
    player.state = 5; // cued: exactly where it was before the press
  });
  await vis(page.getByRole("button", { name: "Play", exact: true })).tap();
  // Two confirmations of 1.2s each before the app concludes anything.
  await page.waitForTimeout(3200);
}

/** A press on the player itself: it plays. */
async function pressPlayer(page) {
  await page.evaluate(() => {
    const player = window.__ytStub;
    player.playVideo = player.__play;
    player.set(1);
  });
  await page.waitForTimeout(600);
}

export default async function run() {
  const rig = await new Rig("phone").launch();
  const owner = actor("e2e_phone");
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  /* ---------------- a set to work on, made on a desktop ---------------- */
  {
    const { ctx } = await rig.context(owner);
    const page = await rig.page(ctx);
    await rig.open(page);
    if ((await playlistKeys(owner, SET)) === null) {
      const picker = page.getByRole("dialog", { name: /Add to playlist/ });
      let first = true;
      for (const title of TRACKS) {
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
    rig.ok("a set of five to work on", built?.length === 5, JSON.stringify(built));

    // A desktop has a column for the player: opening the set moves nothing.
    await vis(page.getByRole("button", { name: /^B1\s*Antimatter/ })).click();
    await page.waitForTimeout(800);
    const before = await page.evaluate(probe);
    await vis(page.getByRole("button", { name: /^playlists/i })).click();
    await vis(page.getByRole("button", { name: new RegExp(`^${esc(SET)}\\s*5 tracks`) })).click();
    await page.waitForTimeout(900);
    const inSet = await page.evaluate(probe);
    // Same column, same size. Not the same `y` to the pixel: the thin line the
    // sync draws under the header while it runs comes and goes above it.
    rig.ok(
      "desktop: with a set open the player is where it was, uncovered",
      inSet.player.x === before.player.x &&
        inSet.player.w === before.player.w &&
        inSet.player.h === before.player.h &&
        Math.abs(inSet.player.y - before.player.y) <= 4 &&
        inSet.covered === 0 &&
        inSet.inert === false &&
        inSet.player.w >= 200,
      `${JSON.stringify(before.player)} → ${JSON.stringify(inSet.player)} covered ${inSet.covered}%`,
    );
    rig.ok("desktop: no Video button", (await page.getByRole("button", { name: /^(Show|Hide) the video$/ }).locator("visible=true").count()) === 0);
    rig.ok("desktop: no page errors", page.errors.length === 0, page.errors.join(" | "));
    await ctx.close();
  }

  /* ---------------- a narrow phone: the player is still 200 by 200 ---------------- */
  {
    const { ctx } = await rig.context(owner, { viewport: { ...PHONE, width: 360, height: 740 } });
    const page = await rig.page(ctx);
    await rig.open(page, { until: null });
    await page.locator("main li[data-index]").first().waitFor({ timeout: 20_000 });
    await page.waitForTimeout(2500);
    await vis(page.getByRole("button", { name: /^B1\s*Antimatter/ })).tap();
    await page.waitForTimeout(900);
    const narrow = await page.evaluate(probe);
    rig.ok(
      "360px wide: the player is 200 by 200, on screen and uncovered",
      narrow.player?.w === 200 && narrow.player?.h === 200 && narrow.onScreen === true && narrow.covered === 0,
      JSON.stringify(narrow.player),
    );
    rig.ok("360px wide: nothing sideways", !narrow.sideways);
    await ctx.close();
  }

  /* ---------------- the phone ---------------- */
  {
    const { ctx } = await rig.context(owner, { viewport: PHONE });
    const page = await rig.page(ctx);
    await rig.open(page);
    await page.waitForTimeout(2800);
    const video = (name) => page.getByRole("button", { name, exact: true });
    const openSource = async () => {
      await vis(page.locator("main button").filter({ hasText: /▼/ })).tap();
      await page.waitForTimeout(700);
    };

    // Listening: the collection. The player is on screen.
    await vis(page.getByRole("button", { name: /^B1\s*Antimatter/ })).tap();
    await page.waitForTimeout(900);
    const listening = await page.evaluate(probe);
    rig.ok(
      "collection: the player is 200 by 200, on screen, with nothing of ours over it",
      listening.player?.w === 200 && listening.player?.h === 200 && listening.onScreen === true && listening.covered === 0 && listening.inert === false,
      `${JSON.stringify(listening.player)} covered ${listening.covered}%`,
    );
    rig.ok("collection: no Video button — there is nothing to bring forward", (await video("Show the video").count()) === 0);

    // Working on a set: the list has the screen.
    await openSource();
    await vis(page.getByText(SET, { exact: true })).tap();
    await page.waitForTimeout(1200);
    const working = await page.evaluate(probe);
    rig.ok(
      "a set: the list takes the height the player had",
      working.list.h >= listening.list.h + 200 && working.fits >= 10,
      `list ${listening.list.h}px → ${working.list.h}px, ${working.fits} rows fit`,
    );
    rig.ok(
      "…and the player is behind it: same clip, still playing, still 200 by 200 inside the screen",
      working.clip === listening.clip && working.state === 1 && working.player?.w === 200 && working.player?.h === 200 && working.onScreen === true && working.covered === 100,
      `${working.clip} state ${working.state} ${JSON.stringify(working.player)} covered ${working.covered}%`,
    );
    rig.ok("…and out of reach of a keyboard or a screen reader while it is", working.inert === true);
    await rig.shot(page, "set-list-has-the-screen");

    // A row plays from here without bringing it forward.
    await vis(page.getByRole("button", { name: /Can You Feel It/ })).tap();
    await page.waitForTimeout(900);
    const auditioning = await page.evaluate(probe);
    rig.ok("a row tapped in the set plays, and the list keeps the screen", auditioning.clip !== working.clip && auditioning.state === 1 && auditioning.covered === 100, `${auditioning.clip} covered ${auditioning.covered}%`);

    // The Video button.
    const show = vis(video("Show the video"));
    rig.ok("the Video button is there, not pressed", (await show.getAttribute("aria-pressed")) === "false");
    await show.tap();
    await page.waitForTimeout(500);
    const asked = await page.evaluate(probe);
    rig.ok(
      "Video: the player comes forward, uncovered, and the same clip goes on playing",
      asked.covered === 0 && asked.inert === false && asked.clip === auditioning.clip && asked.state === 1 && (await vis(video("Hide the video")).getAttribute("aria-pressed")) === "true",
      `covered ${asked.covered}% ${asked.clip}`,
    );
    await rig.shot(page, "set-video-forward");

    // The ask is for this visit: the collection and back starts tucked again.
    await openSource();
    await vis(page.getByRole("button", { name: "Your collection", exact: true })).tap();
    await page.waitForTimeout(1200);
    const back = await page.evaluate(probe);
    rig.ok("back in the collection the player is on screen", back.covered === 0 && back.onScreen === true, `covered ${back.covered}%`);
    await openSource();
    await vis(page.getByText(SET, { exact: true })).tap();
    await page.waitForTimeout(1200);
    const again = await page.evaluate(probe);
    rig.ok(
      "opening the set again starts with its list full height, and Video not pressed",
      again.covered === 100 && again.fits >= 10 && (await vis(video("Show the video")).getAttribute("aria-pressed")) === "false",
      `covered ${again.covered}% fits ${again.fits}`,
    );

    // A browser that will not start the player from the page.
    await refusePlay(page);
    const refused = await page.evaluate(probe);
    rig.ok(
      "a refused start brings the player forward by itself, so it can be pressed",
      refused.covered === 0 && refused.inert === false,
      `covered ${refused.covered}%`,
    );
    rig.ok("…the bar says to press it", /Press play on the video itself/.test(refused.notice ?? ""), refused.notice ?? "(no notice)");
    rig.ok("…and Video is not lit: nobody asked", (await vis(video("Show the video")).getAttribute("aria-pressed")) === "false");
    await rig.shot(page, "set-needs-a-press");
    await pressPlayer(page);
    const cured = await page.evaluate(probe);
    rig.ok("pressed: it plays, the message goes, and the list has the screen back", cured.state === 1 && cured.notice === null && cured.covered === 100, `state ${cured.state} covered ${cured.covered}% ${cured.notice ?? ""}`);

    // A clip YouTube will not play.
    const dead = cured.clip;
    await page.evaluate(() => window.__ytStub.opts.events.onError({ data: 100 }));
    await page.waitForTimeout(350);
    const failing = await page.evaluate(probe);
    rig.ok(
      "a removed clip: the bar names the track and gives YouTube's reason",
      /^No preview for “[^”]+”\. That video has been removed or made private \(error 100\)/.test(failing.notice ?? ""),
      failing.notice ?? "(no notice)",
    );
    rig.ok("…with no Show video on it: there is nothing left to look at", (await page.getByRole("button", { name: "Show video", exact: true }).count()) === 0);
    await rig.shot(page, "set-no-preview");
    await page.waitForTimeout(1700);
    const skipped = await page.evaluate(probe);
    rig.ok(
      "…it is still there after the skip, with the next clip already playing",
      skipped.clip !== dead && skipped.state === 1 && skipped.notice === failing.notice,
      `${dead} → ${skipped.clip} · ${skipped.notice ?? "(gone)"}`,
    );
    await page.waitForTimeout(5200);
    const quiet = await page.evaluate(probe);
    rig.ok("…and gone by itself a few seconds on", quiet.notice === null, quiet.notice ?? "");

    // The Whole list: as it was, and a bin on every row.
    await vis(page.getByRole("button", { name: /Whole list/ })).tap();
    await page.waitForTimeout(800);
    const dialog = page.getByRole("dialog", { name: /Whole list/ });
    const panel = await dialog.boundingBox();
    const bar = await page.evaluate(() => Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--mobile-bar-h")));
    rig.ok("Whole list: from the top of the screen to the player bar, as before", panel?.y === 0 && Math.abs(panel.height + bar - PHONE.height) <= 1, `${JSON.stringify(panel)} bar ${bar}`);
    const bins = dialog.getByRole("button", { name: /^Remove .+ from this playlist$/ });
    const binBox = await vis(bins).boundingBox();
    rig.ok("Whole list: a bin on every row, 40px wide and the height of the row", (await bins.count()) === 5 && binBox !== null && binBox.width >= 40 && binBox.height >= 44, `${await bins.count()} bins · ${JSON.stringify(binBox)}`);
    const before = await playlistKeys(owner, SET);
    await vis(dialog.getByRole("button", { name: /^Remove Lucid from this playlist$/ })).tap();
    const took = await waitToast(page, /Took/);
    await page.waitForTimeout(300);
    const after = await playlistKeys(owner, SET);
    rig.ok("a bin takes that track out and says which", /Took “Lucid” out of Night three/.test(took) && after?.length === 4 && same(after, before.slice(0, 4)), `${took} · ${JSON.stringify(after)}`);
    const undo = vis(page.getByRole("button", { name: "Undo", exact: true }));
    const undoBox = await undo.boundingBox();
    const reachable = await page.evaluate(() => {
      const button = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Undo");
      if (!button) return false;
      const b = button.getBoundingClientRect();
      const el = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      return el === button || button.contains(el);
    });
    rig.ok("…the message is above the list, with Undo at thumb size", reachable && undoBox !== null && undoBox.height >= 44, `${JSON.stringify(undoBox)} on top: ${reachable}`);
    await rig.shot(page, "whole-list-removed");
    await undo.tap();
    await waitToast(page, /Put/);
    await page.waitForTimeout(500);
    rig.ok("…and Undo puts it back where it stood, with the list still open", same(await playlistKeys(owner, SET), before) && (await dialog.count()) === 1, JSON.stringify(await playlistKeys(owner, SET)));

    // Refused inside the Whole list: the bar is the way to the player.
    await refusePlay(page);
    const showVideo = page.getByRole("button", { name: "Show video", exact: true });
    const offered = (await showVideo.count()) === 1 ? await vis(showVideo).boundingBox() : null;
    rig.ok("Whole list: a refused start puts Show video on the bar, 44px tall", offered !== null && offered.height >= 44, JSON.stringify(offered));
    await vis(showVideo).tap();
    await page.waitForTimeout(600);
    const shown = await page.evaluate(probe);
    rig.ok("…which closes the list and uncovers the player", (await dialog.count()) === 0 && shown.covered === 0 && shown.onScreen === true, `dialogs ${await dialog.count()} covered ${shown.covered}%`);
    await pressPlayer(page);

    rig.ok("phone: nothing sideways", !(await page.evaluate(probe)).sideways);
    rig.ok("phone: no page errors", page.errors.length === 0, page.errors.join(" | "));
    await ctx.close();
  }

  return rig.done();
}
