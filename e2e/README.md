# Browser flows

End-to-end checks in a real Chromium against a built, running Gemtopia — with
Discogs and YouTube faked at the browser, so no account, no token and no
network are needed.

```
# once: the browser
npx playwright install chromium

# the app, with the CI placeholder environment (.github/workflows/ci.yml → env)
export DISCOGS_CONSUMER_KEY=… SESSION_SECRET=… CHAT_MASTER_KEY=… DATABASE_URL=… APP_ORIGIN=http://localhost:3000 …
npm run db:migrate && npm run build && npm run start -- --port 3000 &

# the flows
npm run e2e              # every flow in e2e/flows
npm run e2e -- crate     # one of them
```

Screenshots land in `e2e/out/<flow>/`.

## How it works

- `lib/harness.mjs` seals a session the way `lib/session.ts` does — only
  possible with `SESSION_SECRET`, which is the point — and opens a browser
  context with the cookies, the fake Discogs, the YouTube stub and the welcome
  tour dismissed. `rig.ok(name, condition)` is the whole assertion library.
- `lib/fake-discogs.mjs` answers the app's own `/api/discogs/*`, `/api/dig`,
  `/api/wantlist`, `/api/collection` and `/api/scan` routes from a small
  invented crate: a VA compilation with a different artist on every track, a
  track whose length only its clip knows, a record with no clips, an album
  filed under a "Listening" folder, a double with a copy in two folders, a
  want, and a few strangers for search and Dig. The routes' own code — session, CSRF, validation, limits — is covered
  by `scripts/test-api.mjs`, not here.
- `lib/yt-stub.js` stands in for `https://www.youtube.com/iframe_api` so the
  player reaches "playing" and reports a current time; `window.__ytStub.vid`
  is the clip it has loaded. It is not a well-behaved player: it does what
  YouTube's real one was seen to do when driven by hand (the numbered list at
  the top of `src/client/playerQueue.ts`) — drops the clips "YouTube has no
  upload for" from a list and counts in what is left, plays the first clip
  when asked for a place past the end, lets its place lag behind a jump,
  stops dead on a clip it "will not play", and does nothing at all with a
  list it cannot start. `scripts/test-player-queue.mjs` fails if it stops.

The flows: `crate` (the rig itself: sync, play, search, and Discogs credited
beside each), `usability` (search by artist, the wantlist heart, a
compilation's rows, picking up where you left off after a reload), `folders`
(the Folder filter: only / hide, doubles, the standing choice), `scan` (photos
to cards, playing a track before adding it, ticks and titles as separate
targets, adds in photo order), `sets` (a set you just named is the current
one; a removed track comes back from the message or from the set's bar),
`share` (a share link as a visitor with no cookies: its card, its player, its
notices, no request to the API, and revocation), `storage` (asking the
browser to keep the crate, with `navigator.storage` replaced by one that
counts what it is asked), `phone` (where the player sits on a phone: on
screen in the collection, behind the list in a set, forward again on **Video**
or when the stub refuses a start; what the bar says when a clip is removed;
the Whole list's bin and its Undo) and `car` (the buttons outside the page:
the player handed a set from the wanted track on, next and previous and a
clip running out followed without a new load, a clip YouTube has dropped and
one it will not play, a track picked by hand starting alone, the list in
place after a reload, and **continue in YouTube** — with the page's named
track compared to the stub's clip after every step).

The stub can be made to misbehave from a flow, which is how `phone` gets a
browser that will not start the player and a clip YouTube has removed:
replace `window.__ytStub.playVideo` with a function that does nothing, or call
`window.__ytStub.opts.events.onError({ data: 100 })`. Which clips YouTube
"has no upload for" and which it "will not play here" are two sets, read
before the player exists: `window.__ytDead` and `window.__ytBlocked`
(`ctx.addInitScript` sets them in `car`). The outside world is two more
methods: `window.__ytStub.mediaKey("nexttrack")` is a press on a car's screen
— it returns `false` when the player has nothing registered for it, which is
what a single clip gives — and `window.__ytStub.finish()` is a clip running
out. `window.__ytStub.calls` and `.loads` are what the page asked it for.

Two things `rig.context` can do beyond a signed-in desktop: pass `null` for
the person and the context is a visitor with no cookies at all, and pass
`userAgent` to give the browser another name, for rules that go by it.

A flow is a file in `flows/` exporting one `async function` that returns
`true` when every check passed. Keep flows independent of each other: each
opens its own contexts and uses its own usernames.
