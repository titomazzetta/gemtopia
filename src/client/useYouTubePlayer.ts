"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { describePlaybackError } from "./playbackErrors";
import {
  describeBlockedPlay,
  describeStall,
  nextPlayAttempt,
  playOutcome,
  shouldSkipOnStall,
  stallVerdict,
  watchdogAction,
  PLAYER_STATE,
  PLAY_CONFIRM_MS,
  START_TIMEOUT_MS,
} from "./playbackWatchdog";
import {
  clipInAddress,
  droppedFrom,
  locate,
  passedOver,
  playerMap,
  playerPositionFor,
  sameList,
  PLAYER_OWNS_QUEUE,
} from "./playerQueue";
import { GONE_REASON } from "./playerNotice";

/**
 * Thin wrapper around the YouTube IFrame Player API.
 *
 * A note on the "audio only" requirement, because it shaped this file:
 * YouTube's API terms require an embedded player to keep a viewport of at
 * least 200x200 px and forbid covering it with overlays. Extracting the audio
 * stream and dropping the video is a terms violation and would get an app
 * pulled. So Gemtopia keeps a real, minimum-size player — it demotes it to
 * the role of album art in the corner, and drives everything through custom
 * transport controls. You get the Bandcamp flow without touching the stream.
 *
 * One place departs from "visible", by the owner's decision and not by
 * accident: on a phone, with a set open, the list covers the player. Where and
 * why is in client/videoStage.ts, which is also where it is switched off.
 */

const API_SRC = "https://www.youtube.com/iframe_api";
const PLAYER_ORIGIN = "https://www.youtube-nocookie.com";

/**
 * Ask the browser whether the player's frame is allowed to start audio.
 *
 * The answer comes from Permissions Policy, which is decided by a response
 * header this repo controls — so a `false` here is very often our own bug
 * rather than the viewer's settings, and it is worth asking before blaming
 * either. `featurePolicy` is unevenly implemented, so an unknown answer is
 * treated as permitted: a missing API must not invent a diagnosis.
 */
function autoplayPermitted(): boolean {
  try {
    const policy = (
      document as Document & {
        featurePolicy?: {
          allowsFeature(feature: string, origin?: string): boolean;
        };
      }
    ).featurePolicy;
    if (!policy) return true;
    return policy.allowsFeature("autoplay", PLAYER_ORIGIN);
  } catch {
    return true;
  }
}

/* Minimal typings for the slice of the API we touch. */
export interface YTPlayer {
  loadVideoById(id: string, start?: number): void;
  cueVideoById(id: string, start?: number): void;
  /** A list of clips, starting at one of them. Positions count in the player's own list (see playerQueue.ts). */
  loadPlaylist(list: { playlist: string[]; index?: number; startSeconds?: number }): void;
  cuePlaylist(list: { playlist: string[]; index?: number; startSeconds?: number }): void;
  playVideoAt(index: number): void;
  /** The player's list: ours, less the clips YouTube has no upload for. Empty or absent until it is known. */
  getPlaylist(): string[] | null | undefined;
  getPlaylistIndex(): number;
  /**
   * The youtube.com address of the clip that is loaded. Read for the clip's id:
   * it is right as soon as a clip starts to load, which the position is not.
   */
  getVideoUrl(): string;
  playVideo(): void;
  pauseVideo(): void;
  seekTo(seconds: number, allowSeekAhead: boolean): void;
  setVolume(volume: number): void;
  getVolume(): number;
  getCurrentTime(): number;
  getDuration(): number;
  getPlayerState(): number;
  destroy(): void;
}

export interface YTNamespace {
  Player: new (
    element: HTMLElement | string,
    options: Record<string, unknown>,
  ) => YTPlayer;
  PlayerState: {
    ENDED: number;
    PLAYING: number;
    PAUSED: number;
    BUFFERING: number;
    CUED: number;
  };
}

declare global {
  interface Window {
    YT?: YTNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

let apiPromise: Promise<YTNamespace> | null = null;

function loadApi(): Promise<YTNamespace> {
  if (apiPromise) return apiPromise;

  apiPromise = new Promise((resolve, reject) => {
    if (window.YT?.Player) return resolve(window.YT);

    const previous = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      previous?.();
      if (window.YT) resolve(window.YT);
      else reject(new Error("YouTube API loaded without a Player constructor"));
    };

    // Injected by our own nonce-trusted bundle, so CSP `strict-dynamic`
    // extends trust to it without listing youtube.com in script-src.
    const script = document.createElement("script");
    script.src = API_SRC;
    script.async = true;
    script.onerror = () =>
      reject(new Error("Could not load the YouTube player."));
    document.head.appendChild(script);
  });

  return apiPromise;
}

export type PlaybackStatus =
  | "idle"
  | "loading"
  | "playing"
  | "paused"
  | "ended"
  | "error";

export interface PlayerApi {
  ready: boolean;
  status: PlaybackStatus;
  currentTime: number;
  duration: number;
  volume: number;
  error: string | null;
  /**
   * The browser refused to start the player from the page's own controls, and
   * will go on refusing until the player itself is pressed once. True from
   * that refusal until something plays or another clip is loaded — it is what
   * tells a layout that has the player covered to uncover it.
   */
  needsPress: boolean;
  /**
   * The clips the player holds, in order: the stretch it was given, less the
   * ones YouTube has no upload for. Empty while it holds a single clip, and
   * until it has said what it kept.
   */
  playable: string[];
  /**
   * Play (or cue) one clip of a stretch of the queue. The player is given the
   * whole stretch, so that it has a next and a previous of its own.
   */
  load(request: QueueLoad): void;
  play(): void;
  pause(): void;
  toggle(): void;
  seek(seconds: number): void;
  nudge(seconds: number): void;
  setVolume(value: number): void;
}

/** One clip to play, and the stretch of the queue around it (client/playerQueue.ts cuts the stretch). */
export interface QueueLoad {
  /** The clips' YouTube ids, in queue order. */
  ids: string[];
  /** Their titles, same order, for the message a stall produces. */
  titles: string[];
  /** Which of them to play. */
  at: number;
  autoplay: boolean;
  /**
   * Start it by itself, at once, and leave the rest for the track after it:
   * it was picked by hand (playerQueue.ts, PICKED_PLAYS_ALONE). Only for a
   * clip that is to play; one that is cued has no hurry.
   */
  alone?: boolean;
  /**
   * Cue or start the clip part-way in: picking up where a reload left off.
   * Omitted, the clip starts from the top.
   */
  startSeconds?: number;
}

export function useYouTubePlayer(options: {
  /** The clip finished and the player has nothing after it. */
  onEnded: () => void;
  /**
   * The clip will never play and the queue should move on. `reason` is the
   * sentence shown for it; `at` is which clip of the stretch last handed over
   * it was, or null when that is not known.
   */
  onUnplayable: (reason: string, at: number | null) => void;
  /**
   * The player is on another clip of the stretch it was given, by its own
   * doing: a clip ended, a button on a car or a lock screen was pressed, or
   * the clip that was asked for is one YouTube has dropped. `at` is the
   * position in that stretch; `passed` are the positions it went over because
   * YouTube has no upload for them; `kept` is the player's own list.
   */
  onMoved?: (at: number, passed: number[], kept: readonly string[]) => void;
}): { api: PlayerApi; containerRef: React.RefObject<HTMLDivElement | null> } {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const playerRef = useRef<YTPlayer | null>(null);
  const pollRef = useRef<number | null>(null);

  // Latest-callback refs so the player is constructed exactly once while its
  // event handlers still see current state. Written in an effect, not during
  // render, so React's concurrent rendering can never observe a torn value.
  const onEndedRef = useRef(options.onEnded);
  const onUnplayableRef = useRef(options.onUnplayable);
  const onMovedRef = useRef(options.onMoved);
  useEffect(() => {
    onEndedRef.current = options.onEnded;
    onUnplayableRef.current = options.onUnplayable;
    onMovedRef.current = options.onMoved;
  }, [options.onEnded, options.onUnplayable, options.onMoved]);

  const [ready, setReady] = useState(false);
  const [status, setStatus] = useState<PlaybackStatus>("idle");
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolumeState] = useState(80);
  const [error, setError] = useState<string | null>(null);
  const [needsPress, setNeedsPress] = useState(false);
  const [playable, setPlayable] = useState<string[]>([]);

  /*
   * Stall detection. Kept in refs, and the two controls are stable callbacks,
   * so the player effect can close over them once without ever rebuilding the
   * iframe — rebuilding it mid-set would be a far worse bug than the one this
   * fixes.
   */
  const stallTimer = useRef<number | null>(null);
  const stallTitle = useRef<string>("");

  /*
   * A request that arrived before the player existed.
   *
   * Building the iframe means fetching YouTube's API script and waiting for
   * `onReady`, which on a cold load is comfortably longer than it takes
   * someone to click the first track they see. `load()` used to return
   * silently in that window: no playback, no error, no change of status, just
   * a track name that lit up and a playhead that stayed at 0:00 — and it
   * cleared up on its own once the player finished arriving, which made it
   * look like something the viewer had done rather than a race.
   *
   * Only the newest request is kept. If someone clicks three records while
   * the player loads, they want the third one, not a burst of three.
   */
  const pendingLoad = useRef<QueueLoad | null>(null);

  /*
   * The stretch of the queue the player was last given, and what is known
   * about where it is in it. All refs: the player's events arrive outside
   * React, several a second, and none of this is drawn. Positions are counted
   * in the stretch as the app gave it, never in the player's own list.
   *
   *   given    the stretch handed over, or null while the player holds a
   *            single clip (the switch is off, or the clip is being tried by
   *            itself before its stretch goes over)
   *   base     where in the stretch the player's list begins: it is handed
   *            the stretch from the wanted clip on, and started at its first
   *            clip, because a position further in cannot be trusted
   *            (playerQueue.ts, 1 and 2)
   *   map      for each position in the player's list, the position in ours;
   *            null until the player's list has been read
   *   want     a position that was asked for, until a clip is seen to begin
   *   at       the position the player is known to be on
   *   alone    a clip being played by itself: its position, so that a failure
   *            can say which clip failed
   */
  const given = useRef<{ ids: string[]; titles: string[] } | null>(null);
  const base = useRef(0);
  const listMap = useRef<number[] | null>(null);
  const want = useRef<number | null>(null);
  const at = useRef<number | null>(null);
  const alone = useRef<number | null>(null);
  /**
   * The clip the player held when another was asked for. Its last events can
   * still be on their way, and they are not news about the clip that was
   * asked for.
   */
  const leaving = useRef<string | null>(null);
  /**
   * A stretch waiting to be handed over: its first clip has been cued by
   * itself and has not answered yet. See `startPlayback` for why it goes
   * first.
   */
  const probe = useRef<{ request: QueueLoad; start: number | undefined } | null>(null);
  /** False from a load until the new clip shows a sign of life: the old clip's own pause is not news about the new one. */
  const stirred = useRef(true);
  /** False from a move or a load until the clip plays: the player reports the last clip's length for a moment. */
  const lengthKnown = useRef(false);

  /*
   * A press of play that arrived before the player existed. Separate from
   * `pendingLoad` because the two are genuinely different requests: one says
   * which record, the other says go. Pressing play while a track is already
   * queued must not be mistaken for choosing a track, and vice versa.
   */
  const pendingPlay = useRef(false);

  /*
   * Whether an explicit press of play was actually obeyed.
   *
   * `playVideo()` returns nothing and throws nothing when the browser refuses
   * it, so a blocked press is indistinguishable from a press that worked
   * until you look at the player a moment later. This is that look.
   */
  const playConfirm = useRef<number | null>(null);

  const clearStallTimer = useCallback(() => {
    if (stallTimer.current !== null) {
      window.clearTimeout(stallTimer.current);
      stallTimer.current = null;
    }
  }, []);

  const clearPlayConfirm = useCallback(() => {
    if (playConfirm.current !== null) {
      window.clearTimeout(playConfirm.current);
      playConfirm.current = null;
    }
  }, []);

  const armStallTimer = useCallback(() => {
    clearStallTimer();
    stallTimer.current = window.setTimeout(() => {
      stallTimer.current = null;

      const allowed = autoplayPermitted();
      const verdict = stallVerdict(allowed);

      const reason = describeStall(stallTitle.current, allowed);
      setStatus("error");
      setError(reason);
      // Whatever was asked for has had its answer, and it is this.
      const stalled = want.current ?? at.current ?? alone.current;
      if (want.current !== null) {
        at.current = want.current;
        want.current = null;
      }

      // Only a dead upload advances. Skipping a policy block would skip the
      // whole crate, one record every eight seconds, for a reason that has
      // nothing to do with any of them.
      if (shouldSkipOnStall(verdict)) onUnplayableRef.current(reason, stalled);
      // A block is cured by pressing the player, so say the player is needed.
      else setNeedsPress(true);
    }, START_TIMEOUT_MS);
  }, [clearStallTimer]);

  // Neither timer may outlive the component.
  useEffect(() => clearStallTimer, [clearStallTimer]);
  useEffect(() => clearPlayConfirm, [clearPlayConfirm]);

  /**
   * Press play, and check a second later that it took.
   *
   * Every route to playback funnels through here — the transport button, the
   * spacebar, and a queued press replayed on ready — so there is one place
   * where "it did nothing" can be noticed, rather than three places where it
   * cannot.
   */
  const requestPlay = useCallback(() => {
    /*
     * A local declaration rather than a second `useCallback`, because it
     * recurses: the retry is the same request with the attempt count moved
     * on. A memoised callback cannot name itself.
     */
    function attemptPlay(attempt: number) {
      const player = playerRef.current;
      if (!player) {
        // Held, not dropped. The press is honoured the moment the player
        // lands, replayed from onReady.
        pendingPlay.current = true;
        setStatus("loading");
        return;
      }

      player.playVideo();
      clearPlayConfirm();

      playConfirm.current = window.setTimeout(() => {
        playConfirm.current = null;
        const state = playerRef.current?.getPlayerState();
        if (state === undefined) return;
        if (playOutcome(state) === "started") return;

        /*
         * The press did nothing. Ask again before concluding anything: a
         * player whose video module is still waking up drops the first press
         * silently, and that is indistinguishable from a refusal except that
         * it does not happen twice.
         */
        if (nextPlayAttempt(attempt) === "retry") {
          attemptPlay(attempt + 1);
          return;
        }

        // Asked twice, ignored twice. Not an error about the record.
        setStatus("paused");
        setError(describeBlockedPlay());
        setNeedsPress(true);
      }, PLAY_CONFIRM_MS);
    }

    attemptPlay(0);
  }, [clearPlayConfirm]);

  /** The id of the clip the player has loaded, from its address. Null when it has none to give. */
  const loadedClip = useCallback((player: YTPlayer): string | null => {
    try {
      return clipInAddress(player.getVideoUrl());
    } catch {
      return null; // mid-teardown, or a player without the call
    }
  }, []);

  /**
   * One clip by itself, as every clip used to be loaded. The player then has
   * no next or previous. `position` is which clip of the stretch it is.
   */
  const startSingle = useCallback(
    (videoId: string, position: number | null, autoplay: boolean, start: number | undefined) => {
      const player = playerRef.current;
      if (!player) return;
      given.current = null;
      listMap.current = null;
      want.current = null;
      at.current = null;
      probe.current = null;
      alone.current = position;
      setPlayable((held) => (held.length === 0 ? held : []));
      if (autoplay) {
        player.loadVideoById(videoId, start);
        // Armed only when playback was actually asked for. A cued clip is
        // sitting there on purpose and is not stuck.
        armStallTimer();
      } else {
        clearStallTimer();
        player.cueVideoById(videoId, start);
      }
    },
    [armStallTimer, clearStallTimer],
  );

  /*
   * The part that needs a live player. Split out so `onReady` can replay a
   * request that arrived too early without duplicating any of it.
   *
   * Declared above the player effect rather than beside `load`, because
   * `onReady` closes over it: the React Compiler rejects a `useCallback`
   * read before its own declaration, on the grounds that the earlier reader
   * can never see a later version of it. It is right, and the ordering is
   * the whole fix.
   */
  const startPlayback = useCallback(
    (request: QueueLoad) => {
      const player = playerRef.current;
      if (!player) return;
      const videoId = request.ids[request.at];
      if (videoId === undefined) return;
      stallTitle.current = request.titles[request.at] ?? "";
      // YouTube takes the start as a number of seconds; undefined means the top.
      const start =
        request.startSeconds !== undefined && request.startSeconds > 0 ? Math.floor(request.startSeconds) : undefined;
      // A cued clip reports where it will start from, so the scrubber shows
      // the position it was left at rather than 0:00.
      if (!request.autoplay && start !== undefined) setCurrentTime(start);

      stirred.current = false;
      lengthKnown.current = false;
      probe.current = null;

      if (!PLAYER_OWNS_QUEUE) {
        startSingle(videoId, request.at, request.autoplay, start);
        return;
      }

      leaving.current = loadedClip(player);

      /*
       * Already the player's list, and its own account of it is known: move
       * inside it. No new list means no request to YouTube to resolve one,
       * and the player keeps the "previous" it has built up. The position is
       * one in its own list, read from that list, so it is exact.
       */
      const map = listMap.current;
      if (
        request.autoplay &&
        start === undefined &&
        map !== null &&
        request.at >= base.current &&
        sameList(given.current?.ids ?? null, request.ids)
      ) {
        given.current = { ids: request.ids, titles: request.titles };
        alone.current = null;
        const where = playerPositionFor(map, request.at);
        if (where === null) {
          /*
           * Neither this clip nor anything after it is in the player's list:
           * YouTube has none of them. Nothing to load; say what a single clip
           * would have said, and let the queue move on.
           */
          want.current = null;
          clearStallTimer();
          player.pauseVideo();
          setStatus("error");
          setError(GONE_REASON);
          onUnplayableRef.current(GONE_REASON, request.at);
          return;
        }
        want.current = where.lands;
        player.playVideoAt(where.position);
        armStallTimer();
        if (where.skipped) {
          /*
           * The clip that was asked for is one YouTube dropped, so the player
           * has been sent to the next it has. That is known now, not when
           * the clip begins — and the app is told now, so that the title it
           * shows is never that of a clip nothing is going to play.
           */
          stallTitle.current = request.titles[where.lands] ?? "";
          const gone = droppedFrom(request.ids, map, base.current).filter((i) => i >= request.at && i < where.lands);
          onMovedRef.current?.(
            where.lands,
            gone,
            map.map((i) => request.ids[i] as string),
          );
        }
        return;
      }

      const picked = request.alone === true && request.autoplay;
      const lastOfItsStretch = request.ids.length - request.at <= 1;
      if (picked || lastOfItsStretch) {
        /*
         * By itself. Picked by hand, so it starts at once and the next track
         * brings the list (it is not in the list the player has — that was
         * the case above, and is as quick). Or there is nothing after it to
         * hand over: a list of one has no next, and costs the wait anyway.
         */
        startSingle(videoId, request.at, request.autoplay, start);
        return;
      }

      /*
       * A new list. The clip goes first, by itself and only cued, and its
       * stretch follows when it answers (`startList`).
       *
       * Because of what a list does when its first clip is one the player
       * will not play: nothing. No error, no change of state, and the clip
       * before carries on (playerQueue.ts, 6) — and nothing it can be asked
       * tells that apart from a list that is still on its way. A clip cued by
       * itself does answer, in well under a tenth of a second: "cued", or an
       * error with its code. Trying it first costs about that, and turns the
       * one silent failure into one that is reported.
       *
       * Whatever is sounding is stopped first, by us: the cue would stop it
       * a moment later, and a moment of the old track under the new title is
       * a moment too long.
       */
      given.current = null;
      listMap.current = null;
      want.current = null;
      at.current = null;
      alone.current = request.at;
      probe.current = { request, start };
      if (request.autoplay) {
        try {
          const sounding = player.getPlayerState();
          if (sounding === PLAYER_STATE.PLAYING || sounding === PLAYER_STATE.BUFFERING) player.pauseVideo();
        } catch {
          /* nothing to stop */
        }
        armStallTimer();
      } else {
        clearStallTimer();
      }
      player.cueVideoById(videoId, start);
    },
    [armStallTimer, clearStallTimer, loadedClip, startSingle],
  );

  /**
   * The clip that was tried by itself has been cued: YouTube has it and will
   * play it here. Now its stretch of the queue, from it on, started at its
   * first clip.
   *
   * Never started further in — a clip YouTube has dropped ahead of a position
   * makes the position mean another clip, and one past the end plays the
   * first while claiming the last (playerQueue.ts, 1 and 2). Started at the
   * first, and with the first known to be there, the list begins where it was
   * asked to.
   */
  const startList = useCallback(() => {
    const player = playerRef.current;
    const asked = probe.current;
    if (!player || !asked) return;
    probe.current = null;
    const { request, start } = asked;
    given.current = { ids: request.ids, titles: request.titles };
    base.current = request.at;
    listMap.current = null;
    at.current = null;
    alone.current = null;
    want.current = request.at;
    // The clip it holds is the one that is wanted: there is nothing being left.
    leaving.current = null;
    const list = { playlist: request.ids.slice(request.at), index: 0, startSeconds: start };
    if (request.autoplay) player.loadPlaylist(list);
    else player.cuePlaylist(list);
  }, []);

  /**
   * A clip has begun — it is buffering, cued or playing — or has failed
   * (`state` null). Which one is it, and is that news?
   *
   * The clip's address says which (playerQueue.ts, 3). If it was asked for,
   * that request is done. If it was not, the player moved by itself — a clip
   * ended, or a button on a car or a lock screen was pressed — and the app is
   * told, so that what it shows is what is playing.
   *
   * Nothing here ever sends the player anywhere. It is only read.
   */
  const settle = useCallback(
    (state: number | null) => {
      const player = playerRef.current;
      const list = given.current;
      if (!player || !list) return;
      let players: string[] | null | undefined;
      let position: number;
      let clip: string | null;
      try {
        players = player.getPlaylist();
        position = player.getPlaylistIndex();
        clip = clipInAddress(player.getVideoUrl());
      } catch {
        return; // mid-teardown
      }
      const wanted = want.current;
      // The clip that is being left, still talking: not the one asked for.
      if (wanted !== null && clip !== null && clip === leaving.current && clip !== list.ids[wanted]) return;
      // With no address there is only the position, and after a jump that
      // reads the old clip until the new one plays.
      if (wanted !== null && clip === null && state === PLAYER_STATE.BUFFERING) return;
      if (!Array.isArray(players) || players.length === 0) return;
      const map = playerMap(list.ids, base.current, players);
      if (map === null) return; // not the list it was given: an earlier one, not yet replaced
      let lands: number | undefined;
      if (wanted !== null && clip !== null && clip === list.ids[wanted] && map.includes(wanted)) {
        // The clip that was asked for. Said outright, because the same clip
        // can be in a stretch twice and the position cannot yet say which.
        lands = wanted;
      } else {
        const here = locate(players, position, clip);
        lands = here === null ? undefined : map[here];
      }
      if (lands === undefined) return;

      listMap.current = map;
      // Kept for the page only when it has changed.
      const kept = players;
      setPlayable((held) => (sameList(held, kept) ? held : kept.slice()));

      if (wanted !== null) {
        want.current = null;
        leaving.current = null;
        at.current = lands;
        if (lands === wanted) return;
        /*
         * Not the clip that was asked for. YouTube has dropped that one and
         * this is the next it has — or a button outside the page got in
         * first. Either way the app has to be told where the player is, with
         * the clips that were passed over on the way.
         */
        stallTitle.current = list.titles[lands] ?? "";
        const gone = lands > wanted ? droppedFrom(list.ids, map, base.current).filter((i) => i >= wanted && i < lands) : [];
        onMovedRef.current?.(lands, gone, kept);
        return;
      }

      const from = at.current;
      if (from === lands) return;
      at.current = lands;
      if (from === null) return;
      // The player moved by itself: a clip ended, or a button outside the page.
      stallTitle.current = list.titles[lands] ?? "";
      lengthKnown.current = false;
      setCurrentTime(0);
      setDuration(0);
      setError(null);
      setNeedsPress(false);
      if (state !== null) armStallTimer();
      onMovedRef.current?.(lands, passedOver(from, lands, droppedFrom(list.ids, map, base.current)), kept);
    },
    [armStallTimer],
  );

  useEffect(() => {
    let disposed = false;

    loadApi()
      .then((YT) => {
        if (disposed || !containerRef.current) return;

        playerRef.current = new YT.Player(containerRef.current, {
          host: PLAYER_ORIGIN,
          width: "100%",
          height: "100%",
          playerVars: {
            // No related videos from other channels, no branding, no annotations.
            rel: 0,
            modestbranding: 1,
            iv_load_policy: 3,
            playsinline: 1,
            controls: 0,
            disablekb: 1,
            origin: window.location.origin,
          },
          events: {
            onReady: () => {
              if (disposed) return;
              setReady(true);
              playerRef.current?.setVolume(volume);

              const queued = pendingLoad.current;
              pendingLoad.current = null;
              if (queued) {
                // Deliberately still autoplays. The gesture that asked for
                // this happened seconds ago and has not been withdrawn;
                // honouring it late is what the viewer is waiting for.
                startPlayback(queued);
              }

              // A press of play that landed before the player did. Replayed
              // after the load above, so it acts on the right record.
              if (pendingPlay.current) {
                pendingPlay.current = false;
                requestPlay();
              }
            },
            onStateChange: (event: { data: number }) => {
              if (disposed) return;
              const state = event.data;

              /*
               * The watchdog. `onError` only covers failures YouTube reports;
               * an unavailable upload draws its own card inside the iframe and
               * reports nothing at all, which left the player sitting at 0:00
               * forever with a track that was never going to play.
               */
              /*
               * A load pauses whatever was playing, and that pause arrives
               * here first. It is the old clip's last word, not the new
               * one's first: counting it as "started" would stop the watch
               * on a clip that has shown nothing yet.
               */
              if (state !== PLAYER_STATE.PAUSED && state !== PLAYER_STATE.ENDED) stirred.current = true;
              if (state === PLAYER_STATE.CUED) lengthKnown.current = true;
              if (stirred.current) {
                const action = watchdogAction(state);
                if (action === "clear") clearStallTimer();
                else if (action === "extend") armStallTimer();
              }

              /*
               * The clip that was tried by itself says it is cued: now its
               * stretch of the queue. The address is looked at because a cue
               * of something else may only now be reporting.
               */
              const trying = probe.current;
              if (trying !== null && state === PLAYER_STATE.CUED) {
                const held = playerRef.current ? loadedClip(playerRef.current) : null;
                if (held === null || held === trying.request.ids[trying.request.at]) {
                  startList();
                  return;
                }
              }

              // A clip beginning is the moment to ask the player which clip it is.
              if (state === PLAYER_STATE.BUFFERING || state === PLAYER_STATE.PLAYING || state === PLAYER_STATE.CUED) {
                settle(state);
              }

              // Any sign of life answers the question the confirm timer was
              // about to ask, including a press on the player's own controls.
              if (
                state === YT.PlayerState.PLAYING ||
                state === YT.PlayerState.BUFFERING
              ) {
                clearPlayConfirm();
              }

              if (state === YT.PlayerState.ENDED) {
                setStatus("ended");
                onEndedRef.current();
              } else if (state === YT.PlayerState.PLAYING) {
                setStatus("playing");
                setError(null);
                setNeedsPress(false);
                lengthKnown.current = true;
                setDuration(playerRef.current?.getDuration() ?? 0);
              } else if (state === YT.PlayerState.PAUSED) {
                // Not while another clip is on its way: that pause is the old
                // one being put down, and the button should not blink for it.
                if (stirred.current) setStatus("paused");
              } else if (state === YT.PlayerState.BUFFERING) {
                setStatus("loading");
              }
            },
            onError: (event: { data: number }) => {
              if (disposed) return;

              /*
               * The code is read rather than assumed. This handler used to
               * take no argument and treat every failure as "the video is
               * unplayable, skip it" — true of 100/101/150, false of 5, the
               * HTML5 player error Safari throws on clips that play fine in
               * Chrome. Skipping on 5 walks the queue marking good records
               * bad, one per browser.
               */
              clearStallTimer();
              probe.current = null;
              /*
               * Which clip failed? The one the player is on — which it may
               * have gone to by itself a moment ago, from a button outside
               * the page or the end of the clip before. So it is asked, and
               * the app hears of the move before it hears of the failure.
               */
              settle(null);
              const failed = want.current ?? at.current ?? alone.current;
              if (want.current !== null) {
                // What was asked for has been answered, with this.
                at.current = want.current;
                want.current = null;
              }
              const failure = describePlaybackError(event.data);
              setStatus("error");
              setError(failure.message);
              setNeedsPress(false);
              if (failure.permanent) onUnplayableRef.current(failure.message, failed);
            },
          },
        });
      })
      .catch((err: Error) => {
        if (!disposed) {
          setStatus("error");
          setError(err.message);
        }
      });

    return () => {
      disposed = true;
      if (pollRef.current) window.clearInterval(pollRef.current);
      try {
        playerRef.current?.destroy();
      } catch {
        /* player already gone */
      }
      playerRef.current = null;
    };
    // Mount once. `volume` is read at ready-time only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Drive the playhead at 4 Hz — smooth enough to scrub against, cheap enough
  // that it does not wake the CPU constantly on a laptop at a gig.
  useEffect(() => {
    if (!ready) return;
    pollRef.current = window.setInterval(() => {
      const player = playerRef.current;
      if (!player) return;
      try {
        setCurrentTime(player.getCurrentTime() ?? 0);
        const d = player.getDuration() ?? 0;
        // Until the clip plays the player still reports the last one's
        // length, and a length is something the app keeps (learnDuration).
        if (d > 0 && lengthKnown.current) setDuration(d);
      } catch {
        /* player mid-teardown */
      }
    }, 250);
    return () => {
      if (pollRef.current) window.clearInterval(pollRef.current);
    };
  }, [ready]);

  const load = useCallback(
    (request: QueueLoad) => {
      const start = request.startSeconds;
      setError(null);
      setNeedsPress(false);
      setCurrentTime(start !== undefined && start > 0 ? Math.floor(start) : 0);
      setDuration(0);
      setStatus("loading");

      if (!playerRef.current) {
        // Queue it and show "loading" rather than doing nothing at all. The
        // status is honest: the clip really is on its way.
        pendingLoad.current = request;
        return;
      }

      startPlayback(request);
    },
    [startPlayback],
  );

  const play = requestPlay;

  const pause = useCallback(() => {
    clearPlayConfirm();
    playerRef.current?.pauseVideo();
  }, [clearPlayConfirm]);

  const toggle = useCallback(() => {
    if (status === "playing") {
      clearPlayConfirm();
      playerRef.current?.pauseVideo();
      return;
    }
    // No early return on a missing player: requestPlay holds the press.
    requestPlay();
  }, [status, requestPlay, clearPlayConfirm]);

  const seek = useCallback((seconds: number) => {
    playerRef.current?.seekTo(Math.max(0, seconds), true);
    setCurrentTime(Math.max(0, seconds));
  }, []);

  const nudge = useCallback(
    (seconds: number) => {
      const player = playerRef.current;
      if (!player) return;
      seek((player.getCurrentTime() ?? 0) + seconds);
    },
    [seek],
  );

  const setVolume = useCallback((value: number) => {
    const clamped = Math.min(100, Math.max(0, Math.round(value)));
    setVolumeState(clamped);
    playerRef.current?.setVolume(clamped);
  }, []);

  return {
    containerRef,
    api: {
      ready,
      status,
      currentTime,
      duration,
      volume,
      error,
      needsPress,
      playable,
      load,
      play,
      pause,
      toggle,
      seek,
      nudge,
      setVolume,
    },
  };
}
