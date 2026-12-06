// A stand-in for https://www.youtube.com/iframe_api so the test browser can
// reach the "playing" state: the same API surface the app uses, no network.
// Served by the harness in place of the real script (see harness.mjs).
//
// It behaves the way YouTube's real embedded player was seen to behave when it
// was driven by hand on 2026-12-05 and 2026-12-06 (src/client/playerQueue.ts
// has the account, numbered; the numbers here are the same ones):
//
//   1. a list loses the clips YouTube has no upload for, and positions are
//      then counted in what is left. The list is there as given the moment it
//      is asked for; the clips go as it starts, just before "unstarted". A
//      clip that exists but may not be played here is kept;
//   2. a position past the end plays the first clip and says the last;
//   3. the clip's address is right from "buffering" on. The position is not:
//      after a jump to a numbered clip it reads the old one until the new one
//      plays, or fails;
//   4. between two clips of a list there is no "ended", only after the last.
//      Next at the last clip and previous at the first start that clip again;
//   5. on a clip it will not play it reports error 150 and stays there;
//   6. a list whose first clip it will not play, or with no clip it has, does
//      nothing at all: no state, no error, whatever was playing carries on,
//      and from then on asking for another clip of the list only moves the
//      counter. Asking for one clip by itself gets it out of that;
//   7. repeats are kept;
//
//   and: a load pauses what was playing, then unstarted, buffering, playing —
//   from an error there is no pause and no unstarted. One clip loaded by
//   itself has no next or previous. Cueing a clip it will not play reports the
//   error at once.
//
// `window.__ytDead` holds the ids YouTube "has no upload for";
// `window.__ytBlocked` the ids that exist and may not be played here. Either
// can be a Set or an array.
// `window.__ytStub` is the player. Besides the real API it has what a test
// needs to play the outside world: `finish()` for a clip running out, and
// `mediaKey(action)` for a button on a car or a lock screen; and `calls`, the
// name of every call the page made, in order.
(() => {
  const PS = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };
  const videoId = (id) => (typeof id === "object" && id ? id.videoId : id);
  const startAt = (id, start) => (typeof id === "object" && id && id.startSeconds ? id.startSeconds : start || 0);
  const among = (set, id) => {
    if (!set) return false;
    return typeof set.has === "function" ? set.has(id) : Array.from(set).includes(id);
  };
  const dead = (id) => among(window.__ytDead, id);
  const blocked = (id) => among(window.__ytBlocked, id);
  const unplayable = (id) => dead(id) || blocked(id);

  // How long the pretend network and the pretend buffer take, in ms.
  const NETWORK = 25;
  const BUFFER = 15;
  const START = 40;

  class Player {
    constructor(el, opts) {
      this.opts = opts || {};
      this.state = PS.UNSTARTED;
      this.t = 0;
      this.d = 0;
      this.vol = 80;
      this.iv = null;
      this.vid = null; // what is loaded (getVideoData)
      this.addr = null; // what the address says is loaded (getVideoUrl): ahead of `vid`
      this.list = null;
      this.index = -1;
      this.stuck = false; // (6)
      this.failed = false; // sitting on a clip's error (5)
      this.run = 0;
      this.loads = [];
      this.calls = [];
      window.__ytStub = this;
      const host = typeof el === "string" ? document.getElementById(el) : el;
      if (host) {
        const div = document.createElement("div");
        div.style.cssText =
          "width:100%;height:100%;background:linear-gradient(135deg,#1b2a1f,#050806);color:#6f8a78;display:grid;place-items:center;font:12px monospace";
        div.textContent = "stub video";
        host.appendChild(div);
      }
      setTimeout(() => {
        // A player made with a clip in its options has that clip cued when it is ready.
        const first = this.opts.videoId;
        if (typeof first === "string" && !unplayable(first)) {
          this.vid = first;
          this.addr = first;
          this.d = 312;
          this.state = PS.CUED;
        }
        this.opts.events?.onReady?.({ target: this });
      }, 30);
    }
    // A state is reported when it changes, as the real player's are.
    set(state) {
      if (state === this.state) return;
      this.state = state;
      this.opts.events?.onStateChange?.({ data: state, target: this });
    }
    tick() {
      clearInterval(this.iv);
      this.iv = setInterval(() => {
        if (this.state === PS.PLAYING) this.t = Math.min(this.d, this.t + 0.25);
      }, 250);
    }
    later(ms, run, fn) {
      setTimeout(() => run === this.run && fn(), ms);
    }

    /* ---- what every kind of load comes down to ---- */

    // Leave the clip that is on: a pause if it was sounding, then unstarted.
    // From an error there is neither.
    leave() {
      if (this.failed) {
        this.failed = false;
        return;
      }
      if (this.state === PS.PLAYING || this.state === PS.BUFFERING) this.set(PS.PAUSED);
      this.set(PS.UNSTARTED);
    }
    // Bring one clip up. `to` is the position it will have, set when it plays
    // or fails; `how` is whether it should play or only be cued.
    bring(id, { start = 0, to = null, cue = false } = {}) {
      const run = (this.run += 1);
      this.leave();
      this.arrive(run, id, { start, to, cue });
    }
    // The part after the old clip has been left.
    arrive(run, id, { start = 0, to = null, cue = false } = {}) {
      const land = () => {
        if (to !== null) this.index = to;
      };
      if (unplayable(id)) {
        this.later(BUFFER, run, () => {
          this.addr = id;
          this.set(PS.BUFFERING);
        });
        this.later(BUFFER + 15, run, () => {
          this.vid = id;
          land();
          this.failed = true;
          this.opts.events?.onError?.({ data: 150, target: this });
          this.set(PS.UNSTARTED);
        });
        return;
      }
      if (cue) {
        this.later(BUFFER, run, () => {
          this.addr = id;
          this.vid = id;
          this.t = start;
          this.d = 312;
          land();
          this.set(PS.CUED);
        });
        return;
      }
      this.later(BUFFER, run, () => {
        this.addr = id;
        this.set(PS.BUFFERING);
      });
      this.later(START, run, () => {
        this.vid = id;
        this.t = start;
        this.d = 312;
        land();
        this.set(PS.PLAYING);
        this.tick();
      });
    }
    // A list: there as given at once (1), and after the network either it
    // starts or it does nothing at all (6).
    take(list, cue) {
      const asked = Array.isArray(list.playlist) ? list.playlist.slice() : [];
      const wanted = Math.max(0, list.index ?? 0);
      const run = (this.run += 1);
      const entry = { asked, kept: null, index: wanted, cue };
      this.loads.push(entry);
      this.list = asked;
      this.index = Math.min(wanted, Math.max(0, asked.length - 1));
      this.later(NETWORK, run, () => {
        const kept = asked.filter((id) => !dead(id));
        entry.kept = kept;
        // (2) a position past what is left: the first clip plays, the last is claimed.
        const past = wanted >= kept.length;
        const first = past ? kept[0] : kept[wanted];
        if (first === undefined || unplayable(first)) {
          this.stuck = true; // (6): not a sound, not an event
          return;
        }
        this.stuck = false;
        this.list = kept;
        this.index = past ? kept.length - 1 : wanted;
        this.leave();
        this.arrive(run, first, { start: list.startSeconds || 0, cue });
      });
    }
    // To a clip of the list. `lag` is a jump by number, whose position is not
    // right until the clip plays or fails (3).
    go(index, lag) {
      if (!this.list || index < 0 || index >= this.list.length) return;
      if (this.stuck) {
        this.index = index; // (6): the counter moves and nothing else does
        return;
      }
      if (!lag) this.index = index;
      this.bring(this.list[index], { to: index });
    }

    /* ---- the API ---- */

    loadVideoById(id, start) {
      this.calls.push("loadVideoById");
      this.list = null;
      this.index = -1;
      this.stuck = false;
      this.bring(videoId(id), { start: startAt(id, start) });
    }
    cueVideoById(id, start) {
      this.calls.push("cueVideoById");
      const clip = videoId(id);
      this.list = null;
      this.index = -1;
      this.stuck = false;
      const run = (this.run += 1);
      if (unplayable(clip)) {
        // The error comes at once, with no "buffering" before it.
        this.later(BUFFER, run, () => {
          this.addr = clip;
          this.vid = clip;
          this.failed = true;
          this.opts.events?.onError?.({ data: 150, target: this });
          this.set(PS.UNSTARTED);
        });
        return;
      }
      this.later(BUFFER, run, () => {
        this.leave();
        this.addr = clip;
        this.vid = clip;
        this.t = startAt(id, start);
        this.d = 312;
        this.set(PS.CUED);
      });
    }
    loadPlaylist(list) {
      this.calls.push("loadPlaylist");
      this.take(list, false);
    }
    cuePlaylist(list) {
      this.calls.push("cuePlaylist");
      this.take(list, true);
    }
    playVideoAt(index) {
      this.calls.push("playVideoAt");
      this.go(index, true);
    }
    nextVideo() {
      if (!this.list) return;
      // (4) at the last clip there is nowhere to go: it starts again.
      this.go(Math.min(this.index + 1, this.list.length - 1), false);
    }
    previousVideo() {
      if (!this.list) return;
      this.go(Math.max(this.index - 1, 0), false);
    }
    getPlaylist() {
      return this.list ? this.list.slice() : null;
    }
    getPlaylistIndex() {
      return this.list ? this.index : -1;
    }
    getVideoUrl() {
      return this.addr ? `https://www.youtube.com/watch?v=${this.addr}` : "https://www.youtube.com/watch";
    }
    playVideo() {
      this.calls.push("playVideo");
      if (this.failed || this.vid === null) return; // nothing it can play
      this.d = this.d || 312;
      const run = this.run;
      this.later(30, run, () => this.set(PS.PLAYING));
      this.tick();
    }
    pauseVideo() {
      this.calls.push("pauseVideo");
      if (this.state === PS.PLAYING || this.state === PS.BUFFERING) this.set(PS.PAUSED);
    }
    stopVideo() {
      this.set(PS.UNSTARTED);
    }
    seekTo(seconds) {
      this.t = seconds;
    }
    setVolume(volume) {
      this.vol = volume;
    }
    getVolume() {
      return this.vol;
    }
    getCurrentTime() {
      return this.t;
    }
    getDuration() {
      return this.d;
    }
    getPlayerState() {
      return this.state;
    }
    getVideoData() {
      return { video_id: this.vid };
    }
    destroy() {
      clearInterval(this.iv);
    }

    /* ---- the outside world, for tests ---- */

    // The clip runs out. Inside a list the player goes on by itself and never
    // says "ended" (4); after the last clip, or a clip loaded alone, it does.
    // Its position and its address are both the new clip's from the start.
    finish() {
      if (this.list && !this.stuck && this.index < this.list.length - 1) {
        const run = (this.run += 1);
        this.index += 1;
        const next = this.list[this.index];
        this.addr = next;
        this.set(PS.UNSTARTED);
        this.arrive(run, next);
        return;
      }
      this.t = this.d;
      this.set(PS.ENDED);
    }
    // Which buttons the player has told the phone it will answer. With one
    // clip there is no next or previous: that is what the car showed.
    mediaKeys() {
      return this.list && !this.stuck
        ? ["play", "pause", "seekto", "nexttrack", "previoustrack"]
        : ["play", "pause", "seekto"];
    }
    // A press on a car's screen, a headset or the lock screen. Returns whether
    // the player had anything registered for it.
    mediaKey(action) {
      if (!this.mediaKeys().includes(action)) return false;
      if (action === "nexttrack") this.nextVideo();
      else if (action === "previoustrack") this.previousVideo();
      else if (action === "pause") this.pauseVideo();
      else if (action === "play") this.playVideo();
      return true;
    }
  }

  window.YT = { Player, PlayerState: PS };
  if (typeof window.onYouTubeIframeAPIReady === "function") window.onYouTubeIframeAPIReady();
})();
