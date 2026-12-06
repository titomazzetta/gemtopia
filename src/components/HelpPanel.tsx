"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useFinePointer } from "@/client/useFinePointer";
import { SHORTCUTS } from "./Shortcuts";
import { DiscogsCredit, DiscogsDisclaimer } from "./DiscogsCredit";
import { ChatIcon, Compass, Disc, ListIcon, Metronome, Plus, Share, Shuffle, Users } from "./Icons";

/**
 * "How it works" — what `?` (and the ? button) opens.
 *
 * It used to be the keyboard list alone, which explained the keys to people
 * who already knew the features and nothing to anyone else. Now it says how
 * each part of the app is used, in the words a DJ would use, worded for the
 * device you're holding (drag on a desktop, + on a phone), with the keys as
 * the second tab and a way to replay the welcome tour.
 */

interface Section {
  icon: ReactNode;
  title: string;
  body: (fine: boolean) => ReactNode;
}

const k = (key: string) => (
  <kbd className="rounded-sm border border-ink-600 bg-ink-850 px-1 font-mono text-[10px] text-neutral-200">{key}</kbd>
);

export const HELP: ReadonlyArray<Section> = [
  {
    icon: <Disc className="h-4 w-4" />,
    title: "Your crate",
    body: () => (
      <>
        Your Discogs collection (or wantlist), synced to this device. The first sync is slow — Discogs
        allows 60 requests a minute — but anything already loaded plays straight away. Tracks with no
        YouTube clip are still listed, marked <b>record only</b> with a disc: tap one — here, in a
        record&apos;s tracklist or in a Discogs search — for its side, length, a tap pad and Add to
        playlist.{" "}
        <b>Kept on this device:</b> the crate lives in this browser, and a browser may clear what a
        site has saved — Safari does when you haven&apos;t touched the site in seven days of
        browsing. Gemtopia asks the browser to keep it; the account menu (your name, at the top)
        shows the answer, and has the button where a browser wants you to ask yourself. On an
        iPhone, having Gemtopia on your Home Screen counts. Playlists, tempos and tags are on your
        account, not here, and aren&apos;t lost that way.
      </>
    ),
  },
  {
    icon: <Shuffle className="h-4 w-4" />,
    title: "Listen and filter",
    body: (fine) => (
      <>
        <b>Shuffle</b> plays what&apos;s on screen. Cut it down first with filters — style, label,
        decade, tempo, or your Discogs <b>folders</b>: tick one to hear only it, or switch to{" "}
        <b>hide</b> to leave it out (the listening albums, say) — that choice stays for next time.
        Tap the artist or record of what&apos;s playing to hear the whole release in running order.
        {fine && <> Click a column header to sort.</>}
      </>
    ),
  },
  {
    icon: <Plus className="h-4 w-4" />,
    title: "Build a set",
    body: (fine) => (
      <>
        {fine ? (
          <>
            <b>Drag</b> any row, or what&apos;s playing (by its title, artist or record), onto a playlist in the sidebar, or
            press {k("A")} / the <b>+</b>. The first add asks which set; after that it&apos;s one tap
            to that set, named on the button — <b>Other…</b> or Shift+{k("A")} picks another.
          </>
        ) : (
          <>
            Tap <b>+</b> on a row, or on the player bar while something plays.
          </>
        )}{" "}
        In a playlist,{" "}
        {fine ? "drag" : "press and hold"} a row to move it — the green line is where it lands.{" "}
        <b>Whole list</b> shows the set at once and moves records the same way; the bin on a row
        takes it out.{" "}
        {!fine && (
          <>
            On a phone a playlist&apos;s list has the whole screen and the video sits behind it —{" "}
            <b>Video</b>, top right, brings it forward.{" "}
          </>
        )}
        <b>Select</b> picks several at once
        {fine ? (
          <>
            {" "}
            (or {k("⌘")}/Ctrl-click and Shift-click rows, or the box at the top for everything shown)
          </>
        ) : null}
        : add them all to a set, tag them, remove them, or {fine ? "drag" : "hold"} one to move them
        together. Take a track out by mistake and the message that names it offers <b>Undo</b> — so
        does the set&apos;s bar, until your next change. On a shared set you can take out what you added
        (everything, with full control); a lock marks the rest, and{" "}
        <b>Leave</b> under its <b>⋯</b> takes it off your list.{" "}
        <b>Set prep</b> checks every transition against your decks&apos; pitch range.{" "}
        <b>Add all</b> on a record&apos;s tracklist (in Dig, on a search result, or on the phone&apos;s
        player sheet) puts the whole EP in your set in order. The camera button beside the search box{" "}
        <b>scans</b> a record — photograph the barcode, the label or the sleeve, a whole stack at once —
        and each photo becomes a card to confirm, hear (tap a track; <b>Back to shuffle</b> returns you),
        tick tracks on, and add to the set in photo order, or to your collection or wantlist. Search has
        an <b>Artist</b> field for an artist&apos;s records alone, the heart on a result is filled when the
        record is already on your wantlist (press it again to take it off), and <b>Open on YouTube</b> on the
        player opens the clip itself. <b>Next and previous on a car, a headset or the lock screen</b> work
        in a set, after a shuffle, and from the second track when you picked one by hand — a picked track
        starts at once, by itself. <b>Carry on in YouTube</b> opens what&apos;s playing and what follows as a
        list on YouTube itself. Leave the app and come back and it <b>picks up where you left off</b>:
        the set open, the clip cued where it was (tap play), the search as you left it. <b>Duplicate</b> gives you a private copy
        of any playlist you&apos;re on, shared ones included, to rework without touching the original;
        <b>Merge into…</b> adds everything in a playlist to another one and keeps the first; a
        playlist&apos;s <b>⋯</b> also exports it as a file that <b>Import</b> brings back.
      </>
    ),
  },
  {
    icon: <Metronome className="h-4 w-4" />,
    title: "BPM",
    body: (fine) => (
      <>
        Tap along with {fine ? <>{k("T")} or </> : null}<b>TAP</b>, or press <b>Detect</b> (Chrome reads
        the tab&apos;s audio). <b>Measure</b> plays through everything without a BPM and logs it. Under
        it, <b>Your tags</b>: your own words for a track — deep, opening, closing — that the search box
        (<b>#deep</b>) and the Tags filter find again, in your collection and your wantlist. Your tempos
        and tags are yours — nobody else sees them, not even on a shared set.
      </>
    ),
  },
  {
    icon: <Compass className="h-4 w-4" />,
    title: "Dig",
    body: (fine) => (
      <>
        {fine ? <>{k("D")} or </> : null}<b>Dig from this</b> on what&apos;s playing: what else you own
        that connects to it, then beyond your crate — other versions, the remixer, the label, the era.
        Heart a record to put it on your Discogs wantlist — on its card, or on the player while
        it&apos;s playing{fine ? <> ({k("W")})</> : null}, for anything you don&apos;t own.
      </>
    ),
  },
  {
    icon: <Users className="h-4 w-4" />,
    title: "Back-to-back",
    body: () => (
      <>
        <b>Collaborate</b> on a playlist makes a join link. Shared playlists are amber; everyone who joins
        adds and reorders, takes out only what they added, and each row says who brought it. In the same
        panel, set each person to <b>Listen</b> (play and chat, change nothing), <b>Add</b> or{" "}
        <b>Full control</b> (take out anyone&apos;s records, rename it) — the chat says when you do.
      </>
    ),
  },
  {
    icon: <ChatIcon className="h-4 w-4" />,
    title: "Chat",
    body: () => (
      <>
        Every shared playlist has a chat for the order and the blends, with small notes when records
        are added or taken out. The number on the chat button, the playlist and by the logo is what&apos;s new since you last read it — on any device.
      </>
    ),
  },
  {
    icon: <ListIcon className="h-4 w-4" />,
    title: "Take it with you",
    body: (fine) => (
      <>
        {fine
          ? "Install it as an app from the browser's address bar (Chrome, Edge), or Add to Dock in Safari."
          : "Share → Add to Home Screen, and it opens full screen like an app."}{" "}
        Playlists are private to your account unless you share them.
      </>
    ),
  },
  {
    icon: <Share className="h-4 w-4" />,
    title: "Share",
    body: () => (
      <>
        The share icon on a row sends the record&apos;s Discogs page. A playlist can have a read-only
        link anyone can open and play; turn it off and the link is dead.
      </>
    ),
  },
];

export function HelpPanel({
  onClose,
  onReplayTour,
}: {
  onClose: () => void;
  onReplayTour: () => void;
}) {
  const fine = useFinePointer();
  const [tab, setTab] = useState<"how" | "keys">("how");
  const closeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 sm:items-center sm:p-4"
      onClick={onClose}
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="help-title"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === "Escape") onClose();
        }}
        className="flex max-h-[85vh] w-full max-w-lg flex-col rounded-t-2xl border border-ink-700 bg-ink-900 shadow-2xl sm:rounded-xl"
      >
        <div className="flex shrink-0 items-center gap-3 border-b border-ink-800 px-4 py-3">
          <h2 id="help-title" className="text-sm font-semibold text-neutral-100">
            How it works
          </h2>
          <div role="tablist" className="ml-1 flex rounded-md border border-ink-700 p-0.5 text-[11px]">
            {(["how", "keys"] as const).map((value) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={tab === value}
                onClick={() => setTab(value)}
                className={`rounded-sm px-2 py-0.5 ${tab === value ? "bg-ink-700 text-neutral-100" : "text-neutral-400"}`}
              >
                {value === "how" ? "Features" : "Keyboard"}
              </button>
            ))}
          </div>
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            className="ml-auto rounded-sm border border-ink-700 px-2 py-0.5 text-[11px] text-neutral-400 hover:text-neutral-100"
          >
            Close
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {tab === "how" ? (
            <ul className="space-y-3.5">
              {HELP.map((section) => (
                <li key={section.title} className="flex gap-3">
                  <span className="mt-0.5 shrink-0 text-accent">{section.icon}</span>
                  <div>
                    <h3 className="text-[13px] font-medium text-neutral-100">{section.title}</h3>
                    <p className="mt-0.5 text-[12px] leading-relaxed text-neutral-400 [&_b]:font-medium [&_b]:text-neutral-200">
                      {section.body(fine)}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-2 text-[12px]">
              {SHORTCUTS.map(({ keys, action }) => (
                <div key={action} className="contents">
                  <dt className="flex gap-1">
                    {keys.map((key) => (
                      <kbd
                        key={key}
                        className="min-w-[1.6rem] rounded-sm border border-ink-600 bg-ink-850 px-1.5 py-0.5 text-center font-mono text-[11px] text-neutral-200"
                      >
                        {key}
                      </kbd>
                    ))}
                  </dt>
                  <dd className="text-neutral-400">{action}</dd>
                </div>
              ))}
            </dl>
          )}
        </div>

        <div className="shrink-0 border-t border-ink-800 px-4 py-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
          <button
            type="button"
            onClick={onReplayTour}
            className="text-[12px] text-accent underline-offset-2 hover:underline"
          >
            Replay the welcome tour
          </button>
          {/* Discogs' two notices, in Discogs' words (lib/discogsNotices.ts). */}
          <div className="mt-2 space-y-0.5 text-[11px] leading-relaxed text-neutral-500">
            <p>
              <DiscogsCredit />
            </p>
            <DiscogsDisclaimer />
          </div>
        </div>
      </div>
    </div>
  );
}
