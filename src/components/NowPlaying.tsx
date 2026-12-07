"use client";

import { useCallback, useEffect, useState, type KeyboardEvent, type RefObject } from "react";
import type { ScaleFactor } from "@/client/bpmScaling";
import type { BpmSource, Playable } from "@/lib/types";
import type { PlayerApi } from "@/client/useYouTubePlayer";
import type { DetectorStatus, OnsetSample } from "@/client/useTempoDetector";
import { BeatMeter } from "./BeatMeter";
import { formatBpm } from "@/lib/mixing";
import {
  Compass,
  Disc,
  Metronome,
  Mic,
  Next,
  NoPreview,
  Pause,
  Play,
  Plus,
  Prev,
  Repeat,
  Shuffle,
  Volume,
  Waveform,
} from "./Icons";
import { ShareButton } from "./ShareButton";
import { YouTubeLink, YouTubeQueueLink } from "./YouTubeLink";
import { DiscogsCredit } from "./DiscogsCredit";
import { isReleaseId, releaseUrl } from "@/lib/discogs-links";
import { WantButton, type WantHeart } from "./WantButton";
import { TagEditor } from "./TagEditor";
import { writeClipDrag } from "@/client/clipDrag";
import { useFinePointer } from "@/client/useFinePointer";
import { useLocalFlag } from "@/client/useLocalPreference";

/** One empty list for "nothing follows", so a default never looks like a change. */
const NO_IDS: readonly string[] = [];

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${m}:${String(s).padStart(2, "0")}`;
}

export interface TempoPanelProps {
  /** Stored BPM for the current clip, if any. */
  bpm: number | null;
  bpmSource: BpmSource | null;
  /** Rolling live estimate from the audio detector. */
  liveBpm: number | null;
  liveConfidence: number;
  detectorStatus: DetectorStatus;
  detectorError: string | null;
  tapCount: number;
  /**
   * `at` is the input event's own timestamp. Passing it is the difference
   * between timing the tap and timing whenever JavaScript got round to it.
   */
  onTap: (at?: number) => void;
  onStartDetector: (source: "tab" | "mic") => void;
  onStopDetector: () => void;
  /** Halve or double the stored reading — the DnB octave escape hatch. */
  onScaleBpm: (factor: ScaleFactor) => void;
  onClearBpm: () => void;
  /** The detector's live onset signal, for the beat meter. */
  peek: () => { samples: readonly OnsetSample[]; now: number } | null;
  /** A reading has held steady and been saved for this track. */
  locked: boolean;
  /** The octave window in use: the record's genre pocket, or your range. */
  fold: { low: number; high: number; pocket: string | null };
  range: { low: number; high: number };
  onRangeChange: (low: number, high: number) => void;
}

/**
 * Two numbers and nothing else. Commits on blur or Enter rather than on every
 * keystroke, because typing "1", "15", "150" would otherwise briefly set the
 * range to 1–160 and refuse it.
 */
function RangeEditor({
  range,
  onChange,
}: {
  range: { low: number; high: number };
  onChange: (low: number, high: number) => void;
}) {
  const [low, setLow] = useState(String(range.low));
  const [high, setHigh] = useState(String(range.high));
  const commit = () => onChange(Number(low), Number(high));

  return (
    <div className="mt-1.5 flex items-center gap-1.5 rounded-sm border border-ink-800 bg-ink-900/60 px-2 py-1.5 text-[10px] text-neutral-500">
      <label className="flex items-center gap-1">
        from
        <input
          id="bpm-range-low"
          type="number"
          inputMode="numeric"
          value={low}
          onChange={(e) => setLow(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => e.key === "Enter" && commit()}
          className="w-11 rounded-sm border border-ink-700 bg-ink-850 px-1 py-0.5 font-mono text-neutral-200"
        />
      </label>
      <label className="flex items-center gap-1">
        to
        <input
          id="bpm-range-high"
          type="number"
          inputMode="numeric"
          value={high}
          onChange={(e) => setHigh(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => e.key === "Enter" && commit()}
          className="w-11 rounded-sm border border-ink-700 bg-ink-850 px-1 py-0.5 font-mono text-neutral-200"
        />
      </label>
      <span className="ml-auto leading-tight">
        records tagged with a style use its own range
      </span>
    </div>
  );
}

function TempoPanel({
  bpm,
  bpmSource,
  liveBpm,
  liveConfidence,
  detectorStatus,
  detectorError,
  tapCount,
  onTap,
  onStartDetector,
  onStopDetector,
  onScaleBpm,
  onClearBpm,
  peek,
  locked,
  fold,
  range,
  onRangeChange,
  disabled,
}: TempoPanelProps & { disabled: boolean }) {
  const listening = detectorStatus === "listening";
  const [editingRange, setEditingRange] = useState(false);
  // Remembered per device: Detect has run here once, so the explainer folds.
  const [explained, setExplained] = useLocalFlag("gt_detect_explained_v1");
  const [showHow, setShowHow] = useState(false);
  useEffect(() => {
    if (listening && !explained) setExplained(true);
  }, [listening, explained, setExplained]);

  const sourceLabel: Record<BpmSource, string> = {
    tap: "tapped",
    auto: "detected",
    discogs: "from Discogs",
    manual: "manual",
  };

  return (
    <div className="rounded-md border border-ink-800 bg-ink-850/60 p-2">
      <div className="flex items-center gap-2">
        <Metronome className="h-3.5 w-3.5 shrink-0 text-neutral-500" />

        <div className="min-w-0 flex-1">
          {bpm !== null ? (
            <div className="flex items-baseline gap-1.5">
              <span className="font-mono text-sm font-semibold tabular-nums text-neutral-100">
                {formatBpm(bpm, { precise: true })}
              </span>
              <span className="text-[10px] text-neutral-600">
                BPM {bpmSource ? `· ${sourceLabel[bpmSource]}` : ""}
              </span>
            </div>
          ) : (
            <span className="text-[11px] text-neutral-600">
              {listening
                ? liveBpm !== null
                  ? `listening… ~${formatBpm(liveBpm)}`
                  : "listening…"
                : "no BPM yet"}
            </span>
          )}
        </div>

        {bpm !== null && (
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              onClick={() => onScaleBpm(0.5)}
              title="Halve — for when a 174 track reads as 87"
              className="rounded-sm px-1.5 py-0.5 font-mono text-[10px] text-neutral-500 hover:bg-ink-800 hover:text-neutral-200"
            >
              ÷2
            </button>
            <button
              type="button"
              onClick={() => onScaleBpm(2)}
              title="Double"
              className="rounded-sm px-1.5 py-0.5 font-mono text-[10px] text-neutral-500 hover:bg-ink-800 hover:text-neutral-200"
            >
              ×2
            </button>
            <button
              type="button"
              onClick={onClearBpm}
              title="Clear this reading"
              className="rounded-sm px-1.5 py-0.5 text-[10px] text-neutral-600 hover:bg-ink-800 hover:text-red-400"
            >
              ✕
            </button>
          </div>
        )}
      </div>

      {/*
        The meter appears the moment listening starts, not when the first
        estimate lands. The estimator needs eight seconds of audio before it
        will even try, and for those eight seconds the old panel showed
        nothing — which read, reasonably, as broken.
      */}
      {listening && (
        <>
          <BeatMeter
            peek={peek}
            liveBpm={liveBpm}
            liveConfidence={liveConfidence}
            locked={locked}
          />
          <div className="mt-1 flex items-center gap-1 text-[9px] text-neutral-600">
            {fold.pocket ? (
              <span title="Counted the way this style is usually counted, from the record's Discogs styles">
                counting as <span className="text-neutral-400">{fold.pocket}</span>{" "}
                <span className="font-mono">
                  {fold.low}–{fold.high}
                </span>
              </span>
            ) : (
              <span title="Detected tempos are reported in this range, halving or doubling as needed">
                your range{" "}
                <span className="font-mono text-neutral-400">
                  {range.low}–{range.high}
                </span>
              </span>
            )}
            <button
              type="button"
              onClick={() => setEditingRange((open) => !open)}
              className="ml-auto rounded-sm px-1 text-neutral-600 hover:text-neutral-300"
              aria-expanded={editingRange}
            >
              {editingRange ? "done" : "range"}
            </button>
          </div>
          {editingRange && (
            <RangeEditor range={range} onChange={onRangeChange} />
          )}
        </>
      )}

      <div className="mt-2 flex items-center gap-1">
        {/*
          Fires on press, not release. A click lands when the finger comes
          back up, 80–150 ms after the beat and not by a constant amount, and
          that variance is exactly the noise tap tempo is trying to average
          out. `onClick` stays for keyboard activation only (detail 0), so a
          mouse press is never counted twice.
        */}
        <button
          type="button"
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            onTap(event.timeStamp);
          }}
          onClick={(event) => {
            if (event.detail === 0) onTap(event.timeStamp);
          }}
          disabled={disabled}
          title="Tap in time with the beat — or press T"
          className="flex flex-1 touch-manipulation select-none items-center justify-center gap-1.5 rounded-sm border border-ink-700 py-1 text-[10px] font-medium text-neutral-300 hover:border-ink-600 hover:text-white active:bg-ink-800 disabled:opacity-40"
        >
          TAP
          <kbd className="rounded-sm border border-ink-600 px-1 font-mono text-[9px] leading-tight text-neutral-500">
            T
          </kbd>
          {tapCount > 0 && (
            <span className="font-mono text-neutral-600">{tapCount}</span>
          )}
        </button>

        {listening ? (
          <button
            type="button"
            onClick={onStopDetector}
            title="Stop listening"
            className="flex items-center gap-1 rounded-sm border border-accent/50 bg-accent/10 px-2 py-1 text-[10px] text-accent"
          >
            <Waveform className="h-3 w-3" />
            live
          </button>
        ) : (
          <button
            type="button"
            onClick={() => onStartDetector("tab")}
            title="Detect BPM from this tab's audio (Chrome / Edge)"
            className="flex items-center gap-1.5 rounded-sm border border-accent/40 bg-accent/10 px-2.5 py-1 text-[10px] font-medium text-accent hover:bg-accent/20"
          >
            <Waveform className="h-3 w-3" />
            Detect
          </button>
        )}
      </div>

      {/*
        Detection has to be armed by a click — `getDisplayMedia` refuses to run
        without a user gesture, in every browser, by design. It cannot be turned
        on at load or on the app's behalf.

        But it only needs the one click. The stream stays open for the session
        and every track played afterwards is analysed with no further
        interaction, which is the behaviour people expect and previously could
        not find: this used to be a 10px button labelled "auto", so nobody armed
        it and the BPM catalogue stayed empty.
      */}
      {/*
        The explainer is for the first time. Once Detect has worked on this
        device it folds to one line — four lines of onboarding copy had
        become permanent furniture in the most-looked-at panel — and a tap
        on "How Detect works" brings it back.
      */}
      {!listening && (explained && !showHow ? (
        <button
          type="button"
          onClick={() => setShowHow(true)}
          className="mt-1.5 text-[10px] text-neutral-600 hover:text-neutral-300"
        >
          How Detect works · or use the microphone
        </button>
      ) : (
        <div className="mt-1.5 rounded-sm border border-ink-800 bg-ink-900/60 px-2 py-1.5">
          <p className="text-[10px] leading-relaxed text-neutral-500">
            <span className="text-neutral-300">Detect</span> reads the tempo
            from this tab&rsquo;s audio. Chrome asks once — pick this tab and
            tick <span className="text-neutral-400">Share tab audio</span>.
            After that every track you play is measured automatically.
          </p>
          <button
            type="button"
            onClick={() => onStartDetector("mic")}
            className="mt-1 flex items-center gap-1 text-[10px] text-neutral-600 hover:text-neutral-300"
          >
            <Mic className="h-3 w-3" />
            Use the microphone instead — works in Safari and Firefox
          </button>
          {explained && (
            <button
              type="button"
              onClick={() => setShowHow(false)}
              className="mt-1 text-[10px] text-neutral-600 hover:text-neutral-300"
            >
              Got it
            </button>
          )}
        </div>
      ))}

      {detectorError && (
        <p className="mt-1.5 text-[10px] leading-snug text-amber-300/80">
          {detectorError}
        </p>
      )}
    </div>
  );
}

export function NowPlaying({
  containerRef,
  api,
  current,
  queuePosition,
  queueLength,
  shuffleOn,
  repeatOn,
  tempo,
  digging,
  onToggleShuffle,
  onToggleRepeat,
  onPrev,
  onNext,
  onAddToPlaylist,
  onChoosePlaylist,
  addTo = null,
  onDig,
  onTrackDragStart,
  want,
  detour,
  onBackToShuffle,
  idle,
  tags = null,
  notice = null,
  tucked = false,
  covered = false,
  youTubeQueue = NO_IDS,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  api: PlayerApi;
  current: Playable | null;
  queuePosition: number;
  queueLength: number;
  shuffleOn: boolean;
  repeatOn: boolean;
  tempo: TempoPanelProps;
  digging: boolean;
  onToggleShuffle: () => void;
  onToggleRepeat: () => void;
  onPrev: () => void;
  onNext: () => void;
  /** Your current set, in one tap (A). */
  onAddToPlaylist: () => void;
  /** The picker, for any other set (Shift+A). */
  onChoosePlaylist: () => void;
  /** The set one tap adds to, by name — null before there is one. */
  addTo?: string | null;
  onDig: () => void;
  /** The playing track was picked up: show the playlists to drop it on. */
  onTrackDragStart?: () => void;
  /** The wantlist heart, when what's playing isn't in your collection. */
  want: WantHeart | null;
  /** Set while exploring a record away from the shuffle. */
  detour: { label: string } | null;
  onBackToShuffle: () => void;
  /**
   * What to offer before anything has played: shuffle what's on screen, or
   * open one of the playlists you used last. The square the video will fill
   * is the first thing you see on a desktop; it should be a way in, not a
   * "nothing queued" placeholder.
   */
  idle?: {
    shuffleLabel: string;
    onShuffle: () => void;
    recent: ReadonlyArray<{ id: string; name: string; tracks: number; shared: boolean }>;
    onOpenPlaylist: (id: string) => void;
  };
  /** Your tags on what's playing; a chip shows every track with that tag. */
  tags?: {
    value: readonly string[];
    ranked: ReadonlyArray<readonly [string, number]>;
    onChange: (tags: string[]) => void;
    onPick: (tag: string) => void;
  } | null;
  /** What the player has to say: a clip that wouldn't play, or one just skipped (client/playerNotice.ts). */
  notice?: string | null;
  /**
   * Phones only: a set is open, so the list takes the screen and the player
   * sits behind it (client/videoStage.ts). Has no effect at `lg` and up.
   */
  tucked?: boolean;
  /** The player is behind the list right now — on a phone, and tucked. Nothing in it can be reached. */
  covered?: boolean;
  /** The player's own list from the playing clip onwards, for "continue in YouTube". */
  youTubeQueue?: readonly string[];
}) {
  const progress = api.duration > 0 ? (api.currentTime / api.duration) * 100 : 0;
  // The track that's playing can be picked up and dropped on a playlist, the
  // same as any row in the crate. Desktop only, like every other drag here.
  const finePointer = useFinePointer();
  const canDrag = finePointer && current !== null;

  /*
   * Press on the title, the artist or the record and pull: the track comes
   * with you, and the Playlists tab opens so there is somewhere to drop it.
   * A plain click still does what it always did. The drag image is the
   * browser's own snapshot of these three lines — a custom image drawn from
   * an off-screen element comes out blank in some Safari versions, and this
   * is exactly what you're carrying anyway.
   */
  const onDragStart = (event: React.DragEvent<HTMLDivElement>) => {
    if (!current || !writeClipDrag(event.dataTransfer, current.key)) {
      event.preventDefault();
      return;
    }
    onTrackDragStart?.();
  };

  /** Keyboard parity for the artist and record lines, which are not <button>s. */
  const activateOnKey = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onDig();
    }
  };

  const onScrub = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const pct = Number(event.target.value) / 1000;
      if (api.duration > 0) api.seek(pct * api.duration);
    },
    [api],
  );

  /*
   * On a phone this becomes a video strip at the top of the screen, and
   * everything below it is hidden — the transport lives in MobileBar at thumb
   * height, and the rest in the player sheet.
   *
   * The video cannot move to a sheet: an iframe that changes parent reloads,
   * and the clip with it. YouTube's IFrame API terms ask that the player stay
   * visible at 200x200 or larger and unobscured while it plays, so in the
   * listening views — the collection, a wantlist, search, Dig — it stays on
   * screen and the controls go to the bottom.
   *
   * `tucked` is the one exception, and it is a decision rather than an
   * oversight (client/videoStage.ts says whose, when and why). With a set open
   * the strip gives up its height and drops behind the list: `h-0` takes it
   * out of the column, `-z-10` puts it under `main`, which paints an opaque
   * background over it. The player itself is not touched — same element, same
   * 200x200, still inside the viewport — because that is the arrangement the
   * Whole list has always had, and the one known to keep playing on a phone.
   * `display: none` is not: browsers throttle a hidden frame.
   *
   * `order-first` puts it above the list on mobile; on desktop it returns to
   * the right-hand column, where none of this applies.
   */
  return (
    <aside
      className={`order-first w-full flex-col border-b border-ink-800 bg-ink-900 lg:order-0 lg:flex lg:w-[320px] lg:shrink-0 lg:border-b-0 lg:border-l ${
        tucked ? "relative -z-10 h-0 border-b-0 lg:static lg:z-auto lg:h-auto" : ""
      } ${
        /*
         * On a phone the video strip collapses entirely when nothing is
         * queued. YouTube's visibility requirement applies to a player that is
         * playing; with an empty queue there is no player content, only 200px
         * of black — and those 200px are worth four more records during
         * exactly the phase where you are browsing rather than listening.
         * Desktop keeps the panel at all times: there is room, and the empty
         * state is doing useful work as a "nothing queued" affordance.
         */
        current ? "flex" : "hidden lg:flex"
      }`}
    >
      {/*
        200px, not `min(52vw, 200px)`: on a phone under 385px wide that came
        out at 187 to 195px, and the minimum YouTube asks for is 200 by 200.
        `shrink-0` so the tucked strip's zero height cannot squeeze it.

        `inert` while it is behind the list: a frame nobody can see must not
        take focus from a keyboard or a switch, or be read out as if it were
        there. It does nothing to what the frame plays.
      */}
      <div
        inert={covered}
        className="relative mx-auto aspect-square w-[200px] shrink-0 bg-black lg:mx-0 lg:w-full"
      >
        <div className="absolute inset-0" ref={containerRef} />
        {!current && !idle && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 bg-ink-850 text-neutral-600">
            <Disc className="h-10 w-10" />
            <p className="text-xs">Nothing queued</p>
          </div>
        )}
        {!current && idle && (
          <div className="absolute inset-0 flex flex-col justify-center gap-4 bg-ink-850 px-6">
            <button
              type="button"
              onClick={idle.onShuffle}
              className="flex items-center justify-center gap-2 rounded-lg bg-accent px-4 py-2.5 text-sm font-semibold text-ink-950 hover:bg-accent-dim"
            >
              <Shuffle className="h-4 w-4" />
              {idle.shuffleLabel}
            </button>
            {idle.recent.length > 0 && (
              <div>
                <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-neutral-500">
                  Or pick up a set
                </p>
                <ul className="space-y-1">
                  {idle.recent.map((playlist) => (
                    <li key={playlist.id}>
                      <button
                        type="button"
                        onClick={() => idle.onOpenPlaylist(playlist.id)}
                        className={`flex w-full items-center gap-2 rounded-md border px-2.5 py-1.5 text-left hover:bg-ink-800 ${
                          playlist.shared ? "border-accent-alt/40" : "border-ink-700"
                        }`}
                      >
                        <span className="min-w-0 flex-1 truncate text-xs text-neutral-200">{playlist.name}</span>
                        <span className="shrink-0 font-mono text-[10px] tabular-nums text-neutral-500">
                          {playlist.tracks}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>

      {/*
        The controls scroll inside the column; the video above them doesn't
        move. Without min-h-0 + overflow the column's 940px of content pushed
        the whole page taller than a laptop screen (1027px at 1280x800 and
        1440x900), so reaching "Add to playlist" scrolled everything, header
        included, and left a blank band under the crate.

        *:shrink-0 because nothing in here may be squeezed: the column
        scrolls instead. Flex items shrink by default, and the title block's
        min-h-[52px] replaces the content-based minimum that would otherwise
        stop it — so once this column became a scroller, the block was
        crushed to 52px and its 89px of title, artist, record and "Exploring
        … ← Back to shuffle" ran under the seek bar.
      */}
      <div className="hidden min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain p-4 *:shrink-0 lg:flex">
        {/*
          The drag source is this whole block, and nothing inside it is a
          <button>: Safari and Firefox won't start a drag that begins on a
          button, so the artist and record lines are role="button" spans
          (focusable, Enter/Space work) — pressing and pulling on any of the
          three lines picks the track up in every browser. -webkit-user-drag
          makes Safari drag the element rather than a text selection.
        */}
        <div
          className={`min-h-[52px] ${canDrag ? "cursor-grab select-none active:cursor-grabbing [-webkit-user-drag:element]" : ""}`}
          draggable={canDrag}
          onDragStart={onDragStart}
          title={canDrag ? "Drag onto a playlist to add it" : undefined}
        >
          {current ? (
            <>
              <div className="flex items-start gap-2">
                <h2 className="flex-1 text-sm font-semibold leading-snug text-neutral-100">
                  {current.title}
                </h2>
                <span
                  className={`mt-0.5 shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                    current.matchKind === "track"
                      ? "bg-accent/15 text-accent"
                      : "bg-amber-400/15 text-amber-300"
                  }`}
                  title={
                    current.matchKind === "track"
                      ? "This clip was matched to a single track on the release"
                      : "Discogs attached this clip to the release, not a track — it may be a full side, album, or mix"
                  }
                >
                  {current.matchKind === "track" ? "track" : "release"}
                </span>
                {want && <WantButton want={want} variant="chip" />}
              </div>
              {/*
                The artist and the record are buttons: the natural thing to
                reach for when a track grabs you is its name, and it opens the
                whole record in running order. The Dig button and D still do
                the same — three ways in, because nobody should have to learn
                which one is right.
              */}
              <span
                role="button"
                tabIndex={0}
                onClick={onDig}
                onKeyDown={activateOnKey}
                title={canDrag ? "Open the whole record (D) — or drag onto a playlist" : "Open the whole record (D)"}
                className="block max-w-full cursor-pointer truncate text-left text-xs text-neutral-400 underline-offset-2 hover:text-neutral-100 hover:underline"
              >
                {current.artist}
              </span>
              <span
                role="button"
                tabIndex={0}
                onClick={onDig}
                onKeyDown={activateOnKey}
                title={canDrag ? "Open the whole record (D) — or drag onto a playlist" : "Open the whole record (D)"}
                className="block max-w-full cursor-pointer truncate text-left text-[11px] text-neutral-600 underline-offset-2 hover:text-neutral-300 hover:underline"
              >
                {current.releaseTitle}
                {current.year ? ` · ${current.year}` : ""}
                {current.labels[0] ? ` · ${current.labels[0]}` : ""}
              </span>
              {detour && (
                <div className="mt-1.5 flex items-center gap-2 rounded-sm border border-accent/30 bg-accent/5 px-2 py-1 text-[10px]">
                  <span className="min-w-0 flex-1 truncate text-neutral-400">
                    Exploring <span className="text-neutral-200">{detour.label}</span>
                  </span>
                  <button
                    type="button"
                    onClick={onBackToShuffle}
                    title="Back to where you were in the shuffle (B)"
                    className="shrink-0 rounded-sm px-1.5 py-0.5 font-medium text-accent hover:bg-accent/10"
                  >
                    ← Back to shuffle
                  </button>
                </div>
              )}
            </>
          ) : (
            <p className="text-xs text-neutral-600">
              Pick a track, or hit shuffle to start.
            </p>
          )}
        </div>

        {/* Scrubber */}
        <div>
          <input
            type="range"
            min={0}
            max={1000}
            value={api.duration > 0 ? Math.round(progress * 10) : 0}
            onChange={onScrub}
            disabled={!current || api.duration === 0}
            aria-label="Seek"
            aria-valuetext={`${formatTime(api.currentTime)} of ${formatTime(api.duration)}`}
          />
          <div className="mt-1 flex justify-between font-mono text-[10px] tabular-nums text-neutral-500">
            <span>{formatTime(api.currentTime)}</span>
            <span>{api.duration > 0 ? formatTime(api.duration) : "--:--"}</span>
          </div>
        </div>

        {/* Transport */}
        <div className="flex items-center justify-between">
          <button
            type="button"
            onClick={onToggleShuffle}
            aria-pressed={shuffleOn}
            title="Shuffle (S)"
            className={`rounded-md p-2 transition-colors ${
              shuffleOn ? "bg-accent/15 text-accent" : "text-neutral-500 hover:text-neutral-200"
            }`}
          >
            <Shuffle />
          </button>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={onPrev}
              title="Previous (←)"
              className="rounded-md p-2 text-neutral-300 hover:bg-ink-800 hover:text-white"
            >
              <Prev className="h-5 w-5" />
            </button>

            <button
              type="button"
              onClick={api.toggle}
              disabled={!current}
              title="Play / pause (Space)"
              className="rounded-full bg-accent p-3 text-ink-950 transition-transform hover:scale-105 disabled:opacity-30 disabled:hover:scale-100"
            >
              {api.status === "playing" ? (
                <Pause className="h-5 w-5" />
              ) : (
                <Play className="h-5 w-5" />
              )}
            </button>

            <button
              type="button"
              onClick={onNext}
              title="Next (→)"
              className="rounded-md p-2 text-neutral-300 hover:bg-ink-800 hover:text-white"
            >
              <Next className="h-5 w-5" />
            </button>
          </div>

          <button
            type="button"
            onClick={onToggleRepeat}
            aria-pressed={repeatOn}
            title="Repeat queue (R)"
            className={`rounded-md p-2 transition-colors ${
              repeatOn ? "bg-accent/15 text-accent" : "text-neutral-500 hover:text-neutral-200"
            }`}
          >
            <Repeat />
          </button>
        </div>

        {/*
          The player's message. Under the transport, not above it: it comes
          and goes by itself, and a message that arrived above would move
          Pause and Next out from under the pointer just as they were needed.
          Amber with the same mark as the phone's bar, because it is the same
          message: a track that can't be heard here, already dealt with.
        */}
        {notice && (
          <p
            role="status"
            className="flex items-start gap-1.5 rounded-sm border border-amber-400/20 bg-amber-400/10 px-2 py-1.5 text-[11px] leading-snug text-amber-200"
          >
            <NoPreview className="mt-px h-3 w-3 shrink-0" />
            <span className="min-w-0">{notice}</span>
          </p>
        )}

        <TempoPanel {...tempo} disabled={!current} />

        {/*
          Your words for this track, next to its tempo: the two things here
          that are yours rather than Discogs'. Keyed by track, so a half-typed
          tag doesn't follow you to the next one.
        */}
        {current && tags && (
          <section aria-labelledby="player-tags-title">
            <div className="mb-1.5 flex items-baseline justify-between">
              <h3
                id="player-tags-title"
                className="text-[10px] font-semibold uppercase tracking-wider text-neutral-500"
              >
                Your tags
              </h3>
              <span className="text-[10px] text-neutral-600">only you see them</span>
            </div>
            <TagEditor
              key={current.key}
              tags={tags.value}
              ranked={tags.ranked}
              onChange={tags.onChange}
              onPick={tags.onPick}
              label={`Your tags for ${current.title}`}
            />
          </section>
        )}

        {/* Volume + queue position */}
        <div className="flex items-center gap-2">
          <Volume className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
          <input
            type="range"
            min={0}
            max={100}
            value={api.volume}
            onChange={(e) => api.setVolume(Number(e.target.value))}
            aria-label="Volume"
          />
          <span className="w-8 shrink-0 text-right font-mono text-[10px] text-neutral-500">
            {api.volume}
          </span>
        </div>

        <div className="mt-auto space-y-2">
          <button
            type="button"
            onClick={onDig}
            disabled={!current}
            className={`flex w-full items-center justify-center gap-1.5 rounded-md border py-2 text-xs font-medium transition-colors disabled:opacity-40 ${
              digging
                ? "border-accent/60 bg-accent/15 text-accent"
                : "border-ink-700 bg-ink-850 text-neutral-300 hover:border-ink-600 hover:text-white"
            }`}
            title="Everything this record connects to (D)"
          >
            <Compass className="h-3.5 w-3.5" />
            {digging ? "Digging" : "Dig from this"}
            <kbd className="ml-1 rounded-sm bg-ink-800 px-1 font-mono text-[10px] text-neutral-500">D</kbd>
          </button>

          {/*
            One tap to your current set — named on the button — and Other…
            beside it for any other one. Before there's a set to name, the
            button is the picker, and the first choice becomes the set.
          */}
          <div className="flex gap-1.5">
            <button
              type="button"
              onClick={onAddToPlaylist}
              disabled={!current}
              title={`${addTo ? `Add to ${addTo}` : "Add to playlist"} (A)`}
              className="flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md border border-ink-700 bg-ink-850 px-2 py-2 text-xs font-medium text-neutral-300 hover:border-ink-600 hover:text-white disabled:opacity-40"
            >
              <Plus className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 truncate">{addTo ? `Add to ${addTo}` : "Add to playlist"}</span>
              <kbd className="ml-1 shrink-0 rounded-sm bg-ink-800 px-1 font-mono text-[10px] text-neutral-500">A</kbd>
            </button>
            {addTo && (
              <button
                type="button"
                onClick={onChoosePlaylist}
                disabled={!current}
                title="Add to another playlist (Shift+A)"
                className="shrink-0 rounded-md border border-ink-700 bg-ink-850 px-2.5 py-2 text-xs text-neutral-400 hover:border-ink-600 hover:text-white disabled:opacity-40"
              >
                Other…
              </button>
            )}
          </div>

          <div className={`grid gap-2 ${current?.videoId ? "grid-cols-2" : "grid-cols-1"}`}>
            <ShareButton track={current} variant="wide" />
            {/* The clip in YouTube itself, for the notes people keep there. */}
            <YouTubeLink videoId={current?.videoId} />
          </div>

          {/*
            Where the queue is counted is where the rest of it can be taken to
            YouTube's own app — the way to a locked screen and a car's buttons.
            A few words on a line that was already here, not another button.
          */}
          <p className="flex flex-wrap items-center justify-center gap-x-1.5 text-center font-mono text-[10px] text-neutral-600">
            <span>
              {queueLength > 0
                ? `${queuePosition + 1} / ${queueLength} in queue`
                : "queue empty"}
            </span>
            <YouTubeQueueLink ids={youTubeQueue} variant="inline" className="before:mr-1.5 before:text-neutral-700 before:content-['·']" />
          </p>

          {/* Beside the record it describes, linking to that record's page. */}
          {current && isReleaseId(current.releaseId) && (
            <p className="text-center text-[10px] text-neutral-600">
              <DiscogsCredit href={releaseUrl(current.releaseId)} />
            </p>
          )}
        </div>
      </div>
    </aside>
  );
}
