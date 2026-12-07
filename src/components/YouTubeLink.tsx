"use client";

/**
 * "Open on YouTube": the clip that's playing, in YouTube itself.
 *
 * Asked for by a friend who keeps his wants-of-single-tracks as a YouTube
 * list — Discogs has no per-track wantlist, so the link is where his notes
 * go. It is a plain link in a new tab: nothing is embedded, nothing is
 * fetched, and the id is the one Discogs gave us, already checked to be a
 * YouTube id (lib/discogs.ts); it is checked again here because a URL is
 * being built from it.
 */

import { youTubeListUrl } from "@/client/playerQueue";
import { ExternalIcon } from "./Icons";

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

export function youtubeWatchUrl(videoId: string | null | undefined): string | null {
  return videoId && YOUTUBE_ID.test(videoId) ? `https://www.youtube.com/watch?v=${videoId}` : null;
}

export function YouTubeLink({
  videoId,
  variant = "wide",
  className = "",
}: {
  videoId: string | null | undefined;
  /** `wide` matches the player sheet's buttons; `text` is a small inline link. */
  variant?: "wide" | "text";
  className?: string;
}) {
  const href = youtubeWatchUrl(videoId);
  if (!href) return null;
  const base =
    variant === "wide"
      ? "flex w-full items-center justify-center gap-1.5 rounded-md border border-ink-700 bg-ink-850 py-2 text-xs font-medium text-neutral-300 hover:border-ink-600 hover:text-white"
      : "inline-flex items-center gap-1 text-[11px] text-neutral-500 underline-offset-2 hover:text-neutral-200 hover:underline";
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title="Open this clip on YouTube, in a new tab"
      className={`${base} ${className}`}
    >
      {/* A plain "opens elsewhere" arrow, not a brand mark. */}
      <svg viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
      </svg>
      Open on YouTube
    </a>
  );
}

/**
 * "Continue in YouTube": what is playing and what follows it, opened as a
 * list on YouTube itself.
 *
 * For what a player inside a web page cannot do. A phone pauses it when the
 * screen locks; YouTube's own app keeps going for a Premium member, and takes
 * a car's buttons the way any music app does.
 *
 * The ids are the player's own list from the playing clip onwards
 * (client/playerQueue.ts says why it must be that list and no other). Nothing
 * is drawn for a single clip — "Open on YouTube" is already that link.
 *
 * It is the second thing you might want from YouTube, not the first, so it is
 * drawn as an aside to something that was already there and takes no room of
 * its own: `beside` is a short button that shares a row with "Open on
 * YouTube" ("+ next 4"); `inline` is a few words on the line that counts the
 * queue.
 */
export function YouTubeQueueLink({
  ids,
  variant,
  className = "",
}: {
  ids: readonly string[];
  variant: "beside" | "inline";
  className?: string;
}) {
  const list = ids.length > 1 ? youTubeListUrl(ids) : null;
  if (!list || list.sent < 2) return null;
  const after = list.sent - 1;
  const clips = after === 1 ? "clip" : "clips";
  const left = list.total - list.sent;
  const says =
    `Opens this clip and the next ${after} as a list on YouTube — in its app, if you have it.` +
    (left > 0 ? ` A list there holds ${list.sent}; ${left} more follow here.` : "");
  const shared = {
    href: list.url,
    target: "_blank",
    rel: "noopener noreferrer",
    title: says,
    "aria-label": `Continue in YouTube: this clip and the next ${after} ${clips}`,
    "data-youtube-queue": "",
  } as const;
  if (variant === "beside") {
    return (
      <a
        {...shared}
        className={`flex shrink-0 items-center justify-center whitespace-nowrap rounded-md border border-ink-700 bg-ink-850 px-3 py-2 text-xs font-medium tabular-nums text-neutral-400 hover:border-ink-600 hover:text-white ${className}`}
      >
        + next {after}
      </a>
    );
  }
  return (
    <a
      {...shared}
      className={`inline-flex items-center gap-1 text-neutral-400 underline-offset-2 hover:text-neutral-200 hover:underline ${className}`}
    >
      continue in YouTube
      <ExternalIcon className="h-2.5 w-2.5" />
    </a>
  );
}
