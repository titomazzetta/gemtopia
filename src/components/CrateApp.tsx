"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  BpmSource,
  Playable,
  Playlist,
  PlaylistItemRow,
  ReleaseDetail,
  Source,
  SyncState,
  TrackMeta,
} from "@/lib/types";
import {
  clearLegacyPlaylists,
  getAllDetails,
  getLegacyPlaylists,
  getListedAt,
  getSummaries,
  getSyncState,
  isMigrated,
  markMigrated,
  nuke,
} from "@/client/db";
import {
  ApiError,
  authApi,
  collectionApi,
  insightsApi,
  playlistsApi,
  prefsApi,
  releasesApi,
  setCsrfToken,
  trackMetaApi,
  wantlistApi,
  type InsightsResponse,
} from "@/client/api";
import type { FacetKey } from "./Filters";
import { needsListing, needsSync } from "@/client/crateFreshness";
import { scaleReading, type ScaleFactor } from "@/client/bpmScaling";
import { moveEntry } from "@/client/playlistOrder";
import {
  YOUR_ORDER,
  adoptView,
  canRestore,
  entryIndexAt,
  nextView,
  viewName,
  viewPermutation,
  type PlaylistView,
  type PlaylistViewState,
} from "@/client/playlistView";
import { useCrateCache } from "@/client/useCrateCache";
import {
  buildPlayables,
  pendingPlayables,
  countSilence,
  playableOnly,
  queueFrom,
  spreadShuffle,
} from "@/client/playables";
import {
  DEFAULT_SORT,
  nextSort,
  sortItems,
  type SortKey,
  type SortState,
} from "@/client/sorting";
import { TapTempo } from "@/client/tempo";
import {
  advanceSweep,
  planSweep,
  sweepCurrentKey,
  sweepFinished,
  sweepSummary,
  TRACK_TIMEOUT_MS,
  type SweepState,
} from "@/client/bpmSweep";
import { useTempoDetector } from "@/client/useTempoDetector";
import { beginDetour, detourEnds, resumePoint, type Detour } from "@/client/detour";
import { HelpPanel } from "./HelpPanel";
import { WelcomeTour, welcomeSeen } from "./WelcomeTour";
import {
  DEFAULT_RANGE,
  RANGE_CEILING,
  RANGE_FLOOR,
  foldWindow,
  normaliseRange,
  pocketFor,
} from "@/client/bpmRange";
import { useYouTubePlayer } from "@/client/useYouTubePlayer";
import {
  applyFilters,
  computeFacets,
  emptyFilters,
  Filters,
  pivotTo,
  type FilterState,
} from "./Filters";
import { Mark } from "@/components/Mark";
import {
  analyseSequence,
  setLength,
  smoothOrder,
  DEFAULT_PITCH_PERCENT,
  DEFAULT_TRANSITION_SECONDS,
  TRANSITION_RANGE,
  type MixCheck,
} from "@/lib/mixing";
import { useLocalNumber } from "@/client/useLocalPreference";
import { DigDrawer, RecordSection } from "./DigDrawer";
import { recordQueue, runningOrder } from "@/client/recordOrder";
import { isClipDrag } from "@/client/clipDrag";
import { searchRecord } from "@/client/searchPlay";
import { PLAYLIST_FILE_MAX_BYTES, playlistFile, readPlaylistFile } from "@/client/playlistFile";
import { SyncBanner } from "./SyncBanner";
import { SetPrepBar } from "./SetPrepBar";
import { PlaylistViewBar } from "./PlaylistViewBar";
import { PullList } from "./PullList";
import { InvitePanel } from "./InvitePanel";
import { CollabPanel } from "./CollabPanel";
import { ChatPanel } from "./ChatPanel";
import { ScanSheet } from "./ScanSheet";
import { YouTubeLink, YouTubeQueueLink } from "./YouTubeLink";
import { DiscogsCredit } from "./DiscogsCredit";
import { KeepCrate } from "./KeepCrate";
import { collectionUrl, isReleaseId, releaseUrl, wantlistUrl } from "@/lib/discogs-links";
import { isCollabPlaylist, collabLine, canEditSet, canRemoveEntry } from "@/client/collabView";
import { totalUnread, unreadBadge } from "@/client/chatView";
import { InsightsPanel } from "./InsightsPanel";
import { NowPlaying } from "./NowPlaying";
import { PlaylistPanel } from "./PlaylistPanel";
import { TrackList } from "./TrackList";
import { Sheet } from "./Sheet";
import { MobileBar } from "./MobileBar";
import { WantButton, type WantHeart } from "./WantButton";
import { ShareButton } from "./ShareButton";
import { useFinePointer } from "@/client/useFinePointer";
import { useWideLayout } from "@/client/useWideLayout";
import { SET_VIEW_TUCKS_VIDEO, videoButton, videoPlacement, type VideoStage } from "@/client/videoStage";
import { currentNotice, noPreviewNotice, passedOverNotice, GONE_REASON, SKIP_NOTICE_MS } from "@/client/playerNotice";
import { fromHereOn, queueIndexOf, windowFor, PICKED_PLAYS_ALONE, type QueueWindow } from "@/client/playerQueue";
import { ownershipFrom, wantlistHeart } from "@/client/ownership";
import { promote, orderByRecent } from "@/client/recentPlaylists";
import {
  describeAdoption,
  describePartialAdoption,
} from "@/client/adopt";
import { DiscogsSearch } from "./DiscogsSearch";
import { RecordOnlyCard } from "./RecordOnlyCard";
import { TagEditor } from "./TagEditor";
import { useTrackTags } from "@/client/useTrackTags";
import { forgetResume, readResume, resumePlan, writeResume, RESUME_WRITE_EVERY_MS, type ResumePlan } from "@/client/resume";
import { forgetSearch } from "@/client/searchMemory";
import { knownFolders, listedBeforeFolders, withFolders } from "@/client/folders";
import { forgetFolderPreference, readFolderPreference, writeFolderPreference } from "@/client/folderPreference";
import { suggestTags, TAGS_PER_TRACK, withTags } from "@/lib/tags";
import { isClipKey, isTrackOnlyKey } from "@/lib/clipKey";
import type { SearchHit } from "@/lib/discogs";
import {
  ChatIcon,
  Compass,
  CopyIcon,
  ListIcon,
  VideoIcon,
  Metronome,
  Refresh,
  Search,
  SelectIcon,
  Shuffle,
  UnreadBadge,
  Users,
} from "./Icons";
import { SelectionBar } from "./SelectionBar";
import {
  addedMessage,
  inOrder,
  moveBlock,
  NO_SELECTION,
  planAdd,
  planPutBack,
  planRemove,
  presentOnly,
  putBackMessage,
  removedMessage,
  selectAll,
  selectRange,
  taggedMessage,
  toggleKey,
  type Selection,
  type TakenRow,
} from "@/client/selection";
import { PLAYLIST_MAX_TRACKS } from "@/lib/limits";

type Rail = "filters" | "playlists" | "insights";

/** One empty list for every track without tags, so props don't change identity. */
const NO_TAGS: readonly string[] = [];

type NewEntry = Omit<PlaylistItemRow, "position">;

/**
 * A playable becomes a stored entry. Position comes from array order.
 *
 * A record-only track (a tracklist entry with no clip, key `123:t.B2`) goes
 * in with no video — it's part of the set, the player skips it. Returns null
 * for anything else without a clip: a whole record still loading, or one with
 * no tracklist at all. The server would refuse those anyway — `validation.ts`
 * requires the key and video to agree — but a 400 at the end of a drag is a
 * much worse way to learn that than the + button simply not being offered.
 */
function toEntry(item: Playable): NewEntry | null {
  const recordOnly = item.silence === "record-only" && isTrackOnlyKey(item.key);
  if (item.videoId === null && !recordOnly) return null;
  return {
    clipKey: item.key,
    releaseId: item.releaseId,
    videoId: recordOnly ? null : item.videoId,
    title: item.title.slice(0, 400),
    artist: item.artist.slice(0, 400),
    releaseTitle: item.releaseTitle.slice(0, 400),
    year: item.year,
  };
}

/** What the add-to-playlist picker is open for. */
interface PickerState {
  title: "Add to playlist" | "Merge into";
  items: readonly Playable[];
  /** Under the title: the track, "4 ticked tracks", "Melon Ball EP · all 4 tracks". */
  about: string;
  /** The ticks in the open playlist, so that set holds them all already. */
  fromSelection: boolean;
  /** A set that can't be the target: the one being merged into another. */
  excludeId: string | null;
}

/** Why you can't add to a set you're only listening on. */
function listenOnly(playlist: Playlist): string {
  return `You're listening on “${playlist.name}” — ask ${playlist.owner} if you'd like to add to it`;
}

/** An already-stored row, ready to send back. */
function reEntry(row: PlaylistItemRow): NewEntry {
  return {
    clipKey: row.clipKey,
    releaseId: row.releaseId,
    videoId: row.videoId,
    title: row.title,
    artist: row.artist,
    releaseTitle: row.releaseTitle,
    year: row.year,
  };
}

export function CrateApp({
  username,
  csrfToken,
  canInvite = false,
}: {
  username: string;
  csrfToken: string;
  /** Named in ADMIN_USERNAMES. Only shows the menu item; the API checks for itself. */
  canInvite?: boolean;
}) {
  setCsrfToken(csrfToken);

  /* ---------------- data ---------------- */
  /**
   * Everything about what you own and how fresh that knowledge is, in one
   * place — see client/useCrateCache.ts. This used to be six useState calls
   * and two useCallbacks inline, mixed in among five other concerns.
   */
  const crate = useCrateCache(username);
  const {
    details,
    addedAt,
    folderIds,
    folders,
    sourceIds,
    sync,
    loading,
    pending,
    runSync,
    prioritize,
    adopt,
    markCollected,
    markWanted,
    learnDuration,
    setSync,
  } = crate;

  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  /*
   * Playlist ids, most recently added-to first. Session-scoped and in memory
   * on purpose: "the list I was just adding to" is a fact about the last ten
   * minutes, not a preference. Persisting it would let a playlist you touched
   * once last month outrank the one you made this morning.
   */
  const [recentPlaylists, setRecentPlaylists] = useState<string[]>([]);
  /** Ids added to during this visit of the picker, so rows can confirm. */
  const [justAdded, setJustAdded] = useState<Set<string>>(new Set());
  const [trackMeta, setTrackMeta] = useState<Map<string, TrackMeta>>(new Map());
  const [source, setSource] = useState<Source>("collection");

  /* ---------------- view ---------------- */
  const [rail, setRail] = useState<Rail>("filters");
  const [filters, setFilters] = useState<FilterState>(emptyFilters);
  /*
   * The Folder filter is a standing choice (client/folderPreference.ts): put
   * back at boot, written whenever it changes. Read after mount so the
   * server's HTML and the first client render agree. The note names its
   * account: someone else's is not read, and the write below replaces it.
   */
  useEffect(() => {
    const kept = readFolderPreference(username);
    if (!kept) return;
    setFilters((current) => ({ ...current, folders: kept.folders, hideFolders: kept.hide }));
  }, [username]);
  useEffect(() => {
    writeFolderPreference({ folders: filters.folders, hide: filters.hideFolders }, username);
  }, [filters.folders, filters.hideFolders, username]);
  const [activePlaylistId, setActivePlaylistId] = useState<string | null>(null);
  /** A mouse or trackpad: hover, drag and keyboard hints apply. */
  const finePointer = useFinePointer();
  /** The desktop layout (lg): search lives in the middle column there. */
  const isDesktop = useWideLayout();

  /*
   * Collection or wantlist — the same on a phone and a desktop. The phone's
   * "Play from" sheet used to set the source and nothing else, so the first
   * time you opened your wantlist there it said "Nothing cached… hit refresh"
   * and waited, while the desktop toggle checked and synced it.
   */
  const switchSource = useCallback(
    (value: Source) => {
      setSource(value);
      setActivePlaylistId(null);
      void (async () => {
        const state = await getSyncState(username, value);
        setSync(state);
        // Same rule as boot. This used to be its own inline copy,
        // in the pre-fix form that never re-checked a finished sync.
        if (needsSync(state)) runSync(value);
      })();
    },
    [username, setSync, runSync],
  );

  /** Which playlist's pull list is open, if any. An id, so it never reopens on another playlist. */
  const [pullListFor, setPullListFor] = useState<string | null>(null);
  /**
   * Phone only: you asked to see the video in the set that is open
   * (client/videoStage.ts). It lasts for this visit to the set: see where it
   * is cleared, below, once the open set is known.
   */
  const [videoAsked, setVideoAsked] = useState(false);
  /*
   * Opening another set — or the same one again after the collection — starts
   * with its list full-height: the ask was about that visit. Adjusted while
   * rendering, the way React's own notes suggest for state that follows
   * something else; an effect would paint the video for a frame first.
   */
  const [videoAskedIn, setVideoAskedIn] = useState(activePlaylistId);
  if (videoAskedIn !== activePlaylistId) {
    setVideoAskedIn(activePlaylistId);
    setVideoAsked(false);
  }
  /** Why the last clip was skipped, held for a few seconds (client/playerNotice.ts). */
  const [skipNotice, setSkipNotice] = useState<{ text: string; from: string } | null>(null);
  const skipNoticeTimer = useRef<number | null>(null);
  const [invitesOpen, setInvitesOpen] = useState(false);
  /** Phone only: whether set prep (and the view chips) are unfolded. */
  const [prepOpen, setPrepOpen] = useState(false);
  /** The playlist whose collaborate panel is open. */
  const [collabFor, setCollabFor] = useState<string | null>(null);
  const [chatFor, setChatFor] = useState<string | null>(null);
  /** A record-only track that was tapped: details and a tap pad. */
  const [recordCard, setRecordCard] = useState<Playable | null>(null);
  /*
   * How the open playlist is being *looked at* — never how it is stored.
   * Remembered against the playlist it was chosen for, so opening any other
   * playlist (or coming back later) lands on "Your order" without an effect
   * having to reset anything.
   */
  const [viewChoice, setViewChoice] = useState<{
    playlistId: string;
    state: PlaylistViewState;
  } | null>(null);
  /**
   * The order from just before the last "Keep this order" or "Smooth order",
   * for one step of undo. Only ever restored as a pure reorder — see
   * `canRestore` in client/playlistView.ts.
   */
  const [lastOrder, setLastOrder] = useState<{
    playlistId: string;
    entries: NewEntry[];
    label: string;
  } | null>(null);
  /**
   * What the last "take out" took, and where each row stood — for one step of
   * undo. Put back into the set as it is *now* (client/selection planPutBack),
   * so undoing never removes what somebody else added in the meantime.
   */
  const [lastRemoval, setLastRemoval] = useState<{
    playlistId: string;
    taken: TakenRow<NewEntry>[];
  } | null>(null);
  /** `undo`: this message is about a remove, and offers to put it back. */
  const [toast, setToast] = useState<{ text: string; undo: boolean } | null>(null);
  /** The add-to-playlist picker, open for one track, a selection, a record or a whole set. */
  const [picker, setPicker] = useState<PickerState | null>(null);

  /*
   * Which bottom sheet is open on a phone. One at a time, by construction —
   * the whole point of the mobile layout is that the screen shows one thing.
   * Desktop never reads this; the rail and the aside are always visible there.
   */
  const [sheet, setSheet] = useState<
    "none" | "filters" | "player" | "source" | "search"
  >("none");
  /**
   * What the Discogs panel opens with. Carried across from the crate search so
   * that "not in your crate" leads straight into the same words typed against
   * Discogs, rather than making you type them a second time.
   */
  const [searchSeed, setSearchSeed] = useState("");
  /** Photos of records being identified (ScanSheet), or null. */
  const [scanFiles, setScanFiles] = useState<File[] | null>(null);
  /*
   * Desktop: Discogs search takes the middle column, like Dig — the left rail
   * was 300px, which cut off titles and tracklists. Once opened it stays
   * mounted (hidden when closed), so closing it to look at a playlist and
   * coming back finds the same results.
   */
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchMounted, setSearchMounted] = useState(false);

  /*
   * Column sort for the crate. Null means the list's own order, which for a
   * crate is a shuffle — so clearing the sort has to be reachable, and
   * `nextSort` makes the third click on a column do exactly that.
   */
  const [sort, setSort] = useState<SortState | null>(null);

  /** Deck pitch range, in percent. Drives every mixability calculation. */
  const [pitchPercent, setPitchPercent] = useState(DEFAULT_PITCH_PERCENT);

  /*
   * Average blend length, in seconds, used only to estimate how long a set
   * runs. Kept in this browser rather than against the account: it is a
   * display assumption about your own mixing style, it changes nothing anyone
   * else can see, and it is not worth a schema migration or a round trip.
   *
   * (Deck pitch range *is* server-side, because it changes which transitions
   * are reported as playable. That is data about the set; this is decoration.)
   */
  const [transitionSeconds, changeBlend] = useLocalNumber(
    "gemtopia:blend",
    DEFAULT_TRANSITION_SECONDS,
    TRANSITION_RANGE,
  );

  /* ---------------- digging ---------------- */
  const [digTarget, setDigTarget] = useState<Playable | null>(null);
  /**
   * Releases previewed from outside the collection. Kept separate from
   * `details` so they are playable and searchable by key, but never leak into
   * the crate listing or the facet counts — the crate is what you own.
   */
  const [externalDetails, setExternalDetails] = useState<ReleaseDetail[]>([]);

  /* ---------------- insights ---------------- */
  const [insights, setInsights] = useState<Record<string, InsightsResponse>>({});
  const [insightsLoading, setInsightsLoading] = useState(false);
  const [insightsError, setInsightsError] = useState<string | null>(null);

  /* ---------------- playback ---------------- */
  /*
   * The queue starts empty, and that is the whole reason opening Gemtopia is
   * silent.
   *
   * `current` is derived from it, and the effect that calls `api.load(...,
   * autoplay)` does nothing while `current` is null — so the only things that
   * ever start audio are the five user actions that fill this queue: shuffle,
   * play a list, play a row, preview a search result, and the BPM sweep.
   * There is no restore-last-session path on purpose.
   *
   * Worth knowing before changing this line: delegating `autoplay` to the
   * player's origin in next.config.ts does NOT make the page play on load.
   * Permissions Policy uses "autoplay" to mean "may this frame start audio
   * without a gesture *inside that frame*" — and since every press of our own
   * transport is a gesture on this page rather than in the iframe, every play
   * the app performs is "autoplay" by that definition. The grant is what lets
   * the buttons work at all. Starting on load would be this line, not that
   * header.
   */
  const [queue, setQueue] = useState<Playable[]>([]);
  const [queueIndex, setQueueIndex] = useState(0);
  /**
   * Set while you are exploring a record away from the shuffle. Holds where
   * you left so the shuffle can pick up again — see client/detour.ts.
   */
  const [detour, setDetour] = useState<Detour<Playable> | null>(null);
  const [showKeys, setShowKeys] = useState(false);
  /*
   * The welcome tour, once per browser. Opened from an effect rather than
   * the initial state: the server renders this component too, and has no
   * idea what this browser has seen, so deciding during render would make
   * the first client render disagree with the server's.
   */
  const [tourOpen, setTourOpen] = useState(false);
  useEffect(() => {
    if (welcomeSeen()) return;
    const timer = window.setTimeout(() => setTourOpen(true), 400);
    return () => window.clearTimeout(timer);
  }, []);
  const [shuffleOn, setShuffleOn] = useState(true);
  const [repeatOn, setRepeatOn] = useState(true);

  const current = queue[queueIndex] ?? null;

  // Mirrored into a ref so keyboard handlers and the tempo detector's commit
  // callback can read the current track without being re-created on every
  // track change. Written in an effect, never during render.
  const currentRef = useRef<Playable | null>(null);
  useEffect(() => {
    currentRef.current = current;
  }, [current]);

  const say = useCallback((message: string) => {
    const shown = { text: message, undo: false };
    setToast(shown);
    window.setTimeout(() => setToast((t) => (t === shown ? null : t)), 2800);
  }, []);

  /**
   * A message with Undo on it, after a remove. It stays longer than a plain
   * one: there is something to read and then something to reach for.
   */
  const sayWithUndo = useCallback((message: string) => {
    const shown = { text: message, undo: true };
    setToast(shown);
    window.setTimeout(() => setToast((t) => (t === shown ? null : t)), 7000);
  }, []);

  /**
   * A clip that will never play is about to be skipped, or has just been
   * passed over: keep the reason, with the track's name, for long enough to
   * read. The player's own message goes the moment the next clip loads, which
   * is about a second later.
   */
  const holdNotice = useCallback((text: string, from: string) => {
    setSkipNotice({ text, from });
    if (skipNoticeTimer.current !== null) window.clearTimeout(skipNoticeTimer.current);
    skipNoticeTimer.current = window.setTimeout(() => {
      skipNoticeTimer.current = null;
      setSkipNotice(null);
    }, SKIP_NOTICE_MS);
  }, []);
  const noteSkip = useCallback(
    (reason: string, title?: string) => holdNotice(noPreviewNotice(title ?? currentRef.current?.title ?? "", reason), reason),
    [holdNotice],
  );
  useEffect(
    () => () => {
      if (skipNoticeTimer.current !== null) window.clearTimeout(skipNoticeTimer.current);
    },
    [],
  );

  /* ================= your tags ================= */

  // Private words for your tracks ("deep", "opening"): lib/tags.ts.
  const trackTags = useTrackTags(say);

  /* ================= BPM catalogue ================= */

  /*
   * A BPM you log also becomes the set's BPM on every playlist you're on that
   * holds that record (server: repo.shareBpmWithSets). Those playlists show
   * the set's number, so reload them once the tapping settles — not on every
   * tap — and only when the record is actually in one.
   */
  const playlistsRef = useRef<Playlist[]>([]);
  useEffect(() => {
    playlistsRef.current = playlists;
  }, [playlists]);
  const setBpmRefresh = useRef<number | null>(null);
  const refreshSetBpm = useCallback((clipKey: string) => {
    if (!playlistsRef.current.some((p) => p.items.includes(clipKey))) return;
    if (setBpmRefresh.current !== null) window.clearTimeout(setBpmRefresh.current);
    setBpmRefresh.current = window.setTimeout(() => {
      setBpmRefresh.current = null;
      playlistsApi.list().then(setPlaylists).catch(() => {});
    }, 1500);
  }, []);

  const saveMeta = useCallback(
    async (entry: TrackMeta) => {
      // Optimistic: the DB has precedence rules that may reject the write
      // (a tap always beats an auto reading), so we reconcile on next load.
      setTrackMeta((previous) => {
        const next = new Map(previous);
        next.set(entry.clipKey, { ...previous.get(entry.clipKey), ...entry });
        return next;
      });
      try {
        await trackMetaApi.save([entry]);
        if (entry.bpm !== null) refreshSetBpm(entry.clipKey);
      } catch (error) {
        console.warn("[bpm] save failed", error);
        if (error instanceof ApiError && error.status !== 429) {
          say("Could not save that BPM.");
        }
      }
    },
    [say, refreshSetBpm],
  );

  // Mirrored so clearBpm can restore a failed delete without depending on
  // trackMeta and being rebuilt on every reading that lands.
  const trackMetaRef = useRef<Map<string, TrackMeta>>(new Map());
  useEffect(() => {
    trackMetaRef.current = trackMeta;
  }, [trackMeta]);

  /*
   * Which playlists currently have a live share link.
   *
   * Held here rather than on the Playlist type because the *token* must never
   * reach the client list endpoint — a list call that returned every token
   * would mean one compromised response leaked every share link at once. The
   * URL is returned exactly once, by the call that mints it, and after that
   * the client knows only that sharing is on.
   */
  const [sharedIds, setSharedIds] = useState<Set<string>>(new Set());

  const sharePlaylist = useCallback(
    async (id: string, shared: boolean) => {
      try {
        const result = await playlistsApi.setShared(id, shared);

        setSharedIds((previous) => {
          const next = new Set(previous);
          if (result.shared) next.add(id);
          else next.delete(id);
          return next;
        });

        if (result.shared && result.shareUrl) {
          try {
            await navigator.clipboard.writeText(result.shareUrl);
            say("Link copied. Anyone with it can read this set.");
          } catch {
            // Clipboard needs a permission some browsers withhold; the link
            // is useless if the user cannot get at it, so show it.
            window.prompt("Share this link:", result.shareUrl);
          }
        } else {
          say("Link revoked. It will not work again.");
        }
      } catch (error) {
        say(
          error instanceof ApiError ? error.message : "Could not change sharing.",
        );
      }
    },
    [say],
  );

  /* ---------------- tempo sweep ---------------- */

  /*
   * Measuring a whole list unattended. See client/bpmSweep for why this is
   * scoped to a list rather than "analyse my collection".
   *
   * The sweep is advanced by *events* — a reading landing, or a timeout firing
   * — not by an effect watching state. An effect that compared trackMeta
   * against the current track would re-run on every reading anywhere in the
   * app, and would need setState in its body, which is the pattern
   * `react-hooks/set-state-in-effect` exists to stop.
   */
  const [sweep, setSweep] = useState<SweepState | null>(null);
  const sweepRef = useRef<SweepState | null>(null);
  const sweepTimer = useRef<number | null>(null);

  /*
   * The sweep reads everything it needs through refs.
   *
   * The reason is ordering: the engine has to exist before `onDetectorCommit`,
   * because a reading landing is what advances it — but the things it acts on
   * (the visible list, the player) are set up further down the component. A ref
   * holding a *callback* would solve that and did, briefly, until the linter
   * pointed out it is a mutable binding pretending to be a stable one. Refs
   * holding *data*, written in effects and read inside callbacks, are the
   * honest version of the same idea: the engine is genuinely stable, and every
   * value it reads is genuinely current.
   */
  const playableByKeyRef = useRef<Map<string, Playable>>(new Map());
  const pauseRef = useRef<() => void>(() => {});

  const clearSweepTimer = useCallback(() => {
    if (sweepTimer.current !== null) {
      window.clearTimeout(sweepTimer.current);
      sweepTimer.current = null;
    }
  }, []);

  const stopSweep = useCallback(
    (final: SweepState | null, reason?: string) => {
      clearSweepTimer();
      setSweep(null);
      sweepRef.current = null;
      pauseRef.current();
      if (final) {
        say(reason ? `${reason} — ${sweepSummary(final)}` : sweepSummary(final));
      }
    },
    [clearSweepTimer, say],
  );

  /**
   * Move to the next track, or stop. Stable: reads refs, closes over nothing.
   *
   * A named function expression rather than an arrow, because it recurses —
   * skipping a track that has vanished means immediately advancing again. An
   * arrow would have to refer to `advanceSweepTo` from inside its own
   * initialiser, which is a temporal-dead-zone reference that happens to work
   * only because the call is deferred. `step` binds inside the expression and
   * is correct rather than lucky.
   */
  const advanceSweepTo = useCallback(
    function step(next: SweepState) {
      clearSweepTimer();

      if (sweepFinished(next)) {
        stopSweep(next, "Done");
        return;
      }

      setSweep(next);
      sweepRef.current = next;

      const key = sweepCurrentKey(next);
      const track = key ? playableByKeyRef.current.get(key) : null;

      // The track went away — a filter changed, or a resync dropped the clip.
      // Skip rather than stall.
      if (!track) {
        step(advanceSweep(next, "failed"));
        return;
      }

      setQueue([track]);
      setQueueIndex(0);

      sweepTimer.current = window.setTimeout(() => {
        const running = sweepRef.current;
        // Only fire if the sweep is still waiting on the track this timer was
        // set for; a reading may have landed and moved it on already.
        if (!running || sweepCurrentKey(running) !== key) return;
        step(advanceSweep(running, "failed"));
      }, TRACK_TIMEOUT_MS);
    },
    [clearSweepTimer, stopSweep],
  );

  // A sweep must not outlive the component, or its timer fires into nothing.
  useEffect(() => {
    return () => {
      if (sweepTimer.current !== null) window.clearTimeout(sweepTimer.current);
    };
  }, []);

  const tapper = useRef(new TapTempo());
  const [tapCount, setTapCount] = useState(0);

  /**
   * `at` is the input event's own timestamp, on the same clock as
   * performance.now(). Without it every tap is timed when the handler runs,
   * which drifts with whatever else the page is doing that frame — rendering
   * a list, garbage collection — and that jitter lands straight in the tempo.
   */
  const handleTap = useCallback((at?: number) => {
    const item = currentRef.current;
    if (!item) return;

    const estimate = tapper.current.tap(at);
    setTapCount(tapper.current.count);
    if (!estimate) return;

    void saveMeta({
      clipKey: item.key,
      bpm: estimate.bpm,
      bpmSource: "tap",
      bpmConfidence: estimate.confidence,
      musicalKey: null,
      rating: null,
      cueNote: null,
    });
  }, [saveMeta]);

  const onDetectorCommit = useCallback(
    (estimate: { bpm: number; confidence: number }) => {
      const item = currentRef.current;
      if (!item) return;

      void saveMeta({
        clipKey: item.key,
        bpm: estimate.bpm,
        bpmSource: "auto",
        bpmConfidence: estimate.confidence,
        musicalKey: null,
        rating: null,
        cueNote: null,
      });

      // A reading landing is what moves a sweep along — but only if it is a
      // reading for the track the sweep is actually waiting on. Music played
      // by hand mid-sweep must not count as progress.
      const running = sweepRef.current;
      if (running && sweepCurrentKey(running) === item.key) {
        advanceSweepTo(advanceSweep(running, "measured"));
      }
    },
    [saveMeta, advanceSweepTo],
  );

  /*
   * Which octave detection reports in.
   *
   * Your range lives in this browser like the blend length does: it is a
   * listening preference, not data about the set. The record's genre pocket,
   * when Discogs tags one, takes precedence — see client/bpmRange.ts for why,
   * and for what the 70–160 default costs on untagged DnB and dubstep.
   */
  const [rangeLow, setRangeLow] = useLocalNumber("gemtopia:bpm-low", DEFAULT_RANGE.low, {
    min: RANGE_FLOOR,
    max: RANGE_CEILING,
  });
  const [rangeHigh, setRangeHigh] = useLocalNumber("gemtopia:bpm-high", DEFAULT_RANGE.high, {
    min: RANGE_FLOOR,
    max: RANGE_CEILING,
  });
  const tempoRange = useMemo(
    () => normaliseRange(rangeLow, rangeHigh) ?? DEFAULT_RANGE,
    [rangeLow, rangeHigh],
  );
  const changeTempoRange = useCallback(
    (low: number, high: number) => {
      // Refused ranges keep the last good one rather than writing garbage.
      const next = normaliseRange(low, high);
      if (!next) return;
      setRangeLow(next.low);
      setRangeHigh(next.high);
    },
    [setRangeLow, setRangeHigh],
  );
  const tempoPocket = useMemo(
    () => (current ? pocketFor(current.styles, current.genres) : null),
    [current],
  );
  const fold = useMemo(() => foldWindow(tempoRange, tempoPocket), [tempoRange, tempoPocket]);

  const detector = useTempoDetector({ onCommit: onDetectorCommit, fold });
  // The hook's `start` is stable; the object around it is not.
  const startDetector = detector.start;

  const scaleBpm = useCallback(
    (factor: ScaleFactor) => {
      const item = currentRef.current;
      if (!item) return;

      // The arithmetic and the limits live in client/bpmScaling.ts, where a
      // test can reach them. A null bpm with no refusal means there was
      // nothing to scale, which is not an error worth a message.
      const { bpm, refusal } = scaleReading(
        trackMeta.get(item.key)?.bpm ?? item.bpm,
        factor,
      );
      if (bpm === null) {
        if (refusal) say(refusal);
        return;
      }

      void saveMeta({
        clipKey: item.key,
        bpm,
        // A deliberate correction is a manual reading — it must outrank
        // whatever the detector decides next time it hears this track.
        bpmSource: "manual",
        bpmConfidence: 1,
        musicalKey: null,
        rating: null,
        cueNote: null,
      });
    },
    [trackMeta, saveMeta, say],
  );

  /**
   * Forget this track's reading, on the server as well as here.
   *
   * This used to clear the local map only, and said so in the toast — which
   * was honest but not much use: the value came straight back on reload, and
   * because an automatic reading only replaces another automatic reading when
   * it is *more confident*, a confidently wrong number could not be re-measured
   * at all. You could tap over it, or live with it.
   */
  const clearBpm = useCallback(() => {
    const item = currentRef.current;
    if (!item) return;

    const previousEntry = trackMetaRef.current.get(item.key);

    setTrackMeta((previous) => {
      const next = new Map(previous);
      next.delete(item.key);
      return next;
    });

    void (async () => {
      try {
        await trackMetaApi.forget(item.key);
        refreshSetBpm(item.key);
        say("Reading cleared. Play it through, or tap T.");
      } catch (error) {
        // Put it back rather than leave the UI claiming something the server
        // does not agree with.
        if (previousEntry) {
          setTrackMeta((previous) => {
            const next = new Map(previous);
            next.set(item.key, previousEntry);
            return next;
          });
        }
        say(
          error instanceof ApiError ? error.message : "Could not clear that BPM.",
        );
      }
    })();
  }, [say, refreshSetBpm]);

  /* ================= boot ================= */

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        await crate.reload();

        const [serverPlaylists, meta, prefs, state] = await Promise.all([
          playlistsApi.list().catch(() => [] as Playlist[]),
          trackMetaApi.list().catch(() => [] as TrackMeta[]),
          prefsApi.get().catch(() => ({ pitchPercent: DEFAULT_PITCH_PERCENT })),
          getSyncState(username, "collection"),
        ]);
        if (cancelled) return;

        setPlaylists(serverPlaylists);
        // Arriving from a join link: open the playlist that was just joined.
        // Only an id that is in this person's own list is honoured.
        try {
          const url = new URL(window.location.href);
          const wanted = url.searchParams.get("playlist");
          if (wanted && serverPlaylists.some((p) => p.id === wanted)) {
            setActivePlaylistId(wanted);
            setRail("playlists");
          }
          if (wanted) {
            url.searchParams.delete("playlist");
            window.history.replaceState(null, "", url.pathname + url.search);
          }
        } catch {
          // No URL API: open the crate as usual.
        }
        setTrackMeta(new Map(meta.map((m) => [m.clipKey, m])));
        setPitchPercent(prefs.pitchPercent);
        crate.setSync(state);

        // Lift v1's browser-local playlists into the account, once.
        if (!(await isMigrated(username))) {
          const legacy = await getLegacyPlaylists();
          if (legacy.length > 0) {
            const cached = await getAllDetails();
            const byKey = new Map(
              buildPlayables(cached).map((p) => [p.key, p] as const),
            );
            const payload = legacy
              .map((list) => ({
                name: list.name,
                entries: list.items
                  .map((key) => byKey.get(key))
                  .filter((p): p is Playable => Boolean(p))
                  .map(toEntry)
                  .filter((entry): entry is NewEntry => entry !== null),
              }))
              .filter((list) => list.entries.length > 0);

            if (payload.length > 0) {
              const result = await playlistsApi.importAll(payload);
              if (!cancelled) {
                setPlaylists(result.playlists);
                say(`Moved ${result.imported} playlist(s) into your account.`);
              }
            }
            await clearLegacyPlaylists();
          }
          await markMigrated(username);
        }

        // The rule lives in client/crateFreshness.ts, where it can be tested.
        // It has been wrong once already, and nothing failed when it was.
        if (needsSync(state)) runSync("collection");
      } catch (error) {
        console.error("[boot]", error);
        if (!cancelled) say("Could not open your crate. Try reloading.");
      } finally {
        if (!cancelled) crate.setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      crate.cancelSync();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ================= derived ================= */

  const bpmByClip = useMemo(() => {
    const map = new Map<string, number>();
    for (const [key, meta] of trackMeta) {
      if (meta.bpm !== null) map.set(key, meta.bpm);
    }
    return map;
  }, [trackMeta]);

  /*
   * Every record the app can show: what is detailed and playable (or known to
   * be silent), plus what the listing knows about but the sync has not reached
   * yet, as "loading" rows. The second half is what makes a first sync
   * searchable from its first minute.
   */
  const allPlayables = useMemo(() => {
    const built = buildPlayables([...details, ...externalDetails], bpmByClip, addedAt);
    const detailed = new Set(details.map((d) => d.id));
    const all = pending.length === 0 ? built : [...built, ...pendingPlayables(pending, detailed)];
    // Your tags ride along like BPMs do, so search, the Tags filter and the
    // rows all read them off the track; your Discogs folders the same way.
    return withFolders(withTags(all, trackTags.byKey), folderIds, folders);
  }, [details, externalDetails, bpmByClip, addedAt, pending, trackTags.byKey, folderIds, folders]);

  const byKey = useMemo(() => {
    const map = new Map<string, Playable>();
    for (const item of allPlayables) map.set(item.key, item);
    return map;
  }, [allPlayables]);

  const detailById = useMemo(() => {
    const map = new Map<number, ReleaseDetail>();
    for (const detail of details) map.set(detail.id, detail);
    return map;
  }, [details]);

  /**
   * Tracklists for any record you can hear, owned or previewed. Only for
   * showing a record's running order — never for crate facts like counts or
   * filters, which stay on `detailById` so a preview cannot leak into them.
   */
  const recordDetailById = useMemo(() => {
    const map = new Map(detailById);
    for (const detail of externalDetails) if (!map.has(detail.id)) map.set(detail.id, detail);
    return map;
  }, [detailById, externalDetails]);

  /**
   * The record the current track is on, in running order — for the phone's
   * player sheet, where "what else is on this EP" should be one tap from the
   * track that is playing, not behind the dig drawer.
   */
  const currentRecord = useMemo(
    () =>
      current
        ? runningOrder(current, recordDetailById.get(current.releaseId) ?? null, allPlayables)
        : null,
    [current, recordDetailById, allPlayables],
  );

  const pool = useMemo(
    () => allPlayables.filter((p) => sourceIds[source].has(p.releaseId)),
    [allPlayables, sourceIds, source],
  );

  const facets = useMemo(() => computeFacets(pool), [pool]);

  const filtered = useMemo(() => applyFilters(pool, filters), [pool, filters]);

  const activePlaylist = useMemo(
    () => playlists.find((p) => p.id === activePlaylistId) ?? null,
    [playlists, activePlaylistId],
  );

  /**
   * Playlist rows resolve through the local cache when possible (so they carry
   * artwork, styles and BPM), and fall back to the denormalised row stored on
   * the server when a release has not been synced on this device yet.
   */
  const playableFor = useCallback(
    (entry: PlaylistItemRow): Playable => {
      // The set's BPM — the same number everyone on a shared playlist sees —
      // over your own catalogue's, when the set has one.
      const cached = byKey.get(entry.clipKey);
      if (cached) {
        return entry.bpm !== null && entry.bpm !== undefined ? { ...cached, bpm: entry.bpm } : cached;
      }
      return {
        key: entry.clipKey,
        releaseId: entry.releaseId,
        videoId: entry.videoId,
        // The server stores a video exactly when the key is a clip's, so an
        // entry without one is a record-only track and nothing else.
        silence: entry.videoId === null ? "record-only" : null,
        // A playlist row that never synced on this device has no collection
        // date to report, and inventing one would put it at the top of a
        // recently-added sort it does not belong in.
        addedAt: null,
        title: entry.title,
        artist: entry.artist,
        releaseTitle: entry.releaseTitle,
        year: entry.year,
        genres: [],
        styles: [],
        labels: [],
        thumb: "",
        country: null,
        formats: [],
        duration: null,
        // A record-only key carries its tracklist position: `123:t.B2`.
        position: entry.videoId === null ? (entry.clipKey.split(":t.")[1] ?? null) : null,
        bpm: entry.bpm ?? bpmByClip.get(entry.clipKey) ?? null,
        matchKind: entry.videoId === null ? "track" : "release",
        ...(trackTags.byKey.has(entry.clipKey) ? { tags: trackTags.byKey.get(entry.clipKey) } : {}),
      };
    },
    [byKey, bpmByClip, trackTags.byKey],
  );

  const playlistItems = useMemo(
    () => (activePlaylist ? activePlaylist.entries.map(playableFor) : []),
    [activePlaylist, playableFor],
  );

  const playlistView: PlaylistViewState =
    activePlaylist && viewChoice?.playlistId === activePlaylist.id
      ? viewChoice.state
      : YOUR_ORDER;
  const inYourOrder = playlistView.view === "yours";
  /** Whether you can change the open set at all — not on one you're only listening on. */
  const canChangeSet = activePlaylist ? canEditSet(activePlaylist.role) : true;

  /** Indices into the stored entries, in the order they are shown. */
  const viewOrder = useMemo(
    () => viewPermutation(playlistItems, playlistView),
    [playlistItems, playlistView],
  );

  /*
   * A playlist keeps its own order — that order is the set, and the transition
   * checks between consecutive rows only mean anything while the displayed
   * order is the stored one. So the crate's column sort never applies here;
   * playlists get views instead (client/playlistView.ts), which change what
   * is shown and never what is stored.
   */
  /*
   * How many filters are actually narrowing the crate. Drives the badge on the
   * mobile Filters button — the one thing that stops a filter sheet becoming a
   * place where you leave something on by accident and then wonder where half
   * your records went. The search box is excluded: it is visible on screen, so
   * it needs no badge to be discoverable.
   */
  const activeFilterCount = useMemo(() => {
    let count = 0;
    for (const key of [
      "tags",
      "folders",
      "artists",
      "genres",
      "styles",
      "labels",
      "countries",
      "formats",
      "decades",
    ] as const) {
      count += filters[key].length;
    }
    if (filters.yearFrom !== null || filters.yearTo !== null) count += 1;
    if (filters.bpmFrom !== null || filters.bpmTo !== null) count += 1;
    if (filters.tracksOnly) count += 1;
    if (filters.withBpmOnly) count += 1;
    return count;
  }, [filters]);

  const visible = useMemo(
    () =>
      activePlaylist
        ? /*
           * A playlist's stored order is never re-sorted. A view only changes
           * what is shown, through `viewOrder`, and "Your order" is the
           * identity.
           */
          viewOrder
            .map((index) => playlistItems[index])
            .filter((item): item is Playable => Boolean(item))
        : sortItems(filtered, sort ?? DEFAULT_SORT),
    [activePlaylist, playlistItems, viewOrder, filtered, sort],
  );

  /*
   * Split so the header can say what "1,500 tracks" now means, given that
   * unplayable records are among them. The two silent kinds are counted
   * separately because they lead somewhere different: no-audio is permanent
   * and there is nothing to do about it, whereas not-loaded is one refresh
   * away from working.
   */
  const silence = useMemo(() => countSilence(visible), [visible]);

  /* ================= picking several ================= */

  /*
   * Ticked tracks (client/selection.ts), for what's on screen — the crate of
   * one source, or one playlist. Switching to another starts clean, and
   * coming back doesn't bring old ticks back with it: the state is reset
   * during the render that sees the switch (React's pattern for state that
   * follows a value), not in an effect a frame later.
   */
  const selectionContext = activePlaylist ? `playlist:${activePlaylist.id}` : `crate:${source}`;
  const [selectionState, setSelectionState] = useState<{
    context: string;
    keys: Selection;
    /** Select mode: a tap ticks instead of playing (the phone's way in). */
    selecting: boolean;
    /** The last row ticked, where a Shift-click run starts. */
    anchor: string | null;
  }>({ context: "", keys: NO_SELECTION, selecting: false, anchor: null });
  const [selectionSeenIn, setSelectionSeenIn] = useState(selectionContext);
  if (selectionSeenIn !== selectionContext) {
    setSelectionSeenIn(selectionContext);
    setSelectionState({ context: "", keys: NO_SELECTION, selecting: false, anchor: null });
  }
  const selectionHere = selectionState.context === selectionContext;
  const selecting = selectionHere && selectionState.selecting;
  /** What there is to pick from: the open playlist's tracks, or this source's crate. */
  const selectionPool = activePlaylist ? playlistItems : pool;
  /** Ticks for tracks still here; one a collaborator took out drops away by itself. */
  const selectedKeys = useMemo(
    () =>
      selectionHere
        ? presentOnly(selectionState.keys, selectionPool.map((item) => item.key))
        : NO_SELECTION,
    [selectionHere, selectionState.keys, selectionPool],
  );
  /** The ticked tracks, in the order on screen, then any a filter is hiding. */
  const selectedItems = useMemo(
    () => inOrder(selectedKeys, visible, selectionPool),
    [selectedKeys, visible, selectionPool],
  );
  const visibleKeys = useMemo(() => visible.map((item) => item.key), [visible]);
  const shownTicked = useMemo(
    () => visibleKeys.reduce((n, key) => (selectedKeys.has(key) ? n + 1 : n), 0),
    [visibleKeys, selectedKeys],
  );

  const updateSelection = useCallback(
    (
      change: (state: { keys: Selection; anchor: string | null }) => Partial<{
        keys: Selection;
        selecting: boolean;
        anchor: string | null;
      }>,
    ) => {
      setSelectionState((previous) => {
        const base =
          previous.context === selectionContext
            ? previous
            : { context: selectionContext, keys: NO_SELECTION, selecting: false, anchor: null };
        return { ...base, ...change(base) };
      });
    },
    [selectionContext],
  );

  const selectRow = useCallback(
    (index: number, how: "toggle" | "range") => {
      const key = visibleKeys[index];
      if (key === undefined) return;
      updateSelection((state) => ({
        keys:
          how === "range"
            ? selectRange(state.keys, visibleKeys, state.anchor, key)
            : toggleKey(state.keys, key),
        anchor: key,
      }));
    },
    [visibleKeys, updateSelection],
  );

  /** The header's box and the bar's "All": tick everything shown, or untick it. */
  const tickAllShown = useCallback(
    (all: boolean) => {
      updateSelection((state) => {
        if (all) return { keys: selectAll(state.keys, visibleKeys) };
        const next = new Set(state.keys);
        for (const key of visibleKeys) next.delete(key);
        return { keys: next };
      });
    },
    [visibleKeys, updateSelection],
  );

  const clearSelection = useCallback(() => {
    setSelectionState({ context: "", keys: NO_SELECTION, selecting: false, anchor: null });
  }, []);

  /** The Select buttons: into select mode, or out of it (which unticks everything). */
  const toggleSelecting = useCallback(() => {
    if (selecting) clearSelection();
    else updateSelection(() => ({ selecting: true }));
  }, [selecting, clearSelection, updateSelection]);

  const selectionActive = selecting || selectedKeys.size > 0;

  /*
   * Key -> playable for whatever is on screen, so the sweep can find the next
   * track by key without scanning the list each time. Built from `visible`
   * because that is exactly the set a sweep covers: a playlist when one is
   * open, the filtered crate otherwise. That is what makes one feature serve
   * both "measure this set" and "chip away at the collection a style at a
   * time" — the second is the first, pointed at a filter.
   */
  const playableByKey = useMemo(
    () => new Map(visible.map((item) => [item.key, item] as const)),
    [visible],
  );

  // Feed the sweep engine, which reads these rather than closing over them.
  useEffect(() => {
    playableByKeyRef.current = playableByKey;
  }, [playableByKey]);

  /**
   * Start a sweep over what is on screen, or stop the one that is running.
   *
   * Pressed cold, Measure turns Detect on itself — the same tab-audio picker
   * Detect shows — and sweeps once the audio is flowing. It used to answer
   * "Turn on Detect first", a button whose only effect was to send you to
   * another button. The press is still the user gesture getDisplayMedia
   * needs, because the picker opens inside the same click.
   */
  const startSweep = useCallback(() => {
    if (sweepRef.current) {
      stopSweep(sweepRef.current, "Stopped");
      return;
    }

    if (detector.status !== "listening") {
      if (!finePointer) {
        say("Measure needs desktop Chrome, which can read the tab's audio.");
        return;
      }
      say("Pick this tab and tick “Share tab audio” — Measure starts once it can hear.");
      sweepAfterDetect.current = true;
      void startDetector("tab");
      return;
    }

    const plan = planSweep(
      visible,
      (key) => trackMetaRef.current.get(key)?.bpm ?? null,
    );

    if (plan.keys.length === 0) {
      say(
        plan.skipped > 0
          ? `Every track here already has a tempo (${plan.skipped}).`
          : "Nothing here to measure.",
      );
      return;
    }

    say(
      `Measuring ${plan.keys.length} track${plan.keys.length === 1 ? "" : "s"}` +
        (plan.skipped > 0 ? ` · skipping ${plan.skipped} already done` : ""),
    );
    // A sweep drives the queue itself, one track at a time. Left in place, a
    // detour would see each one-track queue "end" and pull you back to the
    // shuffle mid-sweep.
    setDetour(null);
    advanceSweepTo(plan);
  }, [advanceSweepTo, detector.status, startDetector, finePointer, say, stopSweep, visible]);

  // The press that turned Detect on wanted a sweep: start it once it hears.
  const sweepAfterDetect = useRef(false);
  const startSweepRef = useRef(startSweep);
  useEffect(() => {
    startSweepRef.current = startSweep;
  }, [startSweep]);
  useEffect(() => {
    if (!sweepAfterDetect.current) return;
    if (detector.status === "listening") {
      sweepAfterDetect.current = false;
      startSweepRef.current();
    } else if (detector.status === "denied" || detector.status === "error") {
      sweepAfterDetect.current = false;
    }
  }, [detector.status]);

  /**
   * Set-prep analysis for the open playlist. Recomputed on every reorder,
   * which is cheap: it is one subtraction and one division per adjacent pair.
   */
  const sequenceReport = useMemo(
    () =>
      activePlaylist
        ? analyseSequence(
            playlistItems.map((item) => item.bpm),
            pitchPercent,
          )
        : null,
    [activePlaylist, playlistItems, pitchPercent],
  );

  const transitions = useMemo(() => {
    const map = new Map<number, MixCheck>();
    if (!sequenceReport) return map;
    for (const step of sequenceReport.steps) map.set(step.index, step.check);
    return map;
  }, [sequenceReport]);

  const currentMeta = current ? trackMeta.get(current.key) ?? null : null;
  const currentBpm = currentMeta?.bpm ?? current?.bpm ?? null;

  /* ================= player ================= */

  /** A "loading" record that was tapped; plays itself when the sync lands it. */
  const waitingFor = useRef<number | null>(null);
  /** Key of the clip last handed to the player, so a re-render never reloads it. */
  const lastLoaded = useRef<string | null>(null);
  /**
   * A clip to cue rather than play, at a position: the one that was on the
   * decks before the page reloaded (client/resume.ts). Consumed by the load
   * effect for that one clip; anything chosen after plays as usual.
   */
  const pendingResume = useRef<{ key: string; position: number } | null>(null);
  /**
   * The clip about to be loaded was picked by hand from somewhere that is not
   * a set: it starts by itself, at once (client/playerQueue.ts,
   * PICKED_PLAYS_ALONE). Set by `loadQueue`, used by the next load and no
   * other — what the queue moves on to afterwards goes to the player as a list.
   */
  const pickedAlone = useRef(false);

  /**
   * Back to the shuffle from a record you were exploring. Picks up at the
   * track after the one you left — see resumePoint for why not the same one.
   */
  const endDetour = useCallback(() => {
    if (!detour) return;
    const resume = resumePoint(detour, repeatOn);
    setDetour(null);
    if (!resume) return;
    setQueue(resume.queue);
    setQueueIndex(resume.index);
    lastLoaded.current = null;
  }, [detour, repeatOn]);

  const advance = useCallback(
    (delta: number) => {
      // Moving on is not picking: whatever comes next goes to the player as a list.
      pickedAlone.current = false;
      // Running off the end of a record you went to explore means you have
      // heard it: go back to the shuffle rather than wrapping round the EP.
      if (detour && detourEnds(queueIndex, delta, queue.length)) {
        endDetour();
        return;
      }
      setQueueIndex((index) => {
        const next = index + delta;
        if (next < 0) return repeatOn && queue.length > 0 ? queue.length - 1 : 0;
        if (next >= queue.length) return repeatOn ? 0 : index;
        return next;
      });
    },
    [queue.length, queueIndex, repeatOn, detour, endDetour],
  );

  /*
   * The stretch of the queue YouTube's player was last given
   * (client/playerQueue.ts). The player moves through it by itself — when a
   * clip ends, when a button on a car or a lock screen is pressed — and
   * `followPlayer` is how the app keeps up.
   */
  const loadedWindow = useRef<QueueWindow | null>(null);
  const queueRef = useRef<Playable[]>(queue);
  useEffect(() => {
    queueRef.current = queue;
  }, [queue]);

  const followPlayer = useCallback((at: number, passed: number[], kept: readonly string[]) => {
    const given = loadedWindow.current;
    if (!given) return;
    // Clips it went over because YouTube no longer has them: say which.
    const notice = passedOverNotice(passed.map((i) => given.titles[i] ?? ""));
    if (notice !== null) holdNotice(notice, GONE_REASON);
    const index = queueIndexOf(given, at, queueRef.current);
    if (index === null) return; // not in the queue any more: the next thing chosen will load
    /*
     * The player is already on it, so there is nothing to load — unless it
     * has reached the last clip it has with more of the queue beyond, where
     * its own "next" would only start the clip again. Then the mark is left
     * clear and the effect below hands it a new stretch, while the clip is
     * still starting.
     */
    const again = windowFor(queueRef.current, index, given, kept);
    lastLoaded.current = again !== null && again.window === given ? (given.keys[at] ?? null) : null;
    setQueueIndex(index);
  }, [holdNotice]);

  // The newest `advance`, for a skip that is decided now and made in a moment.
  const advanceRef = useRef(advance);
  useEffect(() => {
    advanceRef.current = advance;
  }, [advance]);

  const { containerRef, api } = useYouTubePlayer({
    onEnded: () => advance(1),
    onUnplayable: (reason, at) => {
      /*
       * Which clip: the player says, as a place in the stretch it was given.
       * Not "the current one" — the player may have gone to this clip by
       * itself a moment ago, from a button outside the page, and the page has
       * not drawn that yet.
       */
      const given = loadedWindow.current;
      const known = at !== null && given !== null && given.keys[at] !== undefined;
      const failed = known ? (given.keys[at] as string) : (currentRef.current?.key ?? null);
      noteSkip(reason, known ? (given.titles[at] ?? "") : undefined);
      // Skip in a moment — unless something else has moved the queue by then:
      // the player going on by itself, or a tap. Two skips for one dead clip
      // would lose the record after it.
      window.setTimeout(() => {
        if ((currentRef.current?.key ?? null) === failed) advanceRef.current(1);
      }, 900);
    },
    onMoved: followPlayer,
  });


  // The sweep pauses through a ref, because it is defined before the player.
  useEffect(() => {
    pauseRef.current = api.pause;
  }, [api]);
  useEffect(() => {
    if (!api.ready || !current) return;
    if (lastLoaded.current === current.key) return;
    // Nothing to load. Reaching here at all means a silent record got into the
    // queue, which advance() and shuffleNow() are supposed to prevent; the
    // guard is here as well because the failure mode otherwise is the player
    // silently continuing to show the previous track as if it were this one.
    if (current.videoId === null) return;
    // The stretch of the queue around it goes to the player with it: the one
    // it already has, when that still holds this clip.
    const cut = windowFor(queue, queueIndex, loadedWindow.current, api.playable);
    if (cut === null) return;
    lastLoaded.current = current.key;
    loadedWindow.current = cut.window;
    // Picking up after a reload: cued where it was, not started. A reload is
    // not a tap, and phones refuse autoplay without one anyway.
    const resume = pendingResume.current?.key === current.key ? pendingResume.current : null;
    pendingResume.current = null;
    const alone = PICKED_PLAYS_ALONE && pickedAlone.current;
    pickedAlone.current = false;
    // The titles go with it so a stall can name the record rather than
    // reporting an error code that does not exist on this path.
    api.load({
      ids: cut.window.ids,
      titles: cut.window.titles,
      at: cut.at,
      autoplay: resume === null,
      startSeconds: resume?.position,
      alone,
    });
  }, [api, current, queue, queueIndex]);

  /*
   * A new track, however it came to be the current one — chosen here, or
   * reached by the player on its own: throw away the tempo evidence gathered
   * for the one before. Separate from loading, because a track the player
   * moved to by itself is never loaded by us.
   */
  const heardKey = useRef<string | null>(null);
  useEffect(() => {
    const key = current?.key ?? null;
    if (key === heardKey.current) return;
    heardKey.current = key;
    if (key === null) return;
    detector.reset();
    tapper.current.reset();
    setTapCount(0);
  }, [current, detector]);

  /*
   * A clip Discogs gave no runtime for: the first time it plays, YouTube
   * reports one, and it's kept with the record (useCrateCache.learnDuration)
   * so the length column and the set's total have it from then on.
   */
  useEffect(() => {
    if (!current || current.videoId === null || current.duration !== null) return;
    if (!(api.duration > 0) || lastLoaded.current !== current.key) return;
    learnDuration(current.releaseId, current.videoId, api.duration);
  }, [api.duration, current, learnDuration]);

  /**
   * The only door into the queue. Silent records are filtered out here rather
   * than at each call site, and the index is re-derived because a position in
   * the list on screen is not a position in the queue once rows are dropped.
   */
  /**
   * Put a queue on the decks. Returns false when nothing in it can play, having
   * already said why. Shared by the two ways in: choosing something new, and
   * exploring a record.
   */
  const loadQueue = useCallback(
    (items: Playable[], index: number, picked: boolean = false): boolean => {
      if (items.length === 0) return false;

      const plan = queueFrom(items, index);
      const target = items[index];
      if (target?.silence === "record-only") {
        // Nothing to play: show where it is on the record, and a tap pad.
        setRecordCard(target);
        return false;
      }
      if (target?.silence === "loading") {
        /*
         * Still in the sync queue. Tapping it is the clearest possible signal
         * of what to fetch next, so it goes to the front, and it plays by
         * itself once it lands — the tap was the request.
         */
        prioritize([target.releaseId], source);
        waitingFor.current = target.releaseId;
        say(`Fetching ${target.title} from Discogs next — it'll start in a moment.`);
        return false;
      }
      if (plan === null) {
        say(
          target?.silence === "not-loaded"
            ? `${target.title} hasn't finished syncing — hit refresh to fetch it.`
            : target?.silence === "no-audio"
              ? `Discogs has no audio for ${target.title}.`
              : "Nothing here can be played.",
        );
        return false;
      }

      setQueue(plan.queue);
      setQueueIndex(plan.index);
      lastLoaded.current = null;
      waitingFor.current = null;
      pickedAlone.current = picked;
      return true;
    },
    [say, prioritize, source],
  );

  /**
   * The only door into the queue for *choosing something new* — a row, a
   * playlist, a shuffle. Choosing something new ends any detour: you have left
   * the shuffle on purpose, and "back" would take you somewhere you no longer
   * want to be.
   */
  const playFrom = useCallback(
    (items: Playable[], index: number, picked: boolean = false) => {
      if (loadQueue(items, index, picked)) setDetour(null);
    },
    [loadQueue],
  );

  /*
   * A tapped "loading" record, once the sync has fetched it: play the record
   * from its first track. If Discogs turned out to have no audio for it, say
   * so instead — the tap deserves an answer either way.
   */
  useEffect(() => {
    const releaseId = waitingFor.current;
    if (releaseId === null) return;
    const rows = allPlayables.filter((p) => p.releaseId === releaseId);
    if (rows.length === 0 || rows.some((p) => p.silence === "loading")) return;
    waitingFor.current = null;
    const first = rows.find((p) => p.videoId !== null);
    if (!first) {
      // No clips, but a tracklist: show its first track, record only.
      const onRecord = rows.find((p) => p.silence === "record-only");
      if (onRecord) setRecordCard(onRecord);
      else say(`Discogs has no audio for ${rows[0]?.title ?? "that record"}.`);
      return;
    }
    const order = runningOrder(first, recordDetailById.get(releaseId) ?? null, allPlayables, null);
    const queue = recordQueue(order);
    playFrom(queue.length > 0 ? queue : [first], 0, true);
  }, [allPlayables, recordDetailById, playFrom, say]);

  /*
   * The sync is quiet when it's routine (a thin line, see SyncBanner), so
   * the one thing worth saying out loud is said when it lands: how many new
   * records came in. Said once per run, and only for a run that fetched any.
   */
  const lastSyncStatus = useRef<SyncState["status"] | null>(null);
  useEffect(() => {
    const previous = lastSyncStatus.current;
    lastSyncStatus.current = sync?.status ?? null;
    if (!sync || sync.status !== "done" || previous === "done" || previous === null) return;
    const fresh = sync.fresh ?? 0;
    if (fresh === 0) return;
    const where = sync.source === "wantlist" ? "wantlist" : "collection";
    say(
      fresh === sync.total
        ? `Your ${where} is ready — ${fresh.toLocaleString()} record${fresh === 1 ? "" : "s"}.`
        : `${fresh.toLocaleString()} new record${fresh === 1 ? "" : "s"} in your ${where}.`,
    );
  }, [sync, say]);

  /*
   * Your wantlist's membership, kept current in the background while you're
   * in your collection — the listing only, one Discogs request per hundred
   * wants, no tracklists. It's what lets a search put your wants second and
   * the heart know a record is already wanted on a device that has never
   * opened wantlist mode. Runs once per visit at most (the rule in
   * crateFreshness.needsListing decides whether it's due at all).
   *
   * It waits for the crate's own *listing* to finish, not for the whole
   * sync: the details phase of a first sync on a big collection runs for
   * minutes, and until this had run every heart in search said "not wanted"
   * about records that were — the first bug a friend reported from a new
   * phone. A wantlist listing is one request per hundred wants, a second
   * apart; the details loop already pauses itself on a rate limit.
   */
  const wantlistListed = useRef(false);
  const { refreshListing, refreshFolders } = crate;
  useEffect(() => {
    if (loading || wantlistListed.current || source !== "collection") return;
    if (sync && (sync.status === "listing" || sync.status === "paused")) return;
    wantlistListed.current = true;
    void (async () => {
      // Your folders' names first (one request; the chips are blank without
      // them), then the wantlist's membership.
      try {
        const fresh = await refreshFolders();
        // A folder renamed or removed on Discogs would leave its old name in
        // the standing choice, selecting nothing anyone can see.
        setFilters((current) => {
          const kept = knownFolders(current.folders, fresh);
          if (kept.length === current.folders.length) return current;
          return { ...current, folders: kept, hideFolders: kept.length > 0 && current.hideFolders };
        });
      } catch (error) {
        console.warn("[folders]", error);
      }
      try {
        const [listedAt, state] = await Promise.all([
          getListedAt(username, "wantlist"),
          getSyncState(username, "wantlist"),
        ]);
        if (needsListing(listedAt, state)) await refreshListing("wantlist");
      } catch (error) {
        console.warn("[listing] wantlist", error);
      }
      // A crate listed before folders were read has none recorded: read the
      // listing again, once (one request per hundred records, no tracklists),
      // so the Folder filter doesn't wait for the next sync to come due.
      try {
        if (listedBeforeFolders(await getSummaries(username, "collection"))) await refreshListing("collection");
      } catch (error) {
        console.warn("[listing] collection", error);
      }
    })();
  }, [loading, source, sync, username, refreshListing, refreshFolders]);

  /*
   * Searching or filtering during a first sync: whatever matches and is still
   * loading jumps the queue, so the records you are looking for are the next
   * ones to become playable. A hint only — it never starts a sync.
   */
  useEffect(() => {
    if (activePlaylist || (activeFilterCount === 0 && !filters.query.trim())) return;
    const wanted = filtered
      .filter((p) => p.silence === "loading")
      .slice(0, 48)
      .map((p) => p.releaseId);
    if (wanted.length > 0) prioritize(wanted, source, { start: false });
  }, [filtered, activeFilterCount, filters.query, activePlaylist, prioritize, source]);

  /**
   * Explore a record without losing your place. Saves where the shuffle was,
   * plays the record in running order, and returns when it ends or on Back.
   */
  const playRecord = useCallback(
    (items: Playable[], index: number, label: string) => {
      const saved = { queue, index: queueIndex };
      if (!loadQueue(items, index, true)) return;
      setDetour((existing) => beginDetour(existing, saved.queue, saved.index, label));
      // B is a key: only worth saying where there's a keyboard.
      say(`Exploring ${label} — ${finePointer ? "B or " : ""}Back to shuffle returns you`);
    },
    [loadQueue, queue, queueIndex, say, finePointer],
  );

  /**
   * Play a record found in a Discogs search, from the clip that was tapped.
   * Played as a detour, like exploring a record from Dig, so Back to shuffle
   * returns you. A record you don't own joins the previews so its running
   * order, dig and player sheet all work — exactly as a Dig preview does.
   */
  const playFromSearch = useCallback(
    (release: ReleaseDetail, startKey: string) => {
      const clips = buildPlayables([release], bpmByClip).filter((p) => p.videoId !== null);
      if (clips.length === 0) {
        say(`Discogs has no audio for ${release.title}.`);
        return;
      }
      if (!detailById.has(release.id)) {
        setExternalDetails((previous) =>
          previous.some((d) => d.id === release.id) ? previous : [...previous, release].slice(-60),
        );
      }
      const record = searchRecord(release, null, bpmByClip);
      const queue = record?.queue ?? clips;
      const at = queue.findIndex((p) => p.key === startKey);
      if (at >= 0) {
        playRecord(queue, at, release.title);
        return;
      }
      // A full-side rip or mix: not a track on the record, so it plays alone.
      const extra = clips.find((p) => p.key === startKey);
      playRecord(extra ? [extra] : queue, 0, release.title);
    },
    [bpmByClip, detailById, playRecord, say],
  );

  const shuffleNow = useCallback(() => {
    const scope = playableOnly(activePlaylist ? playlistItems : filtered);
    if (scope.length === 0) {
      say("Nothing here can be played — loosen the filters.");
      return;
    }
    setShuffleOn(true);
    playFrom(spreadShuffle(scope), 0);
    say(`Shuffling ${scope.length.toLocaleString()} clips`);
  }, [activePlaylist, playlistItems, filtered, playFrom, say]);

  /* ================= playlists ================= */

  const refreshPlaylists = useCallback(async () => {
    setPlaylists(await playlistsApi.list());
  }, []);

  /*
   * Collaborative playlists change while you look at them. While one is open,
   * pick up other people's edits when the app comes back into view and every
   * 20 seconds otherwise — cheap (one request), and it means an edit you make
   * is usually against the latest version, so the 409 path stays rare.
   */
  const collabOpen = Boolean(activePlaylist && isCollabPlaylist(activePlaylist));

  /*
   * Unread chat, from anyone else, counted by the server against how far you
   * have read on any device (repo.markChatRead), and refreshed with the
   * playlists — every 20s with a shared one open, every minute otherwise.
   * Shown as a count on the chat button, on each playlist in the list, and
   * by the logo, so a message lands somewhere you'll see it even when that
   * playlist isn't open.
   */
  const unreadChatIds = useMemo(
    () => new Set(playlists.filter((p) => p.unread > 0).map((p) => p.id)),
    [playlists],
  );
  const unreadTotal = useMemo(() => totalUnread(playlists), [playlists]);

  // The tab title carries the count too: "(3) Gemtopia".
  useEffect(() => {
    document.title = unreadTotal > 0 ? `(${unreadBadge(unreadTotal)}) Gemtopia` : "Gemtopia";
  }, [unreadTotal]);

  /** Open the shared playlist with unread messages, and its chat. */
  /**
   * Show a playlist — from anywhere. Picking one is a request to look at it,
   * so whatever is covering the main column (Dig, an EP you were exploring)
   * steps aside. Playback is left alone: a record you were previewing keeps
   * playing, and Back to shuffle still knows where you were.
   */
  const openPlaylist = useCallback((id: string) => {
    setActivePlaylistId(id);
    setDigTarget(null);
    setSearchOpen(false);
  }, []);

  const openUnreadChat = useCallback(() => {
    const id = playlists.find((p) => unreadChatIds.has(p.id))?.id;
    if (!id) return;
    openPlaylist(id);
    setChatFor(id);
  }, [playlists, unreadChatIds, openPlaylist]);

  const chatUnread = activePlaylist && collabOpen ? activePlaylist.unread : 0;
  /*
   * With a shared playlist open, every 20 seconds (above). With shared
   * playlists but none open, every minute — enough to light the chat dot by
   * the logo without the cost of watching closely.
   */
  const watchCollab = useMemo(() => playlists.some(isCollabPlaylist), [playlists]);
  useEffect(() => {
    if (collabOpen || !watchCollab) return;
    const refresh = () => {
      if (document.visibilityState === "visible") {
        playlistsApi.list().then(setPlaylists).catch(() => {});
      }
    };
    const timer = window.setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [collabOpen, watchCollab]);
  useEffect(() => {
    if (!collabOpen) return;
    const refresh = () => {
      if (document.visibilityState === "visible") {
        playlistsApi.list().then(setPlaylists).catch(() => {});
      }
    };
    const timer = window.setInterval(refresh, 20_000);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [collabOpen]);

  const createPlaylist = useCallback(
    async (name: string, seeds: readonly Playable[] = []) => {
      const plan = planAdd([], seeds, toEntry, PLAYLIST_MAX_TRACKS);
      if (seeds.length > 0 && plan.entries.length === 0) {
        say(
          seeds.length === 1
            ? `${seeds[0]?.title} hasn't loaded from Discogs yet, so it can't go in a playlist.`
            : "Those haven't synced from Discogs yet, so they can't go in a playlist.",
        );
        return;
      }
      try {
        const playlist = await playlistsApi.create(name, plan.entries);
        setPlaylists((previous) => [playlist, ...previous]);
        /*
         * A set started with tracks is the set you are building: the next A or
         * + goes to it in one tap, as it would after picking an existing set.
         * Without this the picker came back for the second track, as if the
         * set you had named a moment ago were not the obvious answer. A set
         * made empty, from the rail, has had nothing added to it yet, so it
         * does not jump the queue.
         */
        if (plan.entries.length > 0) setRecentPlaylists((r) => promote(r, playlist.id));
        if (seeds.length === 0) say(`Created "${name}"`);
        else if (seeds.length === 1) say(`Started "${name}" with ${seeds[0]?.title}`);
        else {
          const skipped = plan.already + plan.notReady + plan.overflow;
          say(
            `Started "${name}" with ${plan.entries.length} tracks` +
              (skipped > 0 ? ` · ${skipped} couldn't go in` : ""),
          );
        }
      } catch (error) {
        say(error instanceof ApiError ? error.message : "Could not create that.");
      }
    },
    [say],
  );

  /*
   * Several tracks into one playlist, in one save: the ones it already holds
   * are skipped, so are the ones that can't be entries yet, and it stops at
   * the playlist's size limit. One request, so a shared set's chat gets one
   * line for the lot (chat.activityNotes) and a collaborator's edit landing
   * at the same moment is refused (409) rather than overwritten.
   */
  const addManyToPlaylist = useCallback(
    async (playlistId: string, items: readonly Playable[]) => {
      const playlist = playlists.find((p) => p.id === playlistId);
      if (!playlist) return;
      if (!canEditSet(playlist.role)) {
        say(listenOnly(playlist));
        return;
      }
      const plan = planAdd(playlist.items, items, toEntry, PLAYLIST_MAX_TRACKS);
      if (plan.entries.length === 0) {
        say(addedMessage(playlist.name, plan, PLAYLIST_MAX_TRACKS));
        return;
      }
      try {
        const updated = await playlistsApi.update(playlistId, {
          entries: [...playlist.entries.map(reEntry), ...plan.entries],
          version: playlist.version,
        });
        setPlaylists((previous) => previous.map((p) => (p.id === updated.id ? updated : p)));
        say(addedMessage(playlist.name, plan, PLAYLIST_MAX_TRACKS));
      } catch (error) {
        say(error instanceof ApiError ? error.message : "Could not add those.");
        if (error instanceof ApiError && (error.status === 409 || error.status === 404)) {
          playlistsApi.list().then(setPlaylists).catch(() => {});
        }
      }
    },
    [playlists, say],
  );

  const addToPlaylist = useCallback(
    async (playlistId: string, item: Playable) => {
      const playlist = playlists.find((p) => p.id === playlistId);
      if (!playlist) return;
      if (!canEditSet(playlist.role)) {
        say(listenOnly(playlist));
        return;
      }
      if (playlist.items.includes(item.key)) {
        say(`Already in "${playlist.name}"`);
        return;
      }
      const entry = toEntry(item);
      if (entry === null) {
        say(`${item.title} hasn't loaded from Discogs yet, so it can't go in a playlist.`);
        return;
      }
      try {
        const updated = await playlistsApi.update(playlistId, {
          entries: [...playlist.entries.map(reEntry), entry],
          version: playlist.version,
        });
        setPlaylists((previous) =>
          previous.map((p) => (p.id === updated.id ? updated : p)),
        );
        say(`Added “${item.title}” to ${playlist.name}`);
      } catch (error) {
        say(error instanceof ApiError ? error.message : "Could not add that.");
        // A collaborator changed it first, or it's gone: show what's true now.
        if (error instanceof ApiError && (error.status === 409 || error.status === 404)) {
          playlistsApi.list().then(setPlaylists).catch(() => {});
        }
      }
    },
    [playlists, say],
  );

  const queueForPlaylist = useCallback(
    (item: Playable | null) => {
      if (!item) return;
      /*
       * Always ask. This used to add straight to the open playlist, and to the
       * only playlist when there was one — a reasonable shortcut that became
       * wrong the moment a second list existed, and silently, which is the
       * worst way for a shortcut to break. The cost of asking is one tap; the
       * cost of not asking is a record in the wrong set and no way to notice.
       *
       * The tap is cheap because the list is ordered: whatever you added to
       * last is at the top, so the common case is tap-tap and gone.
       */
      setJustAdded(new Set());
      setPicker({
        title: "Add to playlist",
        items: [item],
        about: `${item.artist} — ${item.title}`,
        fromSelection: false,
        excludeId: null,
      });
    },
    [],
  );

  /*
   * Where one tap adds: the set you last added to on this visit, else the one
   * you have open. Neither — a fresh visit, the crate showing — and there is
   * no guess to make, so the first add asks (the picker), and that answer is
   * the target from then on.
   *
   * This is the shortcut queueForPlaylist's comment warns about, done the way
   * it says it has to be: never silent. Every button that adds this way names
   * the set it will add to ("Add to B2B at the Lot"), the toast names it
   * again, and Other… (Shift+A, Shift-click on a +) is always one step away.
   */
  const quickTarget = useMemo(() => {
    // Only a set you can add to: never one you're only listening on.
    for (const id of recentPlaylists) {
      const recent = playlists.find((p) => p.id === id);
      if (recent && canEditSet(recent.role)) return recent;
    }
    return activePlaylist && canEditSet(activePlaylist.role) ? activePlaylist : null;
  }, [recentPlaylists, playlists, activePlaylist]);

  const quickAdd = useCallback(
    (item: Playable | null, options: { choose?: boolean } = {}) => {
      if (!item) return;
      if (options.choose || !quickTarget) {
        queueForPlaylist(item);
        return;
      }
      setRecentPlaylists((r) => promote(r, quickTarget.id));
      void addToPlaylist(quickTarget.id, item);
    },
    [quickTarget, queueForPlaylist, addToPlaylist],
  );
  const addLabel = quickTarget ? `Add to ${quickTarget.name}` : "Add to playlist";

  /*
   * A whole record into a set — every track in running order, the ones with
   * no clip as record-only rows (recordOrder.recordTracks). The same rule as
   * one track: your current set in one tap, or the picker when there isn't
   * one yet or you asked to choose. One save, so a shared set's chat gets
   * one line for the record.
   */
  const quickAddMany = useCallback(
    (items: readonly Playable[], about: string, options: { choose?: boolean } = {}) => {
      if (items.length === 0) return;
      if (options.choose || !quickTarget) {
        setJustAdded(new Set());
        setPicker({ title: "Add to playlist", items, about, fromSelection: false, excludeId: null });
        return;
      }
      setRecentPlaylists((r) => promote(r, quickTarget.id));
      void addManyToPlaylist(quickTarget.id, items);
    },
    [quickTarget, addManyToPlaylist],
  );
  const addAllLabel = quickTarget ? `Add all to ${quickTarget.name}` : "Add all to a playlist";
  /** What a record's "Add all" says it's about: "Melon Ball EP · all 4 tracks". */
  const recordAbout = (releaseTitle: string, count: number) =>
    `${releaseTitle || "This record"} · all ${count.toLocaleString("en-US")} tracks`;

  /*
   * Everything in one playlist into another, keeping the first: "merge". It
   * always asks which set, with the source greyed out. The target gets one
   * ordinary save, so a shared set's rules — who may add, the size limit,
   * who's credited — all still apply, and the source isn't touched at all.
   */
  const mergePlaylist = useCallback(
    (id: string) => {
      const source = playlists.find((p) => p.id === id);
      if (!source) return;
      if (source.entries.length === 0) {
        say(`Nothing in “${source.name}” to merge yet`);
        return;
      }
      setJustAdded(new Set());
      setPicker({
        title: "Merge into",
        items: source.entries.map(playableFor),
        about: `Every track of “${source.name}” · ${source.entries.length.toLocaleString("en-US")} — it stays as it is`,
        fromSelection: false,
        excludeId: source.id,
      });
    },
    [playlists, playableFor, say],
  );
  // For the window key handler, which is registered once.
  const quickAddRef = useRef(quickAdd);
  useEffect(() => {
    quickAddRef.current = quickAdd;
  }, [quickAdd]);

  const mutateEntries = useCallback(
    async (playlist: Playlist, entries: NewEntry[]): Promise<boolean> => {
      try {
        const updated = await playlistsApi.update(playlist.id, {
          entries,
          version: playlist.version,
        });
        setPlaylists((previous) =>
          previous.map((p) => (p.id === updated.id ? updated : p)),
        );
        return true;
      } catch (error) {
        say(error instanceof ApiError ? error.message : "Could not save that.");
        void refreshPlaylists();
        return false;
      }
    },
    [say, refreshPlaylists],
  );

  const reorderPlaylist = useCallback(
    (from: number, to: number) => {
      if (!activePlaylist || from === to) return;
      // The index arithmetic lives in client/playlistOrder.ts, where a test
      // can reach it. Remove-then-insert shifts everything after `from`, so
      // the version that looks right dragging down is off by one going up.
      const entries = moveEntry(activePlaylist.entries.map(reEntry), from, to);
      // A hand edit supersedes the last Keep / Smooth: undoing past it would
      // silently throw the drag away too. And one step of undo means the last
      // thing you did, so an earlier remove's offer goes with it.
      setLastOrder(null);
      setLastRemoval(null);
      void mutateEntries(activePlaylist, entries);
    },
    [activePlaylist, mutateEntries],
  );

  const removeFromPlaylist = useCallback(
    (index: number) => {
      if (!activePlaylist) return;
      const row = activePlaylist.entries[index];
      if (!row) return;
      const { id, name } = activePlaylist;
      const taken = [{ index, entry: reEntry(row) }];
      setLastOrder(null);
      void mutateEntries(
        activePlaylist,
        activePlaylist.entries.filter((_, i) => i !== index).map(reEntry),
      ).then((saved) => {
        if (!saved) return;
        // Said only once it is saved, and named: the bin is a small target
        // on a phone, and this is how you learn which track it took.
        setLastRemoval({ playlistId: id, taken });
        sayWithUndo(removedMessage(name, { removed: 1, refused: 0 }, row.title));
      });
    },
    [activePlaylist, mutateEntries, sayWithUndo],
  );

  /** A record this device already holds, by key: the crate, the open set, or the queue. */
  const findPlayable = useCallback(
    (key: string): Playable | undefined =>
      byKey.get(key) ??
      playlistItems.find((p) => p.key === key) ??
      queue.find((p) => p.key === key),
    [byKey, playlistItems, queue],
  );

  /* ================= acting on a selection ================= */

  /*
   * Where the selection bar's one tap adds: the same set as every + button,
   * unless that's the very playlist the ticks are in — then it asks.
   */
  const bulkTarget = quickTarget && quickTarget.id !== activePlaylist?.id ? quickTarget : null;

  const addSelection = useCallback(
    (choose: boolean) => {
      if (selectedItems.length === 0) return;
      if (choose || !bulkTarget) {
        setJustAdded(new Set());
        setPicker({
          title: "Add to playlist",
          items: selectedItems,
          about: `${selectedItems.length.toLocaleString("en-US")} ticked tracks`,
          fromSelection: true,
          excludeId: null,
        });
        return;
      }
      setRecentPlaylists((r) => promote(r, bulkTarget.id));
      // The ticks stay: the same tracks often go in a second set too, or get a tag.
      void addManyToPlaylist(bulkTarget.id, selectedItems);
    },
    [selectedItems, bulkTarget, addManyToPlaylist],
  );

  /** In a playlist: how many ticked rows are yours to take out, and the plan to. */
  const removal = useMemo(() => {
    if (!activePlaylist || selectedKeys.size === 0) return null;
    return planRemove(activePlaylist.entries, selectedKeys, (entry) =>
      canRemoveEntry(activePlaylist.role, entry.addedBy, username),
    );
  }, [activePlaylist, selectedKeys, username]);

  const removeSelection = useCallback(() => {
    if (!activePlaylist || !removal) return;
    if (removal.removed === 0) {
      say(removedMessage(activePlaylist.name, removal));
      return;
    }
    if (
      removal.removed > 1 &&
      !window.confirm(`Take ${removal.removed} tracks out of “${activePlaylist.name}”?`)
    ) {
      return;
    }
    const { id, name } = activePlaylist;
    const from = selectionContext;
    const taken = removal.taken.map(({ index, entry }) => ({ index, entry: reEntry(entry) }));
    setLastOrder(null);
    void mutateEntries(activePlaylist, removal.keep.map(reEntry)).then((saved) => {
      if (!saved) return;
      setLastRemoval({ playlistId: id, taken });
      sayWithUndo(removedMessage(name, removal));
      // Only the ticks this was about: if you've moved on and started
      // ticking elsewhere while it saved, those stay.
      setSelectionState((state) =>
        state.context === from ? { context: "", keys: NO_SELECTION, selecting: false, anchor: null } : state,
      );
    });
  }, [activePlaylist, removal, mutateEntries, say, sayWithUndo, selectionContext]);

  /** Ticked rows dragged together: they land as a block, in their order. */
  const moveSelectionTo = useCallback(
    (indices: number[], slot: number) => {
      if (!activePlaylist || !inYourOrder) return;
      setLastOrder(null);
      setLastRemoval(null);
      void mutateEntries(activePlaylist, moveBlock(activePlaylist.entries.map(reEntry), indices, slot));
    },
    [activePlaylist, inYourOrder, mutateEntries],
  );

  const tagSelection = useCallback(
    (tag: string) => {
      // A row still loading from Discogs has no track key yet to hang a tag on.
      const keys = selectedItems.map((item) => item.key);
      const taggable = keys.filter(isClipKey);
      const result = trackTags.addToMany(taggable, tag);
      if (!result) {
        say("Your tags are still loading — try again in a moment.");
        return;
      }
      say(taggedMessage(result, keys.length - taggable.length, TAGS_PER_TRACK));
    },
    [selectedItems, trackTags, say],
  );

  /** Every key a drag of this row carries: its whole selection, when it's ticked. */
  const dragKeys = useCallback(
    (key: string): readonly string[] =>
      selectedKeys.has(key) && selectedKeys.size > 1 ? selectedItems.map((item) => item.key) : [key],
    [selectedKeys, selectedItems],
  );

  /** Hand the browser a file to save. Revoked a moment later: Safari needs the beat. */
  const download = useCallback((filename: string, json: string) => {
    const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }, []);

  const exportPlaylists = useCallback(() => {
    const file = playlistFile(playlists, { all: true });
    download(file.filename, file.json);
  }, [playlists, download]);

  /** One playlist, in the same format as the full export, so Import takes either. */
  const exportPlaylist = useCallback(
    (id: string) => {
      const playlist = playlists.find((p) => p.id === id);
      if (!playlist) return;
      const file = playlistFile([playlist]);
      download(file.filename, file.json);
      say(`Saved "${playlist.name}" as ${file.filename}`);
    },
    [playlists, download, say],
  );

  /*
   * Your own copy of a playlist — yours or a shared one — to rework the order
   * or borrow from, without touching the original or anyone else's view of
   * it. The copy opens straight away, since working on it is why you made it.
   */
  const duplicatePlaylist = useCallback(
    async (id: string) => {
      const source = playlists.find((p) => p.id === id);
      try {
        const copy = await playlistsApi.duplicate(id);
        setPlaylists((previous) => [copy, ...previous.filter((p) => p.id !== copy.id)]);
        setActivePlaylistId(copy.id);
        setDigTarget(null);
        say(
          source && isCollabPlaylist(source)
            ? `"${copy.name}" is yours alone — the shared one is untouched.`
            : `Made "${copy.name}". The original is untouched.`,
        );
      } catch (error) {
        say(error instanceof ApiError ? error.message : "Could not copy that playlist.");
        if (error instanceof ApiError && error.status === 404) void refreshPlaylists();
      }
    },
    [playlists, say, refreshPlaylists],
  );

  const importPlaylists = useCallback(
    async (file: File) => {
      // Treat the file as hostile: cap the size, and let the server's Zod
      // schema be the thing that decides what a valid entry looks like.
      if (file.size > PLAYLIST_FILE_MAX_BYTES) {
        say("That file is too big to be a playlist export.");
        return;
      }
      try {
        let raw: unknown = null;
        try {
          raw = JSON.parse(await file.text());
        } catch {
          /* not JSON: falls through to the message below */
        }
        const payload = readPlaylistFile(raw);
        if (!payload) {
          say("That does not look like a Gemtopia export.");
          return;
        }

        const before = new Set(playlists.map((p) => p.id));
        const result = await playlistsApi.importAll(payload);
        setPlaylists(result.playlists);
        const fresh = result.playlists.filter((p) => !before.has(p.id));
        if (fresh.length === 1) {
          // One set in, one set open: that's what you were importing it for.
          setActivePlaylistId(fresh[0]!.id);
          setDigTarget(null);
          say(`Imported "${fresh[0]!.name}"`);
        } else {
          say(`Imported ${result.imported} playlists`);
        }
      } catch (error) {
        say(
          error instanceof ApiError
            ? error.message
            : "That does not look like a Gemtopia export.",
        );
      }
    },
    [playlists, say],
  );

  /* ================= insights ================= */

  const analyse = useCallback(
    async (refresh: boolean) => {
      if (!activePlaylist) return;
      setInsightsLoading(true);
      setInsightsError(null);

      try {
        // Seeds come from the local cache: the server would otherwise need one
        // Discogs request per release just to learn what it already knows.
        const seedIds = [
          ...new Set(activePlaylist.entries.map((e) => e.releaseId)),
        ];
        const seeds = seedIds
          .map((id) => detailById.get(id))
          .filter((d): d is ReleaseDetail => Boolean(d))
          .map((d) => ({
            releaseId: d.id,
            artistIds: d.artistIds,
            artistNames: d.artist.split(/,\s*|\s+&\s+/).slice(0, 24),
            labelIds: d.labelIds,
            labelNames: d.labels,
            styles: d.styles,
            genres: d.genres,
            country: d.country,
            year: d.year,
          }));

        const result = await insightsApi.analyse({
          playlistId: activePlaylist.id,
          refresh,
          seeds,
          ownedReleaseIds: [...sourceIds.collection],
          wantlistReleaseIds: [...sourceIds.wantlist],
        });

        setInsights((previous) => ({ ...previous, [activePlaylist.id]: result }));
      } catch (error) {
        setInsightsError(
          error instanceof ApiError ? error.message : "Analysis failed.",
        );
      } finally {
        setInsightsLoading(false);
      }
    },
    [activePlaylist, detailById, sourceIds],
  );

  /* ================= set prep ================= */

  const changePitch = useCallback(
    async (percent: number) => {
      const clamped = Math.max(1, Math.min(100, Math.round(percent)));
      setPitchPercent(clamped);
      try {
        await prefsApi.setPitch(clamped);
      } catch {
        say("Could not save your deck setting.");
      }
    },
    [say],
  );

  /**
   * Reorder the open playlist so consecutive records beatmatch.
   *
   * Deliberately an explicit action rather than something that happens on its
   * own: a set order is a creative decision, and silently rearranging one
   * would be the most annoying possible feature.
   */
  const applySmoothOrder = useCallback(() => {
    if (!activePlaylist) return;
    const order = smoothOrder(
      playlistItems.map((item) => item.bpm),
      pitchPercent,
    );

    const reordered = order
      .map((index) => activePlaylist.entries[index])
      .filter((entry): entry is PlaylistItemRow => Boolean(entry));

    if (reordered.length !== activePlaylist.entries.length) {
      say("Could not reorder that playlist safely.");
      return;
    }

    setLastOrder({
      playlistId: activePlaylist.id,
      entries: activePlaylist.entries.map(reEntry),
      label: "Undo smooth order",
    });
    setLastRemoval(null);
    setViewChoice(null);
    void mutateEntries(activePlaylist, reordered.map(reEntry));
    say("Reordered so the tempos climb.");
  }, [activePlaylist, playlistItems, pitchPercent, mutateEntries, say]);

  const changePlaylistView = useCallback(
    (view: PlaylistView) => {
      if (!activePlaylist) return;
      setViewChoice({
        playlistId: activePlaylist.id,
        state: nextView(playlistView, view),
      });
    },
    [activePlaylist, playlistView],
  );

  /**
   * Adopt the view as the stored order. Explicit, undoable, and refused
   * outright unless the view is a true permutation of the entries — so it can
   * reorder a set and can never lose, clone or invent a record.
   */
  const keepPlaylistView = useCallback(() => {
    if (!activePlaylist || inYourOrder) return;
    const adopted = adoptView(activePlaylist.entries, viewOrder);
    if (!adopted) {
      say("Could not reorder that playlist safely.");
      return;
    }
    setLastOrder({
      playlistId: activePlaylist.id,
      entries: activePlaylist.entries.map(reEntry),
      label: "Undo reorder",
    });
    setLastRemoval(null);
    setViewChoice(null);
    void mutateEntries(activePlaylist, adopted.map(reEntry));
    say(`Your order is now by ${viewName(playlistView.view)}.`);
  }, [activePlaylist, inYourOrder, viewOrder, playlistView, mutateEntries, say]);

  const undoAvailable = Boolean(
    activePlaylist &&
      lastOrder &&
      lastOrder.playlistId === activePlaylist.id &&
      canRestore(
        lastOrder.entries.map((entry) => entry.clipKey),
        activePlaylist.entries.map((entry) => entry.clipKey),
      ),
  );

  const undoReorder = useCallback(() => {
    if (!activePlaylist || !lastOrder || !undoAvailable) return;
    setLastOrder(null);
    void mutateEntries(activePlaylist, lastOrder.entries);
    say("Put your order back.");
  }, [activePlaylist, lastOrder, undoAvailable, mutateEntries, say]);

  /*
   * Putting back what the last remove took. Worked out against the set as it
   * stands this render, with the version it has now: the remove has been
   * saved since the offer was made, and on a shared set others may have
   * edited too. Nothing is offered once there is nothing left to put back.
   */
  const removalSet = lastRemoval ? (playlists.find((p) => p.id === lastRemoval.playlistId) ?? null) : null;
  const putBack = useMemo(
    () =>
      removalSet && lastRemoval && canEditSet(removalSet.role)
        ? planPutBack(removalSet.entries.map(reEntry), lastRemoval.taken, PLAYLIST_MAX_TRACKS)
        : null,
    [removalSet, lastRemoval],
  );
  const canUndoRemoval = Boolean(putBack && putBack.restored > 0);

  const undoRemoval = useCallback(() => {
    if (!removalSet || !putBack || putBack.restored === 0) return;
    const name = removalSet.name;
    void mutateEntries(removalSet, putBack.entries).then((saved) => {
      // Kept on a failed save (somebody edited the set in that instant; it
      // has been re-read), so the offer is still there to press again.
      if (!saved) return;
      setLastRemoval(null);
      say(putBackMessage(name, putBack, PLAYLIST_MAX_TRACKS));
    });
  }, [removalSet, putBack, mutateEntries, say]);
  const undoRemovalHere = canUndoRemoval && removalSet?.id === activePlaylist?.id;

  /* ================= digging ================= */

  /**
   * Pivot from a chip in the dig drawer into the main crate filter.
   * Closes the drawer, because the answer is now the list behind it.
   */
  const pivotFilter = useCallback(
    (facet: FacetKey, value: string) => {
      // One value and nothing else — but the standing Folder choice stays.
      setFilters((current) => pivotTo(current, facet, value));
      setActivePlaylistId(null);
      setRail("filters");
      setDigTarget(null);
      // The answer is the crate list, which search covers on a desktop.
      setSearchOpen(false);
      say(facet === "tags" ? `Everything you tagged #${value}` : `Crate filtered to ${value}`);
    },
    [say],
  );

  /**
   * Play a release the user does not own. It joins `externalDetails` so it
   * becomes a real playable with a stable key — which means it can also be
   * added to a playlist, tapped for BPM, and dug from like anything else.
   */
  const previewExternal = useCallback(
    (release: ReleaseDetail) => {
      setExternalDetails((previous) =>
        previous.some((d) => d.id === release.id)
          ? previous
          : [...previous, release].slice(-60),
      );

      const previewables = buildPlayables([release], bpmByClip);
      if (previewables.length === 0) {
        say("Discogs has no audio for that release.");
        return;
      }

      playFrom(previewables, 0, true);
      say(`Previewing ${release.artist} — ${release.title}`);
    },
    [bpmByClip, playFrom, say],
  );

  const applyWantlistChange = markWanted;

  /* ================= adding from Discogs ================= */

  /**
   * Open the Discogs panel, carrying the crate query across.
   *
   * Desktop gets the rail; a phone gets a sheet, because the rail is
   * `lg:` only and opening a hidden tab would look like the button did
   * nothing at all.
   */
  /**
   * The crate, newest arrivals first.
   *
   * Deliberately a view rather than a stored playlist. It has no contents of
   * its own — it is the crate you are already looking at, reordered — so it
   * cannot drift out of date, cannot be half-populated, and needs no sync of
   * its own. Pressing it twice puts you back where you were.
   */
  const openDiscogsSearch = useCallback((seed = "") => {
    setSearchSeed(seed);
    if (window.matchMedia("(max-width: 1023px)").matches) {
      setSheet("search");
      return;
    }
    setSearchMounted(true);
    setSearchOpen(true);
    // Search takes the middle column; Dig gives it up.
    setDigTarget(null);
  }, []);

  /**
   * Add a record you just found on Discogs, and have it playable immediately.
   *
   * Three things happen, in an order chosen so that a failure part-way through
   * never leaves a lie on screen:
   *
   *   1. POST the add. Until this returns, nothing local changes — an
   *      optimistic update here would show the record in your crate when
   *      Discogs had rejected it.
   *   2. Fetch that one release. This is what makes it playable without
   *      waiting on a sync that walks the entire collection.
   *   3. Write it where a sync would have written it — the summary index and
   *      the detail cache — then mirror both into state.
   *
   * If step 2 or 3 fails the add is still true, and `describePartialAdoption`
   * says so rather than reporting an error that sounds like nothing happened.
   */
  const addFromSearch = useCallback(
    async (hit: SearchHit) => {
      await collectionApi.add(hit.id);

      // The add itself has landed. From here, nothing may claim otherwise.
      markCollected(hit.id);

      try {
        const { results } = await releasesApi.detail([hit.id]);
        const found = results.find((r) => r.id === hit.id);
        if (!found?.ok) {
          say(describePartialAdoption(hit));
          return;
        }

        const detail = found.release;
        // Writes IndexedDB and moves details, addedAt and sourceIds together.
        // The caller still decides what to say, because only it knows whether
        // the record it just added has anything to play.
        await adopt(detail, new Date().toISOString());
        say(describeAdoption(detail));
      } catch {
        say(describePartialAdoption(hit));
      }
    },
    [adopt, markCollected, say],
  );

  /**
   * The wantlist half of the same panel. No detail fetch: a wantlist record is
   * one you do not own yet, and pulling its tracklist would spend part of a
   * 60-request minute on something the crate is not going to play.
   */
  const wantFromSearch = useCallback(
    async (hit: SearchHit) => {
      await wantlistApi.add(hit.id);
      applyWantlistChange(hit.id, true);
    },
    [applyWantlistChange],
  );

  /** The search row's heart pressed again: the same DELETE the player's heart uses. */
  const unwantFromSearch = useCallback(
    async (hit: SearchHit) => {
      await wantlistApi.remove(hit.id);
      applyWantlistChange(hit.id, false);
    },
    [applyWantlistChange],
  );

  /*
   * The account menu is a <details>, which on its own only closes when its
   * summary is pressed again — a tap anywhere else, or Esc, left it hanging
   * open over the header. Close it the way every other menu closes.
   */
  const accountMenuRef = useRef<HTMLDetailsElement | null>(null);
  useEffect(() => {
    const close = (event: PointerEvent | KeyboardEvent) => {
      const menu = accountMenuRef.current;
      if (!menu?.open) return;
      const outside =
        event instanceof KeyboardEvent
          ? event.key === "Escape"
          : !menu.contains(event.target as Node);
      if (outside) menu.open = false;
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
    };
  }, []);

  /**
   * The heart on the player, for whatever is playing that you don't own: a
   * dig preview, a search preview, a friend's record on a shared set.
   *
   * Pessimistic, like every other Discogs write here: the heart fills when
   * Discogs says yes, not when you tap. A ref, not just the state, guards the
   * double tap — two taps inside one render would otherwise both see "not
   * busy" and send an add and then a remove.
   */
  const [wantBusy, setWantBusy] = useState(false);
  const wantBusyRef = useRef(false);
  const toggleWant = useCallback(
    async (releaseId: number, wanted: boolean) => {
      if (wantBusyRef.current) return;
      wantBusyRef.current = true;
      setWantBusy(true);
      try {
        if (wanted) {
          await wantlistApi.remove(releaseId);
          applyWantlistChange(releaseId, false);
          say("Removed from your Discogs wantlist.");
        } else {
          await wantlistApi.add(releaseId);
          applyWantlistChange(releaseId, true);
          say("Added to your Discogs wantlist.");
        }
      } catch (caught) {
        say(caught instanceof ApiError ? caught.message : "Wantlist update failed.");
      } finally {
        wantBusyRef.current = false;
        setWantBusy(false);
      }
    },
    [applyWantlistChange, say],
  );

  const currentWant = useMemo<WantHeart | null>(() => {
    if (!current) return null;
    const heart = wantlistHeart(ownershipFrom(sourceIds, current.releaseId));
    if (!heart) return null;
    const releaseId = current.releaseId;
    return {
      wanted: heart.wanted,
      busy: wantBusy,
      onToggle: () => void toggleWant(releaseId, heart.wanted),
    };
  }, [current, sourceIds, wantBusy, toggleWant]);

  // For the W key, which is wired once and reads the latest heart through this.
  const currentWantRef = useRef<WantHeart | null>(null);
  useEffect(() => {
    currentWantRef.current = currentWant;
  }, [currentWant]);

  /* ================= auth ================= */

  const signOut = useCallback(async () => {
    await authApi.logout().catch(() => {});
    await nuke();
    forgetResume();
    forgetSearch();
    forgetFolderPreference();
    // Deliberate hard navigation: a client-side route change would keep the
    // in-memory queue and cached crate alive in this tab after we have just
    // wiped them from disk.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.href = "/";
  }, []);

  /**
   * Sign out everywhere. Bumps the account's session version server-side, so
   * every cookie ever issued to it — this one, the phone in a bag, the laptop
   * left at a venue — stops working on its next request.
   */
  const revokeEverywhere = useCallback(async () => {
    const confirmed = window.confirm(
      "Sign out of Gemtopia on every device?\n\n" +
        "Every browser signed in to this Discogs account will be signed out " +
        "immediately, including this one. Your playlists and BPM catalogue are " +
        "not affected.",
    );
    if (!confirmed) return;

    try {
      await authApi.revokeAll();
    } catch (error) {
      // A 401 here means it worked and this session died with the rest.
      if (!(error instanceof ApiError) || error.status !== 401) {
        say("Could not sign out everywhere. Try again.");
        return;
      }
    }
    await nuke();
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.href = "/";
  }, [say]);

  /* ================= keyboard ================= */

  /*
   * The record card owns the keyboard while it is open: T taps *its* tempo
   * and A adds *it* (RecordOnlyCard listens for those). Left to this handler,
   * T would tap the track on the decks and A would add that one instead —
   * the wrong track, silently, while you're tapping along to the record.
   */
  const recordCardOpen = useRef(false);
  useEffect(() => {
    recordCardOpen.current = recordCard !== null;
  }, [recordCard]);
  const digOpenRef = useRef(false);
  useEffect(() => {
    digOpenRef.current = digTarget !== null;
  }, [digTarget]);

  /*
   * What was open when the key went down — read in the capture phase, before
   * anything handles the key. A dialog's own handler acts during the event:
   * the picker closes itself on Esc, the record card closes itself on A as it
   * adds. React commits that before the press reaches the window listener
   * below, so by then the dialog is gone, and the one press did a second
   * thing behind it: closed Dig or search too, or added the playing track as
   * well as the card's.
   *
   * A ref, set by a listener added once, and not a variable inside the effect
   * below: that effect can re-run during the very event (the dialog closing
   * changes its dependencies), and the new listener it adds still gets this
   * press — with a fresh variable that never saw it.
   */
  /** What Esc can close, read by the window handler (registered once). */
  const escapeRef = useRef({ searchOpen: false, selection: false, clear: () => {} });
  useEffect(() => {
    escapeRef.current = { searchOpen, selection: selectionActive, clear: clearSelection };
  });

  const openAtKey = useRef({ card: false, dialog: false, menu: false });
  useEffect(() => {
    const capture = () => {
      openAtKey.current = {
        card: recordCardOpen.current,
        dialog: document.querySelector('[aria-modal="true"]') !== null,
        // The account menu, or a playlist's ⋯: Esc folds those, and only those.
        menu:
          accountMenuRef.current?.open === true ||
          document.querySelector('[role="group"][id^="more-"]') !== null,
      };
    };
    window.addEventListener("keydown", capture, true);
    return () => window.removeEventListener("keydown", capture, true);
  }, []);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      // The card has its own keys (T, A, Esc), and they're the only ones.
      if (openAtKey.current.card) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        if (event.key === "Escape") target.blur();
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      switch (event.key) {
        case " ":
          event.preventDefault();
          api.toggle();
          break;
        case "ArrowRight":
          event.preventDefault();
          advance(1);
          break;
        case "ArrowLeft":
          event.preventDefault();
          advance(-1);
          break;
        case "j":
          api.nudge(-10);
          break;
        case "l":
          api.nudge(10);
          break;
        case "s":
          shuffleNow();
          break;
        case "r":
          setRepeatOn((v) => !v);
          break;
        case "t":
        case "T":
          event.preventDefault();
          // Holding T would otherwise fire thirty taps a second from the
          // keyboard's auto-repeat, and reset the tapper every time.
          if (event.repeat) break;
          handleTap(event.timeStamp);
          break;
        case "d":
          event.preventDefault();
          setDigTarget((open) => (open ? null : currentRef.current));
          break;
        case "a":
          // Not with a dialog up: with the picker open for one record, A
          // would add a different one — the playing track — somewhere else.
          if (openAtKey.current.dialog) break;
          event.preventDefault();
          quickAddRef.current(currentRef.current);
          break;
        case "A":
          // Shift+A: choose the set, the picker as it always was.
          if (openAtKey.current.dialog) break;
          event.preventDefault();
          queueForPlaylist(currentRef.current);
          break;
        case "w":
          // Only when there is a heart to press: a record you own has none.
          if (currentWantRef.current && !currentWantRef.current.busy) {
            event.preventDefault();
            currentWantRef.current.onToggle();
          }
          break;
        case "b":
        case "B":
          event.preventDefault();
          endDetour();
          break;
        case "/":
          event.preventDefault();
          setRail("filters");
          document.getElementById("dig-search")?.focus();
          break;
        case "?":
          event.preventDefault();
          setShowKeys((open) => !open);
          break;
        case "Escape":
          setPicker(null);
          setShowKeys(false);
          // Esc also steps out of Dig — but only when nothing is open on top
          // of it, so closing the chat or a sheet doesn't close Dig as well.
          // Then out of search, then the selection: each press closes the
          // one on top.
          if (!openAtKey.current.dialog && !openAtKey.current.menu) {
            if (digOpenRef.current) setDigTarget(null);
            else if (escapeRef.current.searchOpen) setSearchOpen(false);
            else if (escapeRef.current.selection) escapeRef.current.clear();
          }
          break;
        default:
          break;
      }
    };

    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [api, advance, shuffleNow, queueForPlaylist, handleTap, endDetour]);

  /* ================= playlist actions ================= */

  /*
   * Shared by the desktop rail and the mobile sheet. They were inline in the
   * rail; a second call site would have meant two copies of the same logic
   * drifting apart, which is how a bug gets fixed on one platform only.
   */
  const deletePlaylist = useCallback(
    async (id: string) => {
      try {
        const target = playlists.find((p) => p.id === id);
        if (target && target.role !== "owner") {
          // Not yours to delete — "delete" from a collaborator means leave.
          await playlistsApi.removeCollaborator(id, username);
          say(`You left “${target.name}” — what you added stays in it`);
        } else {
          await playlistsApi.remove(id);
        }
        if (activePlaylistId === id) setActivePlaylistId(null);
        setPlaylists((previous) => previous.filter((p) => p.id !== id));
      } catch {
        say("Could not delete that playlist.");
      }
    },
    [activePlaylistId, playlists, username, say],
  );

  const renamePlaylist = useCallback(
    async (id: string, name: string) => {
      try {
        const updated = await playlistsApi.update(id, { name });
        setPlaylists((previous) =>
          previous.map((p) => (p.id === updated.id ? updated : p)),
        );
      } catch {
        say("Could not rename that playlist.");
      }
    },
    [say],
  );

  const playPlaylist = useCallback(
    (id: string, shuffled: boolean) => {
      const playlist = playlists.find((p) => p.id === id);
      if (!playlist || playlist.entries.length === 0) {
        say("That playlist is empty.");
        return;
      }
      setActivePlaylistId(id);
      setShuffleOn(shuffled);
      const resolved = playlist.entries
        .map((entry) => byKey.get(entry.clipKey) ?? null)
        .filter((p): p is Playable => Boolean(p));
      if (resolved.length === 0) {
        say("Those clips are not in the local cache yet.");
        return;
      }
      playFrom(shuffled ? spreadShuffle(resolved) : resolved, 0);
    },
    [playlists, byKey, playFrom, say],
  );

  /* ================= pick up where you left off ================= */

  /*
   * Written as you go, read back once on the next load (client/resume.ts).
   * The search panel keeps its own note the same way (client/searchMemory.ts).
   */
  const searchOpenNow = isDesktop ? searchOpen : sheet === "search";
  const positionRef = useRef(0);
  useEffect(() => {
    positionRef.current = api.currentTime;
  }, [api.currentTime]);
  const resumeRead = useRef(false);
  const [resumeCue, setResumeCue] = useState<ResumePlan["cue"] | null>(null);
  const [resumeInto, setResumeInto] = useState<string | null>(null);

  // Read first, before anything below can write over it: once, when the
  // crate and the playlists are in.
  useEffect(() => {
    if (loading || resumeRead.current) return;
    resumeRead.current = true;
    const plan = resumePlan(readResume(username), {
      playlistIds: new Set(playlists.map((p) => p.id)),
      keys: new Set(allPlayables.map((p) => p.key)),
    });
    if (!plan) return;
    if (plan.source !== source) switchSource(plan.source);
    if (plan.playlistId) {
      openPlaylist(plan.playlistId);
      setRail("playlists");
    }
    if (plan.searchOpen) openDiscogsSearch("");
    if (plan.cue) {
      // The position survives the next write, which happens before the player
      // has reported anything.
      positionRef.current = plan.cue.position;
      setResumeInto(plan.playlistId);
      setResumeCue(plan.cue);
    }
  }, [loading, username, playlists, allPlayables, source, switchSource, openPlaylist, openDiscogsSearch]);

  // Then cue the clip, once the list it was playing from is the one on screen.
  useEffect(() => {
    if (!resumeCue) return;
    const items = resumeInto
      ? activePlaylist?.id === resumeInto
        ? playlistItems
        : null
      : filtered.some((p) => p.key === resumeCue.key)
        ? filtered
        : allPlayables;
    if (!items) return;
    const index = items.findIndex((p) => p.key === resumeCue.key);
    setResumeCue(null);
    setResumeInto(null);
    if (index < 0) return;
    pendingResume.current = resumeCue;
    if (!loadQueue(items, index)) pendingResume.current = null;
  }, [resumeCue, resumeInto, activePlaylist, playlistItems, filtered, allPlayables, loadQueue]);

  const writeNote = useCallback(() => {
    // Not before the old note has been read, and not while its clip is still
    // on its way to the decks — a write then would record "nothing playing".
    if (loading || !resumeRead.current || resumeCue) return;
    writeResume({
      at: Date.now(),
      user: username,
      source,
      playlistId: activePlaylistId,
      key: current?.key ?? null,
      position: positionRef.current,
      searchOpen: searchOpenNow,
    });
  }, [loading, username, source, activePlaylistId, current?.key, searchOpenNow, resumeCue]);

  // On every change of what's open or playing; every few seconds while it
  // plays, for the position; and the moment the page goes into the background.
  useEffect(() => {
    writeNote();
  }, [writeNote]);
  useEffect(() => {
    if (api.status !== "playing") return;
    const id = window.setInterval(writeNote, RESUME_WRITE_EVERY_MS);
    return () => window.clearInterval(id);
  }, [api.status, writeNote]);
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === "hidden") writeNote();
    };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", writeNote);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", writeNote);
    };
  }, [writeNote]);

  /* ================= where the video sits on a phone ================= */

  /*
   * client/videoStage.ts decides; this only gathers what it asks about. The
   * layout itself is CSS and applies below `lg`, so `videoTucked` can be true
   * on a desktop and change nothing there. `videoCovered` is the fact rather
   * than the rule: on a phone, right now, is something of ours on top of the
   * player — the set's list, or the Whole list.
   */
  const pullListOpen = Boolean(activePlaylist && pullListFor === activePlaylist.id);
  const videoStage: VideoStage = {
    setOpen: Boolean(activePlaylist),
    digging: Boolean(digTarget),
    asked: activePlaylist !== null && videoAsked,
    needsPress: api.needsPress,
  };
  const videoTucked = videoPlacement(videoStage) === "tucked";
  const videoCovered = !isDesktop && current !== null && (videoTucked || pullListOpen);
  const videoToggle = videoButton(videoStage);
  const playerNotice = currentNotice(api.error, skipNotice);
  /** The player's own list from the playing clip on: what "continue in YouTube" opens. */
  const youTubeQueue = useMemo(() => fromHereOn(api.playable, current?.videoId), [api.playable, current]);
  /** Whose record it is, said to someone who can't take it out of a shared set. */
  const refuseRemove = (entry: number) => {
    if (!activePlaylist) return;
    const owner = activePlaylist.owner;
    const by = activePlaylist.entries[entry]?.addedBy ?? owner;
    say(
      by.toLowerCase() === owner.toLowerCase()
        ? `${owner} added this one, and owns the set — only they or someone with full control can take it out`
        : `${by} added this one — only they, ${owner} (the owner) or someone with full control can take it out`,
    );
  };

  /* ================= render ================= */

  const syncing =
    sync?.status === "listing" ||
    sync?.status === "detailing" ||
    sync?.status === "paused";
  return (
    <div className="flex h-full flex-col">
      {showKeys && (
        <HelpPanel
          onClose={() => setShowKeys(false)}
          onReplayTour={() => {
            setShowKeys(false);
            setTourOpen(true);
          }}
        />
      )}
      {tourOpen && <WelcomeTour username={username} onClose={() => setTourOpen(false)} />}
      <header className="flex shrink-0 items-center gap-3 border-b border-ink-800 bg-ink-900 px-4 pb-2.5 pt-[max(0.625rem,env(safe-area-inset-top))]">
        {/*
          20px lands in the text cut, which is the drawing meant for this size.
          On a phone the wordmark is hidden and the mark stands alone, so it
          takes the accessible name here and only here.
        */}
        <Mark size={20} title="Gemtopia" className="shrink-0 text-accent" />
        <span className="hidden text-sm font-semibold tracking-tight text-neutral-100 sm:block">
          Gemtopia
        </span>
        {/*
          Something new in a shared playlist's chat, from someone else. One tap
          opens that playlist and its chat. Only there when there's news.
        */}
        {unreadChatIds.size > 0 && (
          <button
            type="button"
            onClick={openUnreadChat}
            title={
              unreadChatIds.size === 1
                ? `${unreadBadge(unreadTotal)} new in a shared playlist's chat`
                : `${unreadBadge(unreadTotal)} new across ${unreadChatIds.size} shared playlists`
            }
            aria-label={
              unreadChatIds.size === 1
                ? `${unreadBadge(unreadTotal)} unread in a shared playlist's chat — open it`
                : `${unreadBadge(unreadTotal)} unread across ${unreadChatIds.size} shared playlists — open the first`
            }
            className="flex shrink-0 items-center gap-1 rounded-full border border-accent-alt/50 bg-accent-alt/10 py-0.5 pl-2 pr-0.5 text-accent-alt"
          >
            <ChatIcon className="h-3.5 w-3.5" />
            <UnreadBadge count={unreadTotal} />
          </button>
        )}
        {/* "How it works": `?` on a keyboard, this button everywhere else — phones too. */}
        <button
          type="button"
          onClick={() => setShowKeys(true)}
          title="How it works (?)"
          aria-label="How it works"
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-sm border border-ink-700 font-mono text-[11px] text-neutral-500 hover:text-neutral-200"
        >
          ?
        </button>

        {/*
          Desktop only: on a phone the source lives in the "Play from" sheet,
          which also lists playlists. Two controls for one choice, one of them
          clipped off the right edge of a 393px screen, is worse than one.
        */}
        <div className="ml-2 hidden rounded-md border border-ink-700 p-0.5 lg:flex">
          {(["collection", "wantlist"] as const).map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => switchSource(value)}
              className={`rounded px-2.5 py-1 text-xs capitalize transition-colors ${
                source === value
                  ? "bg-accent/15 font-medium text-accent"
                  : "text-neutral-500 hover:text-neutral-200"
              }`}
            >
              {value}
            </button>
          ))}
        </div>

        <button
          type="button"
          onClick={() => {
            if (!current) {
              say("Play something first, then dig from it.");
              return;
            }
            setDigTarget(current);
          }}
          disabled={!current}
          className="ml-auto hidden items-center gap-1.5 rounded-md border border-ink-700 px-2.5 py-1.5 text-xs text-neutral-300 hover:border-ink-600 hover:text-white disabled:opacity-40 lg:flex"
          title="Dig from what's playing (D)"
        >
          <Compass className="h-3.5 w-3.5" />
          Dig
        </button>
        <button
          type="button"
          onClick={() => (searchOpen && !digTarget ? setSearchOpen(false) : openDiscogsSearch(""))}
          aria-pressed={searchOpen && !digTarget}
          title="Search Discogs — find a record, hear it, add it to a set"
          className={`hidden items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs lg:flex ${
            searchOpen && !digTarget
              ? "border-accent/60 bg-accent/15 text-accent"
              : "border-ink-700 text-neutral-300 hover:border-ink-600 hover:text-white"
          }`}
        >
          <Search className="h-3.5 w-3.5" />
          Search
        </button>

        {/*
          Measure the tempo of everything on screen.
          
          It acts on `visible`, which is the playlist when one is open and the
          filtered crate otherwise — so the same control is both "measure this
          set before the gig" and "index my collection a style at a time".
          Already-measured tracks are skipped, which is what makes the second
          use bearable: you chip away, and nothing is ever redone.
        */}
        <button
          type="button"
          onClick={startSweep}
          disabled={visible.length === 0}
          className={`ml-auto hidden items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-40 lg:flex ${
            sweep
              ? "border-accent/50 bg-accent/10 text-accent"
              : "border-ink-700 text-neutral-400 hover:border-ink-600 hover:text-neutral-100"
          }`}
          title={
            sweep
              ? "Stop measuring"
              : "Play through everything here and measure the tempos"
          }
        >
          <Metronome className="h-3.5 w-3.5" />
          {sweep ? (
            <span className="font-mono tabular-nums">
              {sweep.index + 1}/{sweep.keys.length}
            </span>
          ) : (
            "Measure"
          )}
        </button>

        <button
          type="button"
          onClick={shuffleNow}
          className="hidden items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-semibold text-ink-950 transition-transform hover:scale-105 lg:flex"
          title="Shuffle what's on screen (S)"
        >
          <Shuffle className="h-3.5 w-3.5" />
          Shuffle
        </button>

        <button
          type="button"
          onClick={() => runSync(source, true)}
          disabled={syncing}
          title="Resync from Discogs"
          className="rounded-md border border-ink-700 p-1.5 text-neutral-500 hover:text-neutral-200 disabled:opacity-40"
        >
          <Refresh className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} />
        </button>

        <details ref={accountMenuRef} className="relative">
          <summary className="cursor-pointer list-none rounded-md border border-ink-700 px-2.5 py-1.5 text-xs text-neutral-400 hover:text-neutral-100">
            {username}
          </summary>
          <div className="absolute right-0 z-30 mt-1 w-48 rounded-md border border-ink-700 bg-ink-850 p-1 shadow-xl">
            {canInvite && (
              <button
                type="button"
                onClick={(event) => {
                  event.currentTarget.closest("details")?.removeAttribute("open");
                  setInvitesOpen(true);
                }}
                className="mb-0.5 w-full rounded-sm px-2 py-1.5 text-left text-xs text-accent hover:bg-ink-800"
              >
                Invite someone
                <span className="mt-0.5 block text-[10px] leading-snug text-neutral-600">
                  Make a one-time code
                </span>
              </button>
            )}

            {/* Whether this browser has agreed to keep the crate, and the button to ask. */}
            <KeepCrate hasCrate={details.length > 0} />

            <button
              type="button"
              onClick={signOut}
              className="w-full rounded-sm px-2 py-1.5 text-left text-xs text-neutral-300 hover:bg-ink-800"
            >
              Sign out &amp; wipe local cache
            </button>

            <button
              type="button"
              onClick={() => void revokeEverywhere()}
              className="mt-0.5 w-full rounded-sm px-2 py-1.5 text-left text-xs text-red-300/90 hover:bg-ink-800"
              title="Invalidate every session for this account, on every device"
            >
              Sign out everywhere
              <span className="mt-0.5 block text-[10px] leading-snug text-neutral-600">
                Kills every signed-in browser, including this one
              </span>
            </button>
          </div>
        </details>

        {/*
          Phones, with a set open: the list has the screen and the player is
          behind it (client/videoStage.ts). This brings it forward — to press
          the player when a browser insists on it, to skip an advert, to check
          an upload is the right pressing — and sends it back. Only while
          something is loaded: there is no video before that.

          Up here rather than in the set's own row, where it was first tried:
          that row has one thing that gives, the set's name, and at 360px
          another button left a nine-letter name reading "Ni…". This corner is
          empty on a phone, and it is directly above where the video comes down.
        */}
        {SET_VIEW_TUCKS_VIDEO && activePlaylist && !digTarget && current && (
          <button
            type="button"
            onClick={() => setVideoAsked(!videoStage.asked)}
            aria-pressed={videoToggle.pressed}
            aria-label={videoToggle.label}
            title={videoToggle.label}
            className={`ml-auto flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs lg:hidden ${
              videoToggle.pressed
                ? "border-accent/50 bg-accent/10 text-accent"
                : "border-ink-700 text-neutral-400"
            }`}
          >
            <VideoIcon className="h-3.5 w-3.5" />
            {/* The word from 390px up; under that the row is needed for the name and a chat badge. */}
            <span className="max-[389px]:hidden">Video</span>
          </button>
        )}
      </header>

      {sync && sync.status !== "done" && (
        <SyncBanner sync={sync} hasCrate={details.length > 0} />
      )}

      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        {/*
          The rail is desktop-only now. On a phone its contents are reachable
          through the Filters and source sheets — same components, same state,
          rendered somewhere a thumb can get to without scrolling past them to
          reach the list.
        */}
        <nav className="hidden shrink-0 flex-col border-b border-ink-800 bg-ink-900 lg:flex lg:w-[300px] lg:border-b-0 lg:border-r">
          <div className="flex shrink-0 border-b border-ink-800">
            {(["filters", "playlists", "insights"] as const).map((value) => (
              <button
                key={value}
                type="button"
                onClick={() => setRail(value)}
                // Drag a record over the Playlists tab and it opens, so the
                // drop targets are there without letting go first.
                onDragEnter={(event) => {
                  if (value === "playlists" && isClipDrag(event.dataTransfer)) setRail("playlists");
                }}
                className={`flex-1 py-2 text-[11px] font-medium uppercase tracking-wider transition-colors ${
                  rail === value
                    ? "border-b-2 border-accent text-accent"
                    : "text-neutral-500 hover:text-neutral-300"
                }`}
              >
                {value}
                {value === "playlists" && playlists.length > 0 && (
                  <span className="ml-1 text-neutral-600">{playlists.length}</span>
                )}
                {value === "playlists" && unreadChatIds.size > 0 && (
                  <span
                    className="ml-1 inline-block h-1.5 w-1.5 -translate-y-0.5 rounded-full bg-accent"
                    aria-label="new messages"
                  />
                )}
              </button>
            ))}
          </div>

          <div className="min-h-[240px] flex-1 overflow-hidden lg:min-h-0">
            {rail === "filters" && (
              <Filters
                facets={facets}
                filters={filters}
                onChange={setFilters}
                matched={filtered.length}
                total={pool.length}
                currentBpm={currentBpm}
                pitchPercent={pitchPercent}
                onPitchChange={(percent) => void changePitch(percent)}
              />
            )}

            {rail === "playlists" && (
              <PlaylistPanel
                playlists={playlists}
                activeId={activePlaylistId}
                onSelect={(id) => (id === null ? setActivePlaylistId(null) : openPlaylist(id))}
                onCreate={(name) => void createPlaylist(name)}
                onDelete={(id) => void deletePlaylist(id)}
                onRename={(id, name) => void renamePlaylist(id, name)}
                onPlay={playPlaylist}
                onExport={exportPlaylists}
                onExportOne={exportPlaylist}
                onDuplicate={(id) => void duplicatePlaylist(id)}
                onMerge={mergePlaylist}
                onShare={(id, shared) => void sharePlaylist(id, shared)}
                sharedIds={sharedIds}
                onImport={(file) => void importPlaylists(file)}
                me={username}
                onCollaborate={setCollabFor}
                onDropClip={(playlistId, key) => {
                  // The key only ever looks up a record already on this
                  // device; an unknown one is ignored, never sent anywhere.
                  // What's playing can come from outside the crate (a friend's
                  // record on a shared set), so the open playlist and the
                  // queue are checked too.
                  const item = findPlayable(key);
                  if (item) void addToPlaylist(playlistId, item);
                }}
                onDropClips={(playlistId, keys) => {
                  // A ticked selection, dragged by any of its rows. The same
                  // lookup, key by key; unknown keys are dropped.
                  const items = keys
                    .map(findPlayable)
                    .filter((item): item is Playable => item !== undefined);
                  if (items.length > 0) void addManyToPlaylist(playlistId, items);
                }}
              />
            )}

            {rail === "insights" && (
              <InsightsPanel
                playlistName={activePlaylist?.name ?? null}
                data={activePlaylist ? insights[activePlaylist.id] ?? null : null}
                loading={insightsLoading}
                error={insightsError}
                onAnalyse={() => void analyse(false)}
                onRefresh={() => void analyse(true)}
              />
            )}
          </div>
        </nav>

        {/*
          An opaque background, the page's own colour. With a set open on a
          phone the player sits behind this element (NowPlaying, `tucked`),
          and a transparent `main` would let it show through the rows.
        */}
        <main className="flex min-h-0 min-w-0 flex-1 flex-col bg-ink-950">
          {/*
            Mobile chrome: what you are looking at, and how to narrow it.
            Two rows, both thumb-adjacent, neither pushing the list off screen.
            Desktop keeps its rail and ignores all of this.
          */}
          {!digTarget && (
            <div className="shrink-0 border-b border-ink-800 lg:hidden">
              <div className="flex items-center gap-2 px-3 py-2">
                <button
                  type="button"
                  onClick={() => setSheet("source")}
                  className="relative flex min-w-0 items-center gap-1 rounded-md border border-ink-700 px-2.5 py-1.5 text-xs text-neutral-200"
                >
                  <span className="truncate">
                    {activePlaylist ? activePlaylist.name : `Your ${source}`}
                  </span>
                  <span aria-hidden="true" className="text-[9px] text-neutral-500">
                    ▼
                  </span>
                  {/* Another shared playlist has news; the sheet shows which. */}
                  {[...unreadChatIds].some((id) => id !== activePlaylist?.id) && (
                    <span
                      className="absolute -right-1 -top-1 h-2.5 w-2.5 rounded-full bg-accent ring-2 ring-ink-950"
                      aria-label="new messages in another playlist"
                    />
                  )}
                </button>

                {!activePlaylist && (
                  // The same count as the desktop header, in words: "8+17"
                  // meant playable plus record-only, and nobody could tell.
                  <span
                    className="shrink-0 font-mono text-[11px] text-neutral-600"
                    title={
                      silence.recordOnly > 0
                        ? `${silence.recordOnly.toLocaleString()} record only — no clip, play them from the vinyl`
                        : undefined
                    }
                  >
                    {(silence.playable + silence.recordOnly).toLocaleString()}
                    <span className="text-neutral-700"> tracks</span>
                  </span>
                )}

                <button
                  type="button"
                  onClick={startSweep}
                  disabled={visible.length === 0}
                  aria-label={sweep ? "Stop measuring" : "Measure tempos"}
                  className={`ml-auto flex shrink-0 items-center gap-1 rounded-md border px-2 py-1.5 text-xs disabled:opacity-40 ${
                    sweep
                      ? "border-accent/50 bg-accent/10 text-accent"
                      : "border-ink-700 text-neutral-400"
                  }`}
                >
                  <Metronome className="h-3.5 w-3.5" />
                  {sweep && (
                    <span className="font-mono tabular-nums">
                      {sweep.index + 1}/{sweep.keys.length}
                    </span>
                  )}
                </button>

                {/*
                  Pick several. An icon that lights up while picking, so the
                  source's name keeps its room; the bar's × also finishes. In
                  a playlist this sits on the set-prep line instead.
                */}
                {!activePlaylist && visible.length > 0 && (
                  <button
                    type="button"
                    onClick={toggleSelecting}
                    aria-pressed={selecting}
                    aria-label={selecting ? "Done picking" : "Pick several tracks"}
                    className={`flex shrink-0 items-center rounded-md border px-2 py-1.5 text-xs ${
                      selecting ? "border-accent/50 bg-accent/10 text-accent" : "border-ink-700 text-neutral-400"
                    }`}
                  >
                    <SelectIcon className="h-3.5 w-3.5" />
                  </button>
                )}

                {/*
                  With a playlist open, its two most-used actions live on this
                  row instead of a row of their own — every row above the list
                  is a record you can't see on a phone.
                */}
                {activePlaylist && (
                  <>
                    <button
                      type="button"
                      onClick={() => setPullListFor(activePlaylist.id)}
                      aria-label="Whole list — every record, reorder and audition"
                      className="flex shrink-0 items-center gap-1 rounded-md border border-ink-700 px-2 py-1.5 text-xs font-medium text-neutral-200"
                    >
                      <ListIcon className="h-3.5 w-3.5" />
                      List
                    </button>
                    {/*
                      One amber button either way. On a shared playlist it's
                      the chat — the people are one tap further, from the
                      chat's header — so the playlist's name keeps its room.
                    */}
                    {!isCollabPlaylist(activePlaylist) && (
                      <button
                        type="button"
                        onClick={() => setCollabFor(activePlaylist.id)}
                        aria-label="Collaborate"
                        className="flex shrink-0 items-center rounded-md border border-ink-700 px-2 py-1.5 text-xs text-neutral-300"
                      >
                        <Users className="h-3.5 w-3.5" />
                      </button>
                    )}
                    {isCollabPlaylist(activePlaylist) && (
                      <button
                        type="button"
                        onClick={() => setChatFor(activePlaylist.id)}
                        aria-label={chatUnread > 0 ? `Chat — ${unreadBadge(chatUnread)} unread` : "Chat"}
                        className="relative flex shrink-0 items-center rounded-md border border-accent-alt/60 bg-accent-alt/10 px-2 py-1.5 text-xs text-accent-alt"
                      >
                        <ChatIcon className="h-3.5 w-3.5" />
                        <UnreadBadge
                          count={chatUnread}
                          className="absolute -right-2 -top-2 ring-2 ring-ink-950"
                        />
                      </button>
                    )}
                  </>
                )}

                <button
                  type="button"
                  onClick={shuffleNow}
                  aria-label="Shuffle"
                  className="flex shrink-0 items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-semibold text-ink-950"
                >
                  <Shuffle className="h-3.5 w-3.5" />
                  Shuffle
                </button>
              </div>

              {/* Crate search and filters mean nothing inside a playlist. */}
              {!activePlaylist && (
              <div className="flex items-center gap-2 px-3 pb-2">
                <input
                  type="search"
                  value={filters.query}
                  onChange={(event) =>
                    setFilters({ ...filters, query: event.target.value })
                  }
                  placeholder="Search your crate…"
                  aria-label="Search"
                  className="min-w-0 flex-1 rounded-md border border-ink-700 bg-ink-950 px-2.5 py-1.5 text-xs placeholder:text-neutral-600"
                />
                <button
                  type="button"
                  onClick={() => setSheet("filters")}
                  className={`flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs ${
                    activeFilterCount > 0
                      ? "border-accent/50 bg-accent/10 text-accent"
                      : "border-ink-700 text-neutral-400"
                  }`}
                >
                  Filters
                  {activeFilterCount > 0 && (
                    <span className="rounded-full bg-accent px-1.5 text-[10px] font-semibold text-ink-950">
                      {activeFilterCount}
                    </span>
                  )}
                </button>

                {/*
                  Permanent, not only offered when a search fails. The record
                  in your hand is often one you have never typed into this app,
                  so there is nothing to come up empty first — and a button you
                  can only reach by failing at something else is a button
                  nobody finds.
                */}
                <button
                  type="button"
                  onClick={() => openDiscogsSearch(filters.query.trim())}
                  aria-label="Search Discogs and add a record"
                  className="flex shrink-0 items-center gap-1.5 rounded-md border border-ink-700 px-2.5 py-1.5 text-xs text-neutral-400"
                >
                  <Search className="h-3.5 w-3.5" />
                  Discogs
                </button>
              </div>
              )}
            </div>
          )}

          <div
            className={`hidden shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-ink-800 px-4 py-2 lg:flex ${
              digTarget || searchOpen ? "lg:hidden" : ""
            }`}
          >
            {/* On a narrow window the buttons wrap to a second line rather than
                squeezing the playlist's name to nothing. */}
            <h2 className="min-w-0 max-w-full truncate text-xs font-medium text-neutral-300">
              {activePlaylist ? activePlaylist.name : `Your ${source}`}
            </h2>
            <span className="min-w-0 shrink truncate text-[11px] text-neutral-600">
              {/* "tracks", like the playlist list and set prep: record-only
                  tracks are tracks too, they just play from the vinyl. */}
              {(silence.playable + silence.recordOnly).toLocaleString()}{" "}
              {silence.playable + silence.recordOnly === 1 ? "track" : "tracks"}
              {silence.recordOnly > 0 && (
                <span title="Tracks with no YouTube clip, listed from the Discogs tracklist — play them from the record">
                  {" · "}
                  {silence.recordOnly.toLocaleString()} record only
                </span>
              )}
              {silence.noAudio > 0 && (
                <span title="Discogs holds no audio for these pressings">
                  {" · "}
                  {/* Records, not tracks: each of these is a whole release
                      with no clip and no tracklist, so it isn't one of the
                      tracks counted above. */}
                  {silence.noAudio.toLocaleString()} {silence.noAudio === 1 ? "record" : "records"} without a preview
                </span>
              )}
              {silence.loading > 0 && (
                <span title="Listed, still loading from Discogs — tap one to fetch it next">
                  {" · "}
                  {silence.loading.toLocaleString()} loading
                </span>
              )}
              {silence.notLoaded > 0 && (
                <>
                  {" · "}
                  <button
                    type="button"
                    onClick={() => runSync(source, true)}
                    title="These releases never finished syncing"
                    className="underline decoration-dotted underline-offset-2 hover:text-neutral-300"
                  >
                    {silence.notLoaded.toLocaleString()} not synced
                  </button>
                </>
              )}
            </span>
            {visible.length > 0 && (
              <button
                type="button"
                onClick={toggleSelecting}
                aria-pressed={selecting}
                title={
                  selecting
                    ? "Done picking"
                    : "Pick several tracks — or Cmd/Ctrl-click and Shift-click rows — to add, tag, move or remove them together"
                }
                className={`flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2.5 py-1 text-[11px] ${
                  selecting
                    ? "border-accent/60 bg-accent/10 text-accent"
                    : "border-ink-700 text-neutral-400 hover:border-accent/50 hover:text-accent"
                }`}
              >
                <SelectIcon className="h-3 w-3" />
                {selecting ? "Done" : "Select"}
              </button>
            )}
            {activePlaylist && isCollabPlaylist(activePlaylist) && (
              <span className="min-w-0 truncate text-[11px] text-accent-alt/90">
                {collabLine(activePlaylist, username)}
              </span>
            )}
            {activePlaylist && (
              <button
                type="button"
                onClick={() => setCollabFor(activePlaylist.id)}
                title={
                  isCollabPlaylist(activePlaylist)
                    ? "People on this playlist, and the join link"
                    : "Build this set with other people"
                }
                className={`ml-auto flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1.5 text-[11px] font-medium ${
                  isCollabPlaylist(activePlaylist)
                    ? "border-accent-alt/60 text-accent-alt"
                    : "border-ink-700 text-neutral-200 hover:border-accent-alt/50 hover:text-accent-alt"
                }`}
              >
                <Users className="h-3 w-3" />
                {/* Once it's shared, the count says more than the verb. */}
                {isCollabPlaylist(activePlaylist)
                  ? 1 + activePlaylist.collaborators.length
                  : "Collaborate"}
              </button>
            )}
            {activePlaylist && isCollabPlaylist(activePlaylist) && (
              <button
                type="button"
                onClick={() => setChatFor(activePlaylist.id)}
                title="Talk through the set with everyone on it"
                className="relative flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-accent-alt/60 px-3 py-1.5 text-[11px] font-medium text-accent-alt hover:bg-accent-alt/10"
              >
                <ChatIcon className="h-3 w-3" />
                Chat
                <UnreadBadge count={chatUnread} />
              </button>
            )}
            {activePlaylist && (
              <button
                type="button"
                onClick={() => setPullListFor(activePlaylist.id)}
                title="The whole running order at once — BPMs and every transition — and a way to tick records off as you pull them"
                className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-ink-700 px-3 py-1.5 text-[11px] font-medium text-neutral-200 hover:border-accent/50 hover:text-accent"
              >
                <ListIcon className="h-3 w-3" />
                Whole list
              </button>
            )}
            {activePlaylist && (
              <button
                type="button"
                onClick={() => void duplicatePlaylist(activePlaylist.id)}
                title={
                  isCollabPlaylist(activePlaylist)
                    ? "Your own private copy, to rework the order or borrow from — the shared one stays as it is"
                    : "A copy to rework the order — this one stays as it is"
                }
                className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-ink-700 px-3 py-1.5 text-[11px] font-medium text-neutral-200 hover:border-accent/50 hover:text-accent"
              >
                <CopyIcon className="h-3 w-3" />
                Duplicate
              </button>
            )}
            {activePlaylist && (
              <button
                type="button"
                onClick={() => setActivePlaylistId(null)}
                className="shrink-0 whitespace-nowrap text-[11px] text-neutral-500 hover:text-neutral-200"
              >
                Back to crate
              </button>
            )}
          </div>

          {activePlaylist && sequenceReport && !digTarget && !searchOpen && (
            <SetPrepBar
              report={sequenceReport}
              pitchPercent={pitchPercent}
              onPitchChange={(percent) => void changePitch(percent)}
              onSmoothOrder={canChangeSet ? applySmoothOrder : undefined}
              busy={loading}
              length={setLength(
                visible.map((item) => item.duration),
                transitionSeconds,
              )}
              transitionSeconds={transitionSeconds}
              onTransitionChange={changeBlend}
              open={prepOpen}
              onOpenChange={setPrepOpen}
              viewLabel={
                inYourOrder
                  ? null
                  : ({ artist: "artist", genre: "genre", bpm: "BPM", year: "year" } as Record<string, string>)[
                      playlistView.view
                    ] ?? null
              }
              withoutBpm={visible.filter((item) => item.bpm === null).length}
              onMeasure={startSweep}
              trailing={
                <button
                  type="button"
                  onClick={toggleSelecting}
                  aria-pressed={selecting}
                  aria-label={selecting ? "Done picking" : "Pick several tracks"}
                  className={`flex shrink-0 items-center gap-1 rounded-md border px-2 py-1 text-[11px] ${
                    selecting ? "border-accent/50 bg-accent/10 text-accent" : "border-ink-700 text-neutral-400"
                  }`}
                >
                  <SelectIcon className="h-3.5 w-3.5" />
                  {selecting ? "Done" : "Select"}
                </button>
              }
            />
          )}

          {activePlaylist && !digTarget && !searchOpen && activePlaylist.entries.length > 1 && (
            // On a phone the view chips fold away with set prep; they stay
            // out while a view other than your order is on, so a sorted list
            // never looks like the real running order.
            <div className={prepOpen || !inYourOrder ? "" : "hidden lg:block"}>
              <PlaylistViewBar
                state={playlistView}
                onChange={changePlaylistView}
                onKeep={canChangeSet ? keepPlaylistView : undefined}
                onUndo={
                  !canChangeSet ? undefined : undoRemovalHere ? undoRemoval : undoAvailable ? undoReorder : undefined
                }
                undoLabel={undoRemovalHere ? "Undo remove" : lastOrder?.label}
                busy={loading}
              />
            </div>
          )}

          <div className="min-h-0 flex-1">
            {/*
              Desktop search, in the middle column. Kept mounted once opened
              and hidden when closed, so its results are there to come back
              to; Dig, when open, sits over it.
            */}
            {searchMounted && (
              <section
                aria-labelledby="search-column-title"
                className={`h-full flex-col ${searchOpen && !digTarget ? "hidden lg:flex" : "hidden"}`}
                aria-hidden={!(searchOpen && !digTarget)}
              >
                <div className="flex shrink-0 items-center gap-2 border-b border-ink-800 px-4 py-2">
                  <Search className="h-3.5 w-3.5 text-accent" />
                  <h2 id="search-column-title" className="text-xs font-medium text-neutral-300">
                    Search Discogs
                  </h2>
                  {quickTarget && (
                    <span className="min-w-0 truncate text-[11px] text-neutral-600">
                      · + adds to <span className="text-neutral-400">{quickTarget.name}</span>
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => setSearchOpen(false)}
                    aria-label="Close search"
                    title="Close search (Esc)"
                    className="ml-auto shrink-0 rounded-md border border-ink-700 px-2.5 py-1 text-[11px] text-neutral-400 hover:text-neutral-100"
                  >
                    Close
                  </button>
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto">
                  <DiscogsSearch
                    key={searchSeed}
                    sets={sourceIds}
                    initialQuery={searchSeed}
                    onAddToCollection={addFromSearch}
                    onAddToWantlist={wantFromSearch}
                    onRemoveFromWantlist={unwantFromSearch}
                    localDetail={(id) => detailById.get(id) ?? null}
                    onPlay={playFromSearch}
                    playingKey={current?.key ?? null}
                    onRecordOnly={setRecordCard}
                    onAddToPlaylist={(item, choose) => quickAdd(item, { choose })}
                    addLabel={addLabel}
                    onAddAll={(items, releaseTitle, choose) =>
                      quickAddMany(items, recordAbout(releaseTitle, items.length), { choose })
                    }
                    addAllLabel={addAllLabel}
                    onScan={setScanFiles}
                  />
                </div>
              </section>
            )}
            {digTarget ? (
              <DigDrawer
                key={digTarget.key}
                seed={digTarget}
                seedDetail={recordDetailById.get(digTarget.releaseId) ?? null}
                pool={pool}
                recordPool={allPlayables}
                playingKey={current?.key ?? null}
                collectionIds={sourceIds.collection}
                wantlistIds={sourceIds.wantlist}
                pitchPercent={pitchPercent}
                onClose={() => setDigTarget(null)}
                onPlayLocal={playFrom}
                onPlayRecord={playRecord}
                onAddToPlaylist={(item, choose) => quickAdd(item, { choose })}
                addLabel={addLabel}
                onAddAll={(items, choose) =>
                  quickAddMany(items, recordAbout(digTarget.releaseTitle, items.length), { choose })
                }
                addAllLabel={addAllLabel}
                onRecordOnly={setRecordCard}
                onPivot={pivotFilter}
                onPreviewExternal={previewExternal}
                onWantlistChange={applyWantlistChange}
                say={say}
              />
            ) : searchOpen && isDesktop ? null : loading ? (
              <div className="flex h-full items-center justify-center text-sm text-neutral-600">
                Opening your crate…
              </div>
            ) : (
              <TrackList
                items={visible}
                currentKey={current?.key ?? null}
                // A row in a set is the set being played from there; a row
                // anywhere else is a track being picked.
                onPlay={(index) => playFrom(visible, index, activePlaylist === null)}
                onAdd={activePlaylist ? undefined : (item, choose) => quickAdd(item, { choose })}
                addLabel={addLabel}
                onRemove={
                  activePlaylist && canChangeSet
                    ? (_item, index) => {
                        // In a sorted view the third row is not the third entry.
                        const entry = entryIndexAt(viewOrder, index);
                        if (entry !== null) removeFromPlaylist(entry);
                      }
                    : undefined
                }
                // BPM and length are sortable from the header on a phone too, so
                // the rows show them there, in place of the release title.
                phoneMeta
                addedBy={
                  activePlaylist && isCollabPlaylist(activePlaylist)
                    ? (_item, index) => {
                        const entry = entryIndexAt(viewOrder, index);
                        if (entry === null) return null;
                        // Records from before anyone was credited are the
                        // owner's — the same rule the server applies to
                        // who may take them out.
                        const by = activePlaylist.entries[entry]?.addedBy ?? activePlaylist.owner;
                        return by.toLowerCase() === username.toLowerCase() ? "you" : by;
                      }
                    : undefined
                }
                canRemove={
                  activePlaylist && activePlaylist.role !== "owner"
                    ? (_item, index) => {
                        const entry = entryIndexAt(viewOrder, index);
                        return (
                          entry !== null &&
                          canRemoveEntry(
                            activePlaylist.role,
                            activePlaylist.entries[entry]?.addedBy,
                            username,
                          )
                        );
                      }
                    : undefined
                }
                // Dragging and the transition checks belong to your order:
                // they only mean something between records played in sequence.
                reorderable={Boolean(activePlaylist) && inYourOrder && canChangeSet}
                onReorder={reorderPlaylist}
                selected={selectedKeys}
                selecting={selecting}
                onSelect={selectRow}
                onSelectAll={activePlaylist ? undefined : tickAllShown}
                dragKeys={dragKeys}
                onMoveBlock={activePlaylist && inYourOrder && canChangeSet ? moveSelectionTo : undefined}
                onRemoveRefused={
                  activePlaylist
                    ? (_item, index) => {
                        const entry = entryIndexAt(viewOrder, index);
                        if (entry !== null) refuseRemove(entry);
                      }
                    : undefined
                }
                markRecordOnly={Boolean(activePlaylist)}
                transitions={activePlaylist && inYourOrder ? transitions : undefined}
                sort={activePlaylist ? null : sort}
                onSort={
                  activePlaylist
                    ? undefined
                    : (key: SortKey) => setSort((current) => nextSort(current, key))
                }
                footer={
                  // After the last row: your crate links to the page on Discogs
                  // these records are listed on, your collection or your
                  // wantlist; a set mixes records from anywhere, so it links
                  // to the front door.
                  <DiscogsCredit
                    href={activePlaylist ? undefined : source === "wantlist" ? wantlistUrl(username) : collectionUrl(username)}
                  />
                }
                emptyMessage={
                  activePlaylist
                    ? "This playlist is empty. Add tracks with the + button or the A key."
                    : syncing
                      ? "Still pulling your crate from Discogs…"
                      : pool.length === 0
                        ? `Nothing cached for your ${source} yet. Hit refresh to sync.`
                        : filters.query.trim()
                          ? `Nothing in your crate matches “${filters.query.trim()}”.`
                          : "No clips match those filters."
                }
                emptyAction={
                  /*
                   * Only when a search came up empty, and only in the crate.
                   * "No clips match those filters" is a filter problem and the
                   * answer is to widen them; a name typed into the box that
                   * finds nothing is usually a record you do not own yet, and
                   * that is now a thing this app can fix.
                   */
                  !activePlaylist && !syncing && pool.length > 0 && filters.query.trim() ? (
                    <button
                      type="button"
                      onClick={() => openDiscogsSearch(filters.query.trim())}
                      className="inline-flex items-center gap-1.5 rounded-md border border-ink-700 px-3 py-1.5 text-xs text-neutral-300 hover:border-accent/50 hover:text-accent"
                    >
                      <Search className="h-3.5 w-3.5" />
                      Look for it on Discogs
                    </button>
                  ) : undefined
                }
              />
            )}
          </div>

          {selectionActive && !digTarget && !(searchOpen && isDesktop) && !loading && (
            <SelectionBar
              count={selectedKeys.size}
              hidden={selectedKeys.size - shownTicked}
              shownTotal={visible.length}
              allShownTicked={shownTicked === visible.length}
              target={bulkTarget}
              onAdd={() => addSelection(false)}
              onAddOther={() => addSelection(true)}
              suggestions={suggestTags(trackTags.ranked, NO_TAGS, "", 6).map(([tag]) => tag)}
              tagsReady={trackTags.ready}
              onTag={tagSelection}
              removal={
                activePlaylist && canChangeSet && removal
                  ? { allowed: removal.removed, refused: removal.refused }
                  : undefined
              }
              onRemove={activePlaylist && canChangeSet ? removeSelection : undefined}
              onSelectAll={() => tickAllShown(true)}
              onClear={clearSelection}
            />
          )}
        </main>

        <NowPlaying
          containerRef={containerRef}
          api={api}
          notice={playerNotice}
          youTubeQueue={youTubeQueue}
          tucked={videoTucked}
          covered={!isDesktop && current !== null && videoTucked}
          current={current}
          queuePosition={queueIndex}
          queueLength={queue.length}
          shuffleOn={shuffleOn}
          repeatOn={repeatOn}
          tempo={{
            bpm: currentBpm,
            bpmSource: (currentMeta?.bpmSource ?? null) as BpmSource | null,
            liveBpm: detector.live?.bpm ?? null,
            liveConfidence: detector.live?.confidence ?? 0,
            detectorStatus: detector.status,
            detectorError: detector.error,
            tapCount,
            onTap: handleTap,
            onStartDetector: (kind) => void detector.start(kind),
            onStopDetector: detector.stop,
            onScaleBpm: scaleBpm,
            peek: detector.peek,
            locked: detector.committed !== null,
            fold: { low: fold.low, high: fold.high, pocket: tempoPocket?.name ?? null },
            range: tempoRange,
            onRangeChange: changeTempoRange,
            onClearBpm: clearBpm,
          }}
          onToggleShuffle={shuffleNow}
          onToggleRepeat={() => setRepeatOn((v) => !v)}
          onPrev={() => (api.currentTime > 4 ? api.seek(0) : advance(-1))}
          onNext={() => advance(1)}
          onAddToPlaylist={() => quickAdd(currentRef.current)}
          onChoosePlaylist={() => queueForPlaylist(currentRef.current)}
          addTo={quickTarget?.name ?? null}
          onDig={() => setDigTarget(current)}
          // Picked up from the player: open the playlists so there's
          // somewhere to drop it, wherever the left rail was.
          onTrackDragStart={() => setRail("playlists")}
          want={currentWant}
          tags={
            current && trackTags.ready
              ? {
                  value: trackTags.byKey.get(current.key) ?? NO_TAGS,
                  ranked: trackTags.ranked,
                  onChange: (next) => trackTags.set(current.key, next),
                  onPick: (tag) => pivotFilter("tags", tag),
                }
              : null
          }
          detour={detour ? { label: detour.label } : null}
          onBackToShuffle={endDetour}
          digging={Boolean(digTarget)}
          idle={{
            shuffleLabel: activePlaylist
              ? "Shuffle this playlist"
              : activeFilterCount > 0 || filters.query.trim()
                ? `Shuffle these ${visible.length.toLocaleString()}`
                : `Shuffle your ${source}`,
            onShuffle: shuffleNow,
            recent: orderByRecent(playlists, recentPlaylists)
              .filter((p) => p.id !== activePlaylistId)
              .slice(0, 4)
              .map((p) => ({
                id: p.id,
                name: p.name,
                tracks: p.items.length,
                shared: isCollabPlaylist(p),
              })),
            onOpenPlaylist: openPlaylist,
          }}
        />
      </div>

      {collabFor && playlists.find((p) => p.id === collabFor) && (
        <CollabPanel
          playlist={playlists.find((p) => p.id === collabFor)!}
          me={username}
          onClose={() => setCollabFor(null)}
          onChanged={() => void refreshPlaylists()}
          onLeft={() => {
            const left = collabFor;
            setCollabFor(null);
            if (activePlaylistId === left) setActivePlaylistId(null);
            setPlaylists((previous) => previous.filter((p) => p.id !== left));
            say("You left that playlist.");
          }}
        />
      )}

      {recordCard && (
        <RecordOnlyCard
          key={recordCard.key}
          item={recordCard}
          bpm={bpmByClip.get(recordCard.key) ?? recordCard.bpm}
          bpmFrom={trackMeta.get(recordCard.key)?.bpmSource ?? null}
          onSaveBpm={(bpm, confidence, how) =>
            void saveMeta({
              clipKey: recordCard.key,
              bpm,
              // "auto" for a reading the mic heard: a tap still overrules it,
              // here and on every shared set (repo.shareBpmWithSets).
              bpmSource: how,
              bpmConfidence: confidence,
              musicalKey: null,
              rating: null,
              cueNote: null,
            })
          }
          fold={foldWindow(tempoRange, pocketFor(recordCard.styles, recordCard.genres))}
          tags={
            trackTags.ready
              ? {
                  value: trackTags.byKey.get(recordCard.key) ?? NO_TAGS,
                  ranked: trackTags.ranked,
                  onChange: (next) => trackTags.set(recordCard.key, next),
                }
              : undefined
          }
          addTo={quickTarget?.name ?? null}
          onAdd={() => {
            const item = recordCard;
            setRecordCard(null);
            quickAdd(item);
          }}
          onChoose={() => {
            const item = recordCard;
            setRecordCard(null);
            queueForPlaylist(item);
          }}
          onClose={() => setRecordCard(null)}
        />
      )}

      {chatFor && playlists.find((p) => p.id === chatFor) && (
        <ChatPanel
          playlist={playlists.find((p) => p.id === chatFor)!}
          me={username}
          onClose={() => setChatFor(null)}
          onPeople={() => {
            const id = chatFor;
            setChatFor(null);
            setCollabFor(id);
          }}
          onSeen={() => {
            const seen = chatFor;
            setPlaylists((previous) =>
              previous.map((p) => (p.id === seen && p.unread > 0 ? { ...p, unread: 0 } : p)),
            );
          }}
          lookup={(clipKey) => {
            if (activePlaylist?.id !== chatFor) return null;
            const item = playlistItems.find((p) => p.key === clipKey);
            return item ? { duration: item.duration, bpm: item.bpm } : null;
          }}
          onPlayRecord={(clipKey) => {
            if (activePlaylist?.id !== chatFor) return;
            const index = playlistItems.findIndex((p) => p.key === clipKey);
            if (index >= 0) playFrom(playlistItems, index);
          }}
          onGone={() => {
            const gone = chatFor;
            setChatFor(null);
            if (activePlaylistId === gone) setActivePlaylistId(null);
            setPlaylists((previous) => previous.filter((p) => p.id !== gone));
            say("You're no longer on that playlist.");
          }}
        />
      )}

      {canInvite && invitesOpen && (
        <InvitePanel username={username} onClose={() => setInvitesOpen(false)} />
      )}

      {/* ---- mobile: sticky player bar ---- */}
      {activePlaylist && pullListFor === activePlaylist.id && (
        <PullList
          playlistId={activePlaylist.id}
          name={activePlaylist.name}
          items={playlistItems}
          onClose={() => setPullListFor(null)}
          transitions={transitions}
          addedBy={activePlaylist.entries.map((e) => e.addedBy ?? activePlaylist.owner)}
          collab={isCollabPlaylist(activePlaylist)}
          playingKey={current?.key ?? null}
          // Audition without losing your place: the list stays open and the
          // player bar sits just below it.
          onPlay={(index) => playFrom(playlistItems, index)}
          onReorder={canChangeSet ? reorderPlaylist : undefined}
          // The list is the stored order, so a row's index is its entry's.
          onRemove={canChangeSet ? removeFromPlaylist : undefined}
          canRemove={
            activePlaylist.role !== "owner"
              ? (index) =>
                  canRemoveEntry(activePlaylist.role, activePlaylist.entries[index]?.addedBy, username)
              : undefined
          }
          onRemoveRefused={refuseRemove}
        />
      )}

      <MobileBar
        current={current}
        playing={api.status === "playing"}
        bpm={currentBpm}
        tapCount={tapCount}
        currentTime={api.currentTime}
        duration={api.duration}
        onSeek={api.seek}
        onAddToPlaylist={() => quickAdd(currentRef.current)}
        addLabel={addLabel}
        want={currentWant}
        onTap={handleTap}
        detour={detour ? { label: detour.label } : null}
        onBackToShuffle={endDetour}
        notice={playerNotice}
        // Only for something that is wrong now — a clip that was skipped has
        // nothing left to look at — and only while the video is behind
        // something of ours.
        onShowVideo={
          videoCovered && api.error !== null && playerNotice === api.error
            ? () => {
                setPullListFor(null);
                setVideoAsked(true);
              }
            : null
        }
        onToggle={api.toggle}
        onPrev={() => (api.currentTime > 4 ? api.seek(0) : advance(-1))}
        onNext={() => advance(1)}
        onExpand={() => {
          // The player sheet opens underneath the whole list, so step out of it.
          setPullListFor(null);
          setSheet("player");
        }}
      />

      {/* ---- mobile: find a record that is not in the crate yet ---- */}
      <Sheet
        open={sheet === "search"}
        onClose={() => setSheet("none")}
        title="Search Discogs"
        aboveBar
      >
        {/*
          No scroll container here: the Sheet already scrolls its children, and
          nesting a second one is how a list ends up moving the wrong thing
          under your thumb. The panel's own header is `sticky`, so it pins to
          the Sheet's scroller the way Bandcamp's does.

          The minimum height stops the sheet snapping from one line to full
          height the moment results land, which in the hand reads as a jump.
        */}
        <div className="min-h-[60vh]">
          <DiscogsSearch
            key={searchSeed}
            sets={sourceIds}
            initialQuery={searchSeed}
            onAddToCollection={addFromSearch}
            onAddToWantlist={wantFromSearch}
            onRemoveFromWantlist={unwantFromSearch}
            localDetail={(id) => detailById.get(id) ?? null}
            onPlay={playFromSearch}
            playingKey={current?.key ?? null}
            onRecordOnly={setRecordCard}
            onAddToPlaylist={(item, choose) => quickAdd(item, { choose })}
            addLabel={addLabel}
            onAddAll={(items, releaseTitle, choose) =>
              quickAddMany(items, recordAbout(releaseTitle, items.length), { choose })
            }
            addAllLabel={addAllLabel}
            onScan={(files) => {
              setSheet("none");
              setScanFiles(files);
            }}
          />
        </div>
      </Sheet>

      {/* ---- mobile: what am I looking at ---- */}
      <Sheet
        open={sheet === "source"}
        onClose={() => setSheet("none")}
        title="Play from"
      >
        <div className="px-4 pb-4">

          <div className="mb-4 grid grid-cols-2 gap-2">
            {(["collection", "wantlist"] as const).map((value) => (
              <button
                key={value}
                type="button"
                onClick={() => {
                  switchSource(value);
                  setSheet("none");
                }}
                className={`rounded-lg border px-3 py-2.5 text-xs font-medium capitalize ${
                  !activePlaylist && source === value
                    ? "border-accent/50 bg-accent/10 text-accent"
                    : "border-ink-700 text-neutral-300"
                }`}
              >
                Your {value}
              </button>
            ))}
          </div>

          <PlaylistPanel
            playlists={playlists}
            activeId={activePlaylistId}
            onSelect={(id) => {
              if (id === null) setActivePlaylistId(null);
              else openPlaylist(id);
              setSheet("none");
            }}
            onCreate={(name) => void createPlaylist(name)}
            onDelete={(id) => void deletePlaylist(id)}
            onRename={(id, name) => void renamePlaylist(id, name)}
            onPlay={(id, shuffled) => {
              playPlaylist(id, shuffled);
              setSheet("none");
            }}
            onExport={exportPlaylists}
            onExportOne={exportPlaylist}
            onMerge={(id) => {
              setSheet("none");
              mergePlaylist(id);
            }}
            onDuplicate={(id) => {
              // The copy opens behind the sheet: close it so you're looking at it.
              setSheet("none");
              void duplicatePlaylist(id);
            }}
            onImport={(file) => void importPlaylists(file)}
            onShare={(id, shared) => void sharePlaylist(id, shared)}
            sharedIds={sharedIds}
            me={username}
            onCollaborate={(id) => {
              setSheet("none");
              setCollabFor(id);
            }}
          />
        </div>
      </Sheet>

      {/* ---- mobile: filters ---- */}
      <Sheet
        open={sheet === "filters"}
        onClose={() => setSheet("none")}
        title={`Filters${activeFilterCount > 0 ? ` · ${activeFilterCount}` : ""}`}
        footer={
          <div className="flex items-center justify-between gap-3">
            <span className="text-[11px] text-neutral-500">
              {visible.length.toLocaleString()} of {pool.length.toLocaleString()}
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setFilters(emptyFilters)}
                disabled={activeFilterCount === 0}
                className="rounded-md border border-ink-700 px-3 py-1.5 text-xs text-neutral-400 disabled:opacity-40"
              >
                Clear all
              </button>
              <button
                type="button"
                onClick={() => setSheet("none")}
                className="rounded-md bg-accent px-3 py-1.5 text-xs font-semibold text-ink-950"
              >
                Show {visible.length.toLocaleString()}
              </button>
            </div>
          </div>
        }
      >
        <Filters
          facets={facets}
          filters={filters}
          onChange={setFilters}
          matched={filtered.length}
          total={pool.length}
          currentBpm={currentBpm}
          pitchPercent={pitchPercent}
          onPitchChange={(percent) => void changePitch(percent)}
        />
      </Sheet>

      {/* ---- mobile: the full player ---- */}
      <Sheet
        open={sheet === "player"}
        onClose={() => setSheet("none")}
        title={current ? current.title : "Player"}
        aboveBar
      >
        <div className="px-4 pb-4">
          {current ? (
            <>
              <p className="text-sm text-neutral-300">{current.artist}</p>
              <p className="mt-0.5 text-xs text-neutral-600">
                {current.releaseTitle}
                {current.year ? ` · ${current.year}` : ""}
              </p>

              <div className="mt-4 grid grid-cols-2 gap-2">
                {/* One tap to your current set, and Other… for any other one. */}
                <div className="flex min-w-0 gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      quickAdd(currentRef.current);
                      if (!quickTarget) setSheet("none");
                    }}
                    className="min-w-0 flex-1 truncate rounded-lg border border-ink-700 px-3 py-2.5 text-xs font-medium text-neutral-200"
                  >
                    {addLabel}
                  </button>
                  {quickTarget && (
                    <button
                      type="button"
                      onClick={() => {
                        queueForPlaylist(currentRef.current);
                        setSheet("none");
                      }}
                      aria-label="Add to another playlist"
                      className="shrink-0 rounded-lg border border-ink-700 px-2.5 py-2.5 text-xs text-neutral-400"
                    >
                      Other…
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setDigTarget(current);
                    setSheet("none");
                  }}
                  className="rounded-lg border border-ink-700 px-3 py-2.5 text-xs font-medium text-neutral-200"
                >
                  Dig from this
                </button>
              </div>

              {/*
                Not yours: the heart, at full size. The bar gave up its share
                button to make room for the heart, so share comes here.
              */}
              {currentWant && (
                <div className="mt-2 grid grid-cols-2 gap-2">
                  <WantButton want={currentWant} variant="wide" />
                  <ShareButton track={current} variant="wide" />
                </div>
              )}

              {/*
                The clip in YouTube itself, for the notes people keep there.
                A wantlist is per record on Discogs; for one track off a
                record you don't want whole, a YouTube list (or a playlist
                here) is the honest answer, and this is the way out to it.
              */}
              {current?.videoId && (
                <div className="mt-2 flex gap-2">
                  <YouTubeLink videoId={current.videoId} className="min-w-0 flex-1" />
                  {/* And what follows it, beside it: a locked phone and a car's buttons are YouTube's app's to do. */}
                  <YouTubeQueueLink ids={youTubeQueue} variant="beside" />
                </div>
              )}

              {/* Beside the record it describes, linking to that record's page. */}
              {current && isReleaseId(current.releaseId) && (
                <p className="mt-2 text-center text-[11px] text-neutral-500">
                  <DiscogsCredit href={releaseUrl(current.releaseId)} />
                </p>
              )}

              {/*
                The rest of the record, right here. Tapping a track plays the
                record from it as a detour — the sheet stays open so you can
                flip through the EP, and Back to shuffle in the bar returns
                you to the track after the one you left.
              */}
              {currentRecord && (
                <div className="-mx-4 mt-4">
                  <RecordSection
                    order={currentRecord}
                    releaseTitle={current.releaseTitle}
                    year={current.year}
                    onPlay={(index) =>
                      playRecord(
                        recordQueue(currentRecord),
                        index,
                        current.releaseTitle || "this record",
                      )
                    }
                    onPlayExtra={(item) =>
                      playRecord([item], 0, current.releaseTitle || "this record")
                    }
                    onRecordOnly={setRecordCard}
                    onAdd={(item, choose) => quickAdd(item, { choose })}
                    addLabel={addLabel}
                    onAddAll={(items, choose) =>
                      quickAddMany(items, recordAbout(current.releaseTitle, items.length), { choose })
                    }
                    addAllLabel={addAllLabel}
                  />
                </div>
              )}

              <div className="mt-3 flex items-center gap-2">
                {/* Same press-not-release timing as the desktop button, and it
                    matters more here: a finger lifting off glass lands later
                    and less consistently than a mouse button coming up. */}
                <button
                  type="button"
                  onPointerDown={(event) => {
                    if (event.button !== 0) return;
                    handleTap(event.timeStamp);
                  }}
                  onClick={(event) => {
                    if (event.detail === 0) handleTap(event.timeStamp);
                  }}
                  className="flex-1 touch-manipulation select-none rounded-lg border border-accent/40 bg-accent/10 py-2.5 text-xs font-semibold text-accent active:bg-accent/20"
                >
                  TAP {tapCount > 0 ? tapCount : ""}
                </button>
                <button
                  type="button"
                  onClick={() => scaleBpm(0.5)}
                  className="rounded-lg border border-ink-700 px-3 py-2.5 font-mono text-xs text-neutral-400"
                >
                  ÷2
                </button>
                <button
                  type="button"
                  onClick={() => scaleBpm(2)}
                  className="rounded-lg border border-ink-700 px-3 py-2.5 font-mono text-xs text-neutral-400"
                >
                  ×2
                </button>
                <button
                  type="button"
                  onClick={clearBpm}
                  className="rounded-lg border border-ink-700 px-3 py-2.5 text-xs text-neutral-500"
                  aria-label="Clear this reading"
                >
                  ✕
                </button>
              </div>

              {trackTags.ready && (
                <div className="mt-4">
                  <p className="mb-1.5 flex items-baseline justify-between text-[10px] uppercase tracking-wider text-neutral-500">
                    <span className="font-semibold">Your tags</span>
                    <span className="normal-case tracking-normal text-neutral-600">only you see them</span>
                  </p>
                  <TagEditor
                    key={current.key}
                    tags={trackTags.byKey.get(current.key) ?? NO_TAGS}
                    ranked={trackTags.ranked}
                    onChange={(next) => trackTags.set(current.key, next)}
                    onPick={(tag) => {
                      setSheet("none");
                      pivotFilter("tags", tag);
                    }}
                    label={`Your tags for ${current.title}`}
                  />
                </div>
              )}

              {/*
                Auto detection is offered here too, and says plainly that it is
                desktop-only rather than failing silently when tapped on a
                phone. getDisplayMedia does not exist on any mobile browser —
                telling someone that up front is better than a picker that
                never appears.
              */}
              <p className="mt-3 text-[11px] leading-relaxed text-neutral-600">
                {detector.status === "listening"
                  ? "Listening — tempos are being measured automatically."
                  : "Automatic detection needs desktop Chrome. On a phone, tap the beat above."}
              </p>
            </>
          ) : (
            <p className="text-xs text-neutral-600">Nothing playing.</p>
          )}
        </div>
      </Sheet>

      {scanFiles && (
        <ScanSheet
          files={scanFiles}
          sets={sourceIds}
          localDetail={(id) => detailById.get(id) ?? null}
          targetName={quickTarget?.name ?? null}
          playingKey={current?.key ?? null}
          playing={api.status === "playing"}
          // Hear a scanned record before adding it: the search column's play,
          // a detour that Back to shuffle returns from.
          onPlay={playFromSearch}
          onToggle={api.toggle}
          onAddTracks={(items, about, choose) => {
            // The sheet closes first: the picker sits under it otherwise.
            setScanFiles(null);
            quickAddMany(items, about, { choose });
          }}
          onAddToCollection={addFromSearch}
          onAddToWantlist={wantFromSearch}
          onSearchInstead={(query) => {
            setScanFiles(null);
            openDiscogsSearch(query);
          }}
          onClose={() => setScanFiles(null)}
        />
      )}

      {picker && (
        <div
          /*
            Bottom sheet on a phone, centred dialog from `sm` up. A modal
            floating in the middle of a phone puts the thing you have to tap
            where the thumb does not reach, and every music app on a handset
            solved this the same way for the same reason.

            sm:justify-center matters: justify-end (for the phone's sheet)
            also applies to the grid, where it pushed the one column — and
            the dialog with it — against the right edge of the window.
          */
          className="fixed inset-0 z-50 flex flex-col justify-end bg-black/70 sm:grid sm:place-items-center sm:justify-center sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-label={picker.title}
          /*
            Esc closes it even from inside the name field. The window-level
            shortcut handler ignores keys typed into inputs (it only blurs),
            and on a desktop that field has focus as soon as this opens, so
            Esc used to take two presses.
          */
          onKeyDown={(event) => {
            if (event.key === "Escape") setPicker(null);
          }}
          onClick={(e) => e.target === e.currentTarget && setPicker(null)}
        >
          <div className="w-full rounded-t-2xl border-t border-ink-700 bg-ink-900 p-4 pb-[calc(1rem+env(safe-area-inset-bottom))] sm:max-w-sm sm:rounded-lg sm:border sm:pb-4">
            {/* Grab handle — the signal that this dismisses. Phones only. */}
            <div className="mb-3 flex justify-center sm:hidden" aria-hidden="true">
              <span className="h-1 w-9 rounded-full bg-ink-600" />
            </div>
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-neutral-100">{picker.title}</h3>
                <p className="mt-0.5 truncate text-xs text-neutral-500">{picker.about}</p>
              </div>
              {/*
                An explicit dismiss. The backdrop still closes it, but a sheet
                that no longer closes itself needs a target you can see — on a
                phone "tap outside the box" is a guess.
              */}
              <button
                type="button"
                onClick={() => setPicker(null)}
                aria-label="Done"
                className="-mr-1 -mt-1 shrink-0 rounded-full px-3 py-1 text-xs text-neutral-500 hover:bg-ink-800 hover:text-neutral-200"
              >
                Done
              </button>
            </div>

            {/*
              The sheet stays open after an add. One record often belongs in
              more than one set — a warm-up list and a peak-time list share
              plenty — and closing after the first tap makes the second add
              cost the whole journey again. Rows confirm in place instead, and
              you leave when you are done rather than when the app decides.
            */}
            <ul className="my-3 max-h-56 space-y-1 overflow-y-auto">
              {orderByRecent(playlists, recentPlaylists).map((playlist, index) => {
                const added = justAdded.has(playlist.id);
                const isDefault = index === 0 && recentPlaylists.length > 0;
                // Ticked in this very playlist, or the set being merged: it holds them all already.
                const isSource =
                  (picker.fromSelection && playlist.id === activePlaylist?.id) || playlist.id === picker.excludeId;
                // A set you're only listening on takes nothing from you.
                const listening = !canEditSet(playlist.role);
                return (
                  <li key={playlist.id}>
                    <button
                      type="button"
                      disabled={isSource || listening}
                      onClick={() => {
                        const [only] = picker.items;
                        if (picker.items.length === 1 && only) void addToPlaylist(playlist.id, only);
                        else void addManyToPlaylist(playlist.id, picker.items);
                        setRecentPlaylists((r) => promote(r, playlist.id));
                        setJustAdded((a) => new Set(a).add(playlist.id));
                      }}
                      /*
                        The first row is the default target, not merely the
                        first row. Recency is a real prediction — you are
                        usually still filling the list you were just filling —
                        so it gets a border and a tint and reads as "this one,
                        unless you say otherwise". Everything below stays
                        one tap away.

                        It only gets that treatment once something has actually
                        been added this session. Before that the order is
                        arbitrary and dressing row one as a prediction would be
                        inventing confidence we do not have.
                      */
                      className={`flex w-full items-center gap-2 rounded-md border px-2 text-left text-xs hover:bg-ink-800 disabled:pointer-events-none disabled:opacity-40 ${
                        isDefault ? "border-accent/40 bg-accent/5 py-2.5" : "border-transparent py-2"
                      } ${added ? "text-accent" : isDefault ? "text-accent" : "text-neutral-300"}`}
                    >
                      <span className="w-4 shrink-0 text-center">
                        {added ? "✓" : "+"}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{playlist.name}</span>
                      {isSource && (
                        <span className="shrink-0 text-[10px] text-neutral-500">
                          {playlist.id === picker.excludeId ? "that's this one" : "they're from here"}
                        </span>
                      )}
                      {listening && !isSource && <span className="shrink-0 text-[10px] text-neutral-500">listening only</span>}
                      {/*
                        Only the first row is marked, and only when something
                        actually put it there. A badge on every row would be
                        noise; a badge on row one when the order is arbitrary
                        would be a lie.
                      */}
                      {isDefault && !added && (
                        <span className="shrink-0 rounded-sm bg-accent/15 px-1.5 py-0.5 text-[10px] text-accent">
                          last used
                        </span>
                      )}
                      <span className="shrink-0 text-neutral-600">
                        {playlist.items.length}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>

            <form
              onSubmit={(event) => {
                event.preventDefault();
                const input = event.currentTarget.elements.namedItem(
                  "name",
                ) as HTMLInputElement | null;
                const name = input?.value.trim();
                if (!name) return;
                void createPlaylist(name, picker.items);
                setPicker(null);
                // A selection that went into a new set has done its job.
                if (picker.fromSelection) clearSelection();
              }}
              className="flex gap-1.5 border-t border-ink-800 pt-3"
            >
              {/*
                Focused on open only with a mouse. On a phone, focusing it
                threw the keyboard up over the list you opened this to pick
                from — and iOS zoomed in on the field as it did. The playlists
                are the main event; typing a new name is the fallback.
              */}
              <input
                name="name"
                autoFocus={finePointer}
                maxLength={80}
                enterKeyHint="done"
                autoCapitalize="words"
                placeholder="…or a new playlist"
                className="min-w-0 flex-1 rounded-md border border-ink-700 bg-ink-850 px-2 py-1.5 text-xs"
                aria-label="New playlist name"
              />
              <button
                type="submit"
                className="shrink-0 rounded-md bg-accent px-3 text-xs font-semibold text-ink-950"
              >
                Create
              </button>
            </form>
          </div>
        </div>
      )}

      {toast && (
        <div
          role="status"
          aria-live="polite"
          // Above the phone's player bar, not over its transport: a toast
          // there covered play/pause and the track name for its whole life.
          // No bar on a desktop, so this is the old bottom-4.
          // And above the selection bar when there is one (SelectionBar).
          // w-max: a box hung from left-1/2 shrinks to half the screen, which
          // wrapped every message longer than a few words on a phone.
          // And over the Whole list while it is open: a remove there says
          // which track went and offers it back, and under the panel that
          // message — and its Undo — could not be seen or pressed.
          style={{ bottom: "calc(var(--mobile-bar-h, 0px) + var(--selection-bar-h, 0px) + 1rem)" }}
          className={`pointer-events-none fixed left-1/2 ${pullListOpen ? "z-65" : "z-50"} flex w-max max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-1 rounded-full border border-ink-700 bg-ink-850/95 text-center text-xs text-neutral-200 shadow-xl backdrop-blur-sm ${
            toast.undo && canUndoRemoval ? "py-1 pl-4 pr-1.5" : "px-4 py-2"
          }`}
        >
          <span>{toast.text}</span>
          {toast.undo && canUndoRemoval && (
            /*
              The one message you can press. The rest of it lets a tap through
              to whatever is underneath; this is a real button, thumb-sized on
              a phone, because the remove it undoes was one small tap.
            */
            <button
              type="button"
              onClick={() => {
                setToast(null);
                undoRemoval();
              }}
              className="pointer-events-auto flex min-h-8 shrink-0 items-center rounded-full px-3 font-semibold text-accent hover:bg-ink-800 pointer-coarse:min-h-11"
            >
              Undo
            </button>
          )}
        </div>
      )}
    </div>
  );
}
