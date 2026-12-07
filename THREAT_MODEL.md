# Threat Model

Gemtopia holds a third-party OAuth credential that — because Discogs' OAuth
1.0a has no scope mechanism — grants **full read and write** access to a user's
Discogs account, stores user data in a shared database, renders text
written by strangers, captures audio from the user's machine, and optionally
forwards content to an LLM. Each of those is a distinct piece of attack
surface, and each is addressed below.

This document states what is defended, how, and — just as importantly — what is
**not** defended and why.

---

## 1. Trust boundaries

```
┌─ Untrusted ─────────────────────────────────────────────────────────────┐
│  The browser and everything in it. Every byte of every request.         │
│  Discogs API responses (user-generated titles, notes, arbitrary URLs).  │
│  Imported playlist JSON. LLM responses.                                 │
└─────────────────────────────────────────────────────────────────────────┘
                              │
                    ══════════╪══════════  ← boundary A: HTTP request
                              │
┌─ Trusted ───────────────────────────────────────────────────────────────┐
│  Vercel serverless functions.                                           │
│  Environment variables (consumer secret, session key, Anthropic key).   │
│  Neon Postgres.                                                         │
└─────────────────────────────────────────────────────────────────────────┘
                              │
                    ══════════╪══════════  ← boundary B: signed/keyed egress
                              │
┌─ Third party ───────────────────────────────────────────────────────────┐
│  api.discogs.com     (OAuth 1.0a, HMAC-SHA1; reads + two add calls)    │
│  api.anthropic.com   (optional, API key, server-side only)              │
│  youtube-nocookie.com (sandboxed iframe, no data flows out)             │
└─────────────────────────────────────────────────────────────────────────┘
```

**Key property:** the browser never crosses boundary B. CSP `connect-src 'self'`
forbids it, so there is no code path in which an access token, the consumer
secret, or the Anthropic key exists in client JavaScript.

---

## 2. Assets

| Asset | Sensitivity | Where it lives |
|---|---|---|
| Discogs consumer secret | **Critical** — compromises every user | Vercel env var, server memory only |
| `SESSION_SECRET` (AES key) | **Critical** — forges arbitrary sessions | Vercel env var, server memory only |
| `CHAT_MASTER_KEY` (AES key) | **High** — with a copy of the database, reads every chat | Vercel env var, server memory only; never in Postgres or its backups |
| Chat messages and activity notes | Moderate — private conversation about a set | Postgres, **AES-256-GCM sealed** per playlist (§5) |
| `ANTHROPIC_API_KEY` | **High** — billable | Vercel env var, server memory only |
| `DATABASE_URL` | **High** — all stored user data | Vercel env var, server memory only |
| User's Discogs access token | **Critical** — unscoped read *and write* on their account (see §12.1) | AES-256-GCM sealed cookie, browser only |
| Playlists, BPM catalogue, analyses | Moderate — reveals taste and listening | Postgres, scoped by `user_id` |
| Your tags (your own words on tracks) | Moderate — personal notes, can say what a set is for | Postgres `track_tags`, scoped by `user_id`; never in a playlist, share link, chat or export (§5) |
| A photo of a record you scanned | Low–moderate — a sleeve, but a phone photo carries location and device metadata | **Transient.** Re-encoded in the browser (metadata gone), sent once to the model, kept nowhere: not on disk, in the database, or in logs (§7) |
| Collection index (1,500 releases) | Low | The user's own IndexedDB, never uploaded |
| Your Discogs folder names, and which you hide | Low–moderate — your own words for your shelf ("Sell", "Mum's") | The user's own IndexedDB (the names) and `localStorage` (the choice, tied to the account); read from Discogs for the session's account only; never in Postgres, a playlist, a share link, chat or an export (§5) |
| Where you left off; your last search | Low — a playlist id, a clip key, a position, a query and public search rows | The user's own `localStorage`, parsed as untrusted on the way back in, expires in 12 h, wiped on sign-out (§5) |
| Captured tab audio | **High** while in memory | Never leaves the browser; see §6 |

The collection index deliberately stays client-side. Only the small,
cross-device-useful data went to Postgres in v2 — a conscious narrowing of what
a database breach would yield.

---

## 3. STRIDE

### Spoofing

| Threat | Control |
|---|---|
| Forged session cookie | AES-256-GCM sealed. GCM's auth tag means a tampered or fabricated cookie fails to decrypt; `unseal()` returns `null`. Forgery requires the 32-byte key. Covered by `test-api.mjs` → "a tampered session cookie is rejected". |
| Session fixation via the OAuth callback | The request token is sealed into a single-use, HttpOnly, 10-minute cookie. The callback refuses unless the `oauth_token` Discogs returns matches it (`safeEqual`, constant time). RFC 5849 §11.7. |
| Impersonating Discogs at the callback | The `oauth_verifier` is spent against Discogs over TLS with a signed request. |
| Stolen cookie replayed elsewhere | `__Host-` prefix + `Secure` + `SameSite=Lax` + `Path=/`, no `Domain`. |
| **A stolen cookie used before it expires** | `users.session_version` is sealed into the cookie and checked on every authenticated request. "Sign out everywhere" bumps it, killing every cookie that account holds on their next request. See §6. |
| Claiming another user's data | The internal `user_id` is resolved from the *session's* Discogs username via `ensureUser()`. No route accepts a username or user id as input. |

### Tampering

| Threat | Control |
|---|---|
| A sleeve photo (or a model answer) steering what goes in a set | The model transcribes; it never names a release. Its answer is parsed strictly, cleaned and bounded, then becomes an ordinary Discogs search; the user confirms the card. A file that isn't an image by its own bytes is a 400 before anything is forwarded. §7. |
| Modifying session contents | AEAD. Any bit flip invalidates the tag. |
| **SQL injection** | Every statement uses `$1` placeholders. There is no string concatenation of SQL anywhere in the codebase, and bulk inserts use `unnest($2::text[], …)` rather than building VALUES lists. `lib/db.ts` is the only module that talks to `pg`. |
| Parameter tampering | Every route parses input with a `.strict()` Zod schema — an unexpected property is a **rejected request**, not a silently ignored one. Covered by "rejects an unknown property". |
| **Server-side request forgery** (steering where the server's signed requests go) | The server makes HTTP requests to two hosts and a request chooses neither: `api.discogs.com`, written once in code, and the Anthropic endpoint when AI is on, which is deployment configuration (an https origin, checked at boot). No route takes a URL. The Discogs client does not rely on its callers for the rest: it builds every address from checked parts (`lib/discogsPath.ts`). An id is a positive whole number or there is no request; anything that varies is one encoded path segment, never `.` or `..`; and the finished address is parsed back and must be that origin and that exact path, with no credentials and no fragment, before it is signed and fetched. `test-discogs-path.mjs` pins the rules, throws four thousand hostile names at them, and reads the client's source for a path built any other way. §11 has how this came up. |
| Malicious playlist import | Size-capped at 5 MB, then validated field by field by the same server-side schema as any other write. |
| Malicious YouTube URI from Discogs | `youtubeId()` parses with `URL`, checks the host against an allow-list, and requires `^[A-Za-z0-9_-]{11}$`. |
| Bad data reaching the database | Constraints are duplicated in SQL: `clip_key ~ '^[0-9]+:([A-Za-z0-9_-]{11}\|t\.[A-Za-z0-9-]{1,16})$'` (a clip, or a record-only track — `lib/clipKey.ts`), a playlist row has a video exactly when its key is a clip's (`playlist_items_video_matches_key`), `bpm BETWEEN 40 AND 260`, length checks on every text column. Zod is the first line — and also checks a clip's key ends in its own video id — the database is the last. |
| **A hallucinated record reaching the UI** | The LLM may only reorder candidates the graph found. Every `releaseId` in its response is looked up in the request set; anything else is discarded. See §5. |

### Repudiation

Out of scope for a single-user read-only tool. `llm_usage` records token spend
per user, which doubles as an abuse trail for the only billable operation.
Server logs record error context only, never tokens.

### Information disclosure

| Threat | Control |
|---|---|
| Token exfiltration via XSS | The token is `HttpOnly` and never in `localStorage`. |
| XSS in the first place | CSP `script-src 'self' 'nonce-…' 'strict-dynamic'`, fresh nonce per request, `default-src 'none'`, `object-src 'none'`, `base-uri 'none'`. React escapes all interpolated text; the codebase contains **zero** uses of `dangerouslySetInnerHTML`. |
| Error messages leaking internals | `lib/api.ts` is the only place errors become HTTP. Everything maps to a stable code plus a sentence safe to render; the real error goes to `console.error` server-side. Upstream Discogs and Anthropic bodies are never echoed back. |
| Referrer leakage | `Referrer-Policy: strict-origin-when-cross-origin`: another site is told the origin and never a path or query, and a share token lives in the path (§9). Every link out to Discogs or YouTube is `rel="noreferrer"` and artwork `<img>` sets `referrerpolicy="no-referrer"`, so those send nothing at all. |
| Cross-origin reads of API responses | `Cross-Origin-Resource-Policy: same-origin`, `Cache-Control: no-store` on every `/api/*` response. |
| Secrets in the client bundle | No variable is prefixed `NEXT_PUBLIC_`. CI greps `.next/static` for the build-time secret and fails if it appears. |
| A scanned photo leaking location or device data | The browser draws the photo onto a canvas and sends the new JPEG, which carries none of the camera's metadata. The server keeps nothing and logs nothing about the image. §7, "Reading a sleeve". |
| One account reading another's Discogs folders | `/api/discogs/folders` takes no parameters: the username in the upstream URL is the session's, as on the collection listing. `test-folders.mjs` reads the route's source and fails if it ever reads a query string, a body, a header or a cookie itself; `test-api.mjs` covers signed-out, a revoked session, and a `?username=` that is not an input. §5, "Your Discogs folders". |
| Listening habits leaking between users | The BPM catalogue is keyed `(user_id, clip_key)`. Covered by "another user's catalogue is separate". The one deliberate exception: a reading for a record on a playlist you share is copied to that set, for its members only (§5). |

### Denial of service

| Threat | Control |
|---|---|
| A flood of photos spending the model budget | One image per request, ≤ 900 KB decoded, type checked by signature; 20 a minute per user, bad requests included; the same per-user daily output-token budget as the ranking pass; a 30 s timeout on the model call. A refused request never reaches the model. |
| One user burning the shared 60 req/min Discogs budget | Sliding-window limits per authenticated user: 12 batch fetches/min, 40 listings/min, 10 folder-list reads/min (the app makes one a visit), 6 analyses/min. The client sync engine self-paces below that and backs off on `429`. |
| Unauthenticated sign-in flood | 10 `/api/auth/login` and 20 `/api/auth/callback` per minute per IP. |
| Hung upstream pinning invocations | `AbortSignal.timeout(15_000)` on Discogs, `45_000` on Anthropic. |
| Connection exhaustion | Pool capped at 3 per isolate, against Neon's pooled endpoint. |
| Unbounded writes | Playlists ≤ 1000 entries, imports ≤ 200 playlists, BPM batches ≤ 200, seeds ≤ 500. |
| **Runaway LLM spend** | Hard per-user ceiling on output tokens per rolling 24h (`LLM_DAILY_OUTPUT_TOKEN_BUDGET`), checked before each call and recorded after. Analyses are cached by content hash, so re-analysing an unchanged playlist costs nothing. |

### Elevation of privilege

| Threat | Control |
|---|---|
| **IDOR** — reading or modifying another user's playlist | Every function in `lib/repo.ts` takes `userId` as its first argument and puts it in the `WHERE` clause. There is no function that accepts a playlist id without also accepting the owner. A foreign playlist **404s rather than 403s**, so the response does not confirm the id exists. Five separate cases in `test-api.mjs` cover this. |
| CSRF | Mutating routes are POST/PATCH/PUT/DELETE only, require `SameSite=Lax` cookies to have been sent, check `Origin` against `APP_ORIGIN`, and require a double-submit token compared in constant time. Enforced centrally by `requireUser(request, { mutating: true })` so a route cannot be written without it. Three cases in `test-api.mjs`. |
| Clickjacking | `frame-ancestors 'none'` + `X-Frame-Options: DENY`. |
| Skewing another user's recommendations | Seed metadata is client-supplied, but is intersected against the playlist's actual contents read from the database. Seeds for releases not in the playlist are discarded — covered by "seeds for releases outside the playlist are ignored". A user can only influence their own analysis. |
| **A collaborator raising their own level** | Only a statement keyed on the owner (`p.user_id = $owner`) can change a level; a member's request is the same 404 as a stranger's. Every level is checked in SQL under the playlist's row lock, an unknown level can do nothing, and leaving and rejoining keeps a lower level but never restores full control. See §5, *Collaborator levels*; nine cases in `test-api.mjs`. |
| **Writing to another user's Discogs account** | `/api/wantlist` is the only route that changes data on a third-party service. The username used to build the upstream URL comes from the session; the request body accepts nothing but a release id, and `.strict()` rejects an attempt to send a `username` field. Four cases in `test-api.mjs`. |
| Reading or setting another user's deck preference | `/api/prefs` resolves the row from the session's user id; the request body carries nothing but a number. Five cases, including one asserting a second user does not inherit the first's setting. |
| **Overwriting a human's tapped BPM** | Not a classic security issue but the same shape of bug: precedence is enforced in the SQL `ON CONFLICT` clause, not in the client. `tap`/`manual` always beat `auto`. Six cases in `test-api.mjs`. |
| Supply-chain compromise | OAuth 1.0a signing is implemented in-repo (~80 lines) rather than pulled from npm, so no third-party package ever holds the consumer secret. Runtime dependencies total **five**: `next`, `react`, `react-dom`, `zod`, `pg`. The Anthropic call is a plain `fetch`, not an SDK. |

---

## 4. Cryptographic choices

| Decision | Reasoning |
|---|---|
| AES-256-GCM for sessions | Authenticated encryption — a tampered cookie fails closed rather than deserialising attacker-chosen state. |
| 96-bit random IV per seal | GCM's standard nonce size. Random rather than counter-based because serverless isolates share no state. |
| Version prefix `v1.` | Lets the sealing scheme rotate unambiguously; unknown versions are rejected, not guessed. |
| HMAC-SHA1 rather than PLAINTEXT for OAuth | Discogs accepts `PLAINTEXT`, which puts the consumer secret literally in every header. SHA-1 is broken for collision resistance, which HMAC does not depend on. |
| `crypto.getRandomValues` for shuffling | Adequate either way; using the CSPRNG leaves exactly one source of randomness to reason about. |
| `timingSafeEqual` for tokens | CSRF and OAuth tokens compared in constant time. |
| SHA-256 content hash for the analysis cache | Not a security control — a cache key. Stated here so it is not mistaken for one. |
| Rotating `SESSION_SECRET` | Invalidates every session immediately. The intended emergency "log everyone out" lever. |
| Envelope encryption for chat | A random 256-bit key per shared playlist, stored only wrapped (AES-256-GCM) by `CHAT_MASTER_KEY`. Rotating the master key re-wraps one 61-byte row per playlist; no message is rewritten. See §5. |
| AAD on every sealed blob | Binds a ciphertext to its playlist, its row id and its kind (and a wrapped key to its playlist and master-key id), so a blob moved, copied or relabelled in the database fails authentication instead of being shown somewhere else. |
| Per-playlist keys rather than one key | Random-nonce GCM is safe to about 2^32 encryptions per key; a playlist keeps at most 1,000 messages, so every key stays orders of magnitude inside that bound regardless of how big the app gets. |
| HMAC fingerprint as a key id | `HMAC-SHA256(key, "gemtopia/key-id/v1")`, truncated to 96 bits, names which master key wrapped a row. A PRF output: identifies the key, reveals nothing usable about it. |
| A different key for each job | `CHAT_MASTER_KEY` must differ from `SESSION_SECRET` — the app refuses to boot otherwise — so logging everyone out never locks the chats, and a leak of one is not a leak of the other. |
| TLS policy for Postgres in code | Verified certificate, TLS 1.2+, SCRAM channel binding, for anything not on loopback — and the connection string can no longer override it (§9). |

---

## 5. Playlist privacy

Playlists are private, and the design makes that structural rather than
conventional:

1. **Two openings, both deliberate, both narrow.** A read-only share link
   (one function reads by token, and it returns the tracks and nothing else),
   and collaboration (below). There is no `/public/*` namespace, and
   `test-api.mjs` probes the obvious shapes and asserts they 404.
2. **Every read filters by access.** `listPlaylists`, `getPlaylist` and
   `replaceItems` take the caller's `userId` from the session and put "owns it
   or is a member of it" in the `WHERE` clause, written once as `CAN_EDIT` in
   `repo.ts`. `renamePlaylist`, `deletePlaylist`, the share link and the join
   link keep the stricter `user_id = $n`: owner only. There is no overload
   that omits the user.
3. **A foreign playlist 404s rather than 403s**, so the response does not
   confirm the id exists.
4. **`visibility` is `NOT NULL DEFAULT 'private'`** with a CHECK constraint, and
   the API schemas reject the field outright — a client cannot set or patch it.
   Three cases cover this.

The column exists so that a future opt-in share feature has to be written as a
new repository function that *deliberately* drops the `user_id` predicate. That
is a change that stands out in review, which is the entire point of putting the
flag there before the feature.

### What a share link shows a chat

A link pasted into Messages, WhatsApp or Slack is fetched by that service and
turned into a card from the page's Open Graph tags. The card is a copy nobody
can take back: it is made once, by the chat, and stays in that conversation
after the owner revokes the link. So what goes on it is a disclosure decided
in advance, in one pure module (`lib/shareCard.ts`):

- **On the card:** the set's name and how many tracks it has. The name is what
  the person sharing typed and chose to send; the count says what kind of
  thing it is.
- **Never on the card:** a track, an artist, a record, the owner, or the
  playlist's id. The running order is what the link protects, and it dies
  with the link. `test-api.mjs` reads the tags of a live shared page and
  fails if the owner's name, the playlist id or any track is among them.
- **The address is configuration, not the request.** `og:url` and `og:image`
  are built from `APP_ORIGIN`, the value the OAuth callback is built from.
  The `Host` header is whatever the caller says it is; a card that echoed it
  would let anyone mint a Gemtopia card that points at their own site. The
  API suite sends a forged `Host` and `X-Forwarded-Host` and checks neither
  reaches the page.
- **A token that is not token-shaped gets no address**, and the generic card.
  So does an unknown or revoked one: a dead link's page names nothing.
- **The name is cleaned for where it is going.** On the page it is a heading
  React escapes. In somebody else's chat it sits beside their own words, so
  direction overrides, zero-width and control characters and lone surrogates
  are removed and it is cut at 80 characters. Markup in a name stays text;
  escaping it is the renderer's job, and the API suite checks a `<script>`
  name arrives as text.
- **One static picture** (`public/og-set.png`), the same for every set. No
  per-request image, so no image endpoint to feed, and no sleeve artwork,
  which is Discogs' and not ours to put on a card.

The page is still `noindex` and still asks not to be cached. It is no longer
`nofollow`: Discogs' API terms ask that the link back to the page the data
came from pass search-engine credit (README, "Credit where Discogs asks for
it"). That costs nothing here. A crawler that never indexes the page has
nothing to follow, and every link on it goes to a record's public Discogs
page or to this app's front door.

Chat services fetch the page and the picture from their own servers, so
`Cross-Origin-Resource-Policy: same-origin` does not stand in their way and
no exemption was made for the picture.

The page and its card share one read of the set per request (React `cache`),
so the card costs no second query and the two cannot disagree.

### Collaborative playlists

Collaboration is the second deliberate widening, and it widens *who can edit
one playlist*, never what anyone can read about anyone else.

- **Membership, not tokens, grants access.** The join link only gets you to a
  page with a Join button. Pressing it (a POST, with Origin and CSRF checks)
  inserts a `playlist_members` row; from then on access is that row, checked
  in SQL on every request. Previewing a link adds nobody, and shows the name,
  owner and size — not the records.
- **The link.** 32 bytes of CSPRNG output. Stored as its SHA-256 for lookup (a
  256-bit random value has nothing to brute-force from its hash) and, so the
  owner can copy it again without minting a new one, sealed with AES-256-GCM
  under the server key — the same protection as a session cookie. A database
  dump yields no working link. Wrong, malformed and turned-off links are one
  indistinguishable 404. Turning the link off is permanent for that link;
  members already in stay until removed.
- **Levels are few, and set by the owner.** Owner: everything. A member is
  at one of three levels the owner chooses per person — Listen, Add (what
  joining gives) or Full control — and what each may do is one pure table
  (`roles.can`), tested per action; the SQL enforces the same split, and
  owner-only statements never use the membership check. See *Collaborator
  levels* below.
- **Nobody can remove the owner**, because the owner is not a member row; a
  collaborator can remove only themselves; everyone else asking gets a 404.
- **Concurrent edits cannot silently clobber.** `playlists.version` is checked
  under the row lock in `replaceItems`; an edit made against an older version
  is a 409 and changes nothing.
- **Sign-in round trip.** A join link survives signing in via `?next=`, which
  accepts exactly one shape (`/join/<43-char token>`, `collab.safeNextPath`),
  travels sealed in the OAuth handshake cookie, and is re-validated before the
  redirect. It cannot be turned into an open redirect.
- **Invite-only still decides who has an account.** A join link is not an
  invite code; someone without an account signs in and meets the same door as
  anyone else.
- **Abuse limits.** 50 collaborators per playlist (checked under the same lock
  as the insert); join attempts, link changes and member changes are rate
  limited per user.
- **What it does not do.** Anyone holding a live link who has an account can
  join — that is what a link is. The owner sees who joined, can remove them,
  and can kill the link.
- **Duplicating copies only what you can already read.** `POST
  /api/playlists/:id/duplicate` takes the id and nothing else; there is no
  client-supplied content. `repo.duplicatePlaylist` checks `CAN_SEE` (any
  member, a listener included) in the same transaction that copies, under a share lock on the source row (so the
  copy is one version of the list), and a playlist you have no part in is the
  same 404 as reading it. The copy is owned by the caller and carries no
  members, join link, share link or chat — a collaborator can't use it to
  widen anything, only to take the records and order they could already see.
  The set's BPMs come with it, attributed to whoever measured them. Same CSRF,
  Origin and rate limit as creating a playlist; eight API cases cover it.
- **Export files carry no people.** A playlist file holds names, records and
  order — not who added a record or whose BPM a set holds — so a file passed
  on doesn't pass on your collaborators. Import treats any file as hostile: a
  size cap in the browser, then the server's strict Zod schema decides, and
  one bad entry refuses the whole file rather than importing half of it.
- **The set's BPM is shared; the catalogue isn't.** Each person's BPM
  catalogue stays theirs. What is shared is one reading per record *on a
  playlist you are on*: when you log a BPM, it is copied onto the matching
  rows of the playlists you can change (`repo.shareBpmWithSets`, `CAN_EDIT`
  in the statement — so not a listener's), and everyone on that set sees the
  same number whether or not they own the record. Nothing about records outside the set, and nothing to
  anyone outside it. Between people the latest reading wins, except an
  auto-detect never replaces someone's tap or typed value; taking your reading
  back takes it off the sets, not anyone else's. It stays with the playlist if
  you leave — it's part of the set you built together.

### Chat on collaborative playlists

A message board for the people on one set. It is user-generated content shown
to other users, so it is treated as the most hostile input in the app.

- **Same wall as the records.** Reading, posting and deleting all carry the
  playlist access condition (`CAN_EDIT`) in the SQL statement itself — for a
  post, inside the `INSERT … SELECT`, so there is no gap between "may they?"
  and "they did". A stranger, a malformed id and someone removed a second ago
  all get one indistinguishable 404. A read-only share link never exposes the
  chat.
- **Injection.** Every statement is parameterised; a message is data to
  Postgres whatever it contains. There is no hand-escaping, which would add
  nothing and corrupt what people typed. The message id travels as a decimal
  string, is shape-checked (`chat.isMessageId`) before any query, and is cast
  to BIGINT inside SQL.
- **XSS.** Messages are rendered as React text children — escaped on output.
  No `dangerouslySetInnerHTML`, no Markdown, no auto-linked URLs (so no
  `javascript:` links and no phishing links dressed as buttons). The CSP
  (per-request nonce, no `unsafe-inline` scripts) is the second wall. The API
  tests post `<img src=x onerror=…>` and a `DROP TABLE` and check both come
  back verbatim, as text, with the table still there.
- **Text normalisation, not "sanitising".** `chat.normaliseMessage` stores one
  canonical form: NFC; control characters removed; bidi overrides and
  isolates, zero-width spaces, BOMs and soft hyphens removed (the "Trojan
  Source" trick of text that reads differently from what it is); lone UTF-16
  surrogates replaced; stacks of combining marks capped (no "Zalgo" text drawn
  over the rest of the chat); blank-line runs and line count capped.
- **Length.** 500 characters, counted as code points so the client counter,
  the server check and the database `CHECK (char_length(body) BETWEEN 1 AND
  500)` agree. Over-long messages are refused, never silently cut. The request
  body is capped at 16 KB before parsing, and the schema is strict: a
  client-supplied `author` or anything else extra is a 400. The author always
  comes from the session.
- **Deleting.** The author, or the playlist's owner — one `DELETE … USING
  playlists` whose WHERE clause holds the message, its playlist, the caller's
  access and their right to that message. Any other combination deletes
  nothing and is a 404, so ids cannot be probed.
- **Flooding.** In-memory limits per user (10 posts / 30 s, 90 reads / min)
  as the fast first line, and a count in the database (20 posts per person per
  minute) that holds across every serverless instance. Each playlist keeps
  only its newest 1,000 messages, so no one can make the database hold an
  unbounded amount.
- **Polling, not a realtime service.** An open chat re-reads its latest page
  every 4 s while the tab is visible. No websocket server, third-party pub/sub
  or extra keys — every read goes through the same session, CSRF, rate-limit
  and access checks as the rest of the API. Re-reading the page, rather than
  asking for "everything after id N", also picks up deletions and cannot miss
  a message that committed out of order.
- **Activity notes cannot be forged.** "komron added Shiva — Kerri Chandler"
  lines are rows with `kind` ≠ `text` and a small `meta` object, written only
  by the server inside the same transaction as the edit, join or leave they
  describe. The POST schema accepts `{ body }` and nothing else, so no request
  can set `kind` or `meta`, and the database requires `meta` to be absent on a
  text message and a bounded object (≤ 2 KB) on a note. Titles and artists in
  notes come from people's earlier edits, so they go through the same
  normalisation as messages (`chat.cleanLabel`) and are drawn as text. A note
  carries the BPM the person adding the record had measured — the same
  reading the set itself now shares (above). Notes do not count towards the
  posting limit.
- **Unread counts come from the server, and only count up to now.** How far
  you've read each shared playlist's chat is one row per person per playlist
  (`playlist_reads`), written through the same access condition as the chat,
  moved forward only, and clamped to the newest message that exists — so a
  client can't mark the future read and swallow messages yet to come. The
  count is capped at 99 and covers other people's messages and notes only.
  It goes when the playlist goes, or when you leave or are removed.

### Chat encryption at rest

Messages and activity notes are encrypted before they reach Postgres, with
keys the database never sees. The code is `lib/envelope.ts` (pure functions,
unit-tested directly) and its callers in `lib/repo.ts`.

**The key hierarchy.**

```
CHAT_MASTER_KEY (KEK)    32 bytes, in Vercel's secret store — not in Postgres,
   │                     not in any backup of it, not in the client bundle
   │ wraps (AES-256-GCM, AAD = playlist id + master-key id)
   ▼
playlist key (DEK)       32 random bytes per shared playlist, stored only
   │                     wrapped: playlist_chat_keys.wrapped_key (61 bytes)
   │ seals (AES-256-GCM, AAD = playlist id + message id + kind)
   ▼
message / note           version ‖ 96-bit nonce ‖ ciphertext ‖ tag
                         in playlist_messages.sealed
```

What is sealed is the whole payload — the text, a note's metadata (record
title, artist, BPM), and the author id. What stays in the clear is only what
the database needs to do its job: ids, playlist, author (for the "who" and
the posting limit), kind and timestamp.

**What it protects against.**

| Threat | Outcome |
|---|---|
| A database dump, a leaked backup, a Neon point-in-time copy | Wrapped keys and ciphertext only. Nothing decrypts without the master key, which isn't there. |
| SQL injection that can read tables (none is known; every query is parameterised) | Same: ciphertext. |
| Someone with database access, or logs of it (provider support, a misconfigured log drain, a query-history pane) | Same. Query logs carry ciphertext, never message text. |
| Tampering in the database — edit bytes, copy a message into another row or playlist, relabel a message as a note | GCM authentication fails, and the reader sees one fixed "couldn't be verified" line in its place — never the altered text. The page still loads. |
| Re-attributing a message to someone else (`UPDATE … SET author_id`) | Detected: the sealed payload carries the author, and a row that names a different one is refused. (Not in the AAD, because deleting an account sets `author_id` to NULL; those messages still read, as from a former member.) |
| A deployment without the key | Chat refuses to post (503). It never falls back to storing plaintext, and notes are skipped rather than written in the clear. |

**What it doesn't protect against — said plainly.** This is encryption at
rest, not end-to-end encryption. The server decrypts messages to show them to
the people on the playlist, so anyone who controls the running server (or the
Vercel account holding `CHAT_MASTER_KEY`) can read them. Transport is HTTPS
(§9), so nobody in between can. The next step is written up in
[docs/E2EE-DESIGN.md](./docs/E2EE-DESIGN.md): what end-to-end would take in a
browser app, what it would cost, and why it isn't the first thing built.

**The rules the database enforces itself.** `playlist_messages_shape_check`:
a row is either sealed with no plaintext at all, or one of the two plaintext
shapes from before encryption. After the older rows are sealed,
`playlist_messages_sealed_required` makes the database refuse any row without
ciphertext — so a future bug in the app can't quietly start storing plaintext
again. The migration is expand → deploy → seal the older rows (admin panel)
→ lock, and each step is safe with the previous code still running. The lock
only takes once nothing is plaintext *and* at least one sealed row exists —
proof that the encrypting code is live. Without the second condition, running
the block ahead of the deploy on a database with no chat yet would have locked
out the running code, whose track saves, joins and leaves write plaintext
notes in the same transaction. Once locked, rolling back to a pre-encryption
build needs the lock dropped first (DEPLOYING.md says how).

**Rotating the master key.** Put the new key in `CHAT_MASTER_KEY` and the old
one in `CHAT_MASTER_KEY_PREVIOUS`, redeploy, press **Re-wrap keys** in the
admin panel until it reports none left, then delete the old key. Nothing but
61-byte key rows is rewritten. Once the old key is deleted, old backups are
unreadable too — that is the point at which a leaked historical backup stops
mattering.

**Proved, not asserted.** `test-envelope` (21 checks): tampering anywhere in
the blob, the wrong key, a blob moved to another playlist or row or relabelled
as another kind, re-attribution, rotation and re-wrapping, malformed keys.
`test-api` against a real Postgres: every row of a chat is ciphertext with no
plaintext column filled; flipping one byte in a stored message, copying one
into another row, or changing its author all show the "couldn't be verified"
line; older plaintext rows read as before and are then sealed in place with
the same text; once locked, a plaintext `INSERT` is rejected by the database
itself; a key wrapped by an unknown master key is reported, never replaced;
and deleting a playlist deletes its key.

### Removing records from a shared playlist

Collaborators at the default level can add and reorder anything, but can
take out only records they added; the owner, and anyone the owner has given
full control, can take out any. Edits arrive as the whole list, so the
server works out what was removed itself — per clip key, copies before minus
copies after, compared with who added each copy, under the playlist row lock
(`collab.removalsNotAllowed`). It never trusts the client's idea of what it
removed. Swapping someone's record for another counts as a removal. A refused
edit is a 403 (`not_your_record`) and writes nothing; the UI only offers the
remove button where it would be allowed.

**Undo is an ordinary edit.** Taking a track out offers to put it back, and
that is built in the browser from the list as it stands now plus the rows that
were taken (`client/selection.planPutBack`), then saved through the same route
under the same rules. It never restores a snapshot, so it cannot roll back
what someone else added in the meantime, and it has no route of its own to
authorise. Two consequences on a shared set, both deliberate: a record put
back counts as added by whoever pressed Undo, because that is who added it;
and a tempo somebody else had set on that row is not brought back. An edit
carries no tempos, so the row returns with the reading of the person who
pressed Undo if they have logged one, exactly as a record they add would.

### Collaborator levels

The owner sets, per person, how much of a shared set they may change. One
table says it (`lib/roles.ts`, `can()`), read by the server and the browser
alike and pinned per action in `test-collab.mjs`:

| | Listen | Add (joining) | Full control | Owner |
|---|:-:|:-:|:-:|:-:|
| Read it, play it, copy it, chat | ✓ | ✓ | ✓ | ✓ |
| Add and reorder records, take out their own | | ✓ | ✓ | ✓ |
| Take out anyone's records | | | ✓ | ✓ |
| Rename it | | | ✓ | ✓ |
| Delete it · share link · join link · who's on it and at what level · delete anyone's chat message | | | | ✓ |

Full control is control of what's *in* the set, not of the set: it can't
delete it, publish it, open it to more people, change anyone's level, or take
down what someone said in the chat.

- **Enforced in the SQL, not the browser.** Three membership predicates in
  `repo.ts`, each a condition in the statement's `WHERE`: `CAN_SEE` (any
  member) for reads, chat and copies; `CAN_EDIT` (`role IN ('editor',
  'full')`) for writing the set's BPM; `CAN_RENAME` (`role = 'full'`) for
  renaming. Saving the records reads the caller's level under the playlist's
  row lock (`replaceItems`, `FOR UPDATE OF p`), refuses a listener before
  anything else (403 `view_only`, nothing written), and only the owner or
  full control skips "only what you added". The browser hides what a level
  can't do so it never offers a button the server would refuse.
- **Only the owner sets a level, by construction.** `repo.setMemberRole`
  finds the member row through `p.user_id = $owner`, so a member or a
  stranger asking matches nothing and gets the same 404 as for a playlist
  they can't see. The owner has no member row, so no level of their own to
  change. `PATCH /api/playlists/[id]/members` takes `{ username, role }` and
  nothing else (`.strict()`), the role from a closed list (`owner`, `admin`
  or anything else is a 400), behind the session, Origin and CSRF checks and
  the member-change rate limit.
- **Fail closed.** A level the code doesn't know can do nothing: `can()`
  returns false, the SQL names the levels it allows rather than the ones it
  refuses, a `CHECK` constraint keeps anything else out of the column, and a
  row that somehow held one would be shown as Listen.
- **A change counts from the next edit.** The level is read under the same
  row lock as the edit it governs, so an edit already in flight finishes
  under the old level and the next meets the new one. There's no window in
  which a lowered level still writes.
- **Leaving keeps a restriction, never a grant.** Without this, a listener
  could leave and rejoin through a live link to get the default back. So
  when someone below the default leaves or is taken off, their level is kept
  in `playlist_member_levels` and restored if they rejoin
  (`roles.levelToRemember`). Full control is never kept: someone taken off —
  perhaps for misusing it — who opens a still-live link comes back at Add,
  and the owner can give it again. The table's `CHECK` holds the database to
  that: the only level it can store is a listener's. The rows go with the
  playlist or the user (`ON DELETE CASCADE`).
- **The people it affects are told.** A change of level writes a note in the
  set's chat, signed by the owner and sealed like every message, so who can
  take out what is never a secret on the set. Setting the level someone
  already has changes nothing and says nothing.

Nine cases in `test-api.mjs` cover it: the default, the 404 wall around
setting a level (for each member level and a stranger, plus 401/403 without
a session or CSRF token, and 400 for unknown levels or extra fields), a
listener refused on add and reorder with nothing written but still able to
chat and copy, full control removing anyone's records and renaming but
refused every owner-only route, a lowered level refused on the next edit,
a listener's tempo staying out of the set, and both directions of leaving
and rejoining.

### Picking several tracks

Ticking tracks and acting on them together adds no new route and no new
power. A bulk add or remove is one ordinary playlist save
(`PATCH /api/playlists/[id]` with the whole set and its `version`), so every
rule a single edit meets still applies on the server: a collaborator's
removals are worked out from the diff and refused unless they added those
records, a stale version is a 409, the 1,000-track limit holds, and a shared
set's chat gets one summary line rather than one per record. The browser
skips what it knows will be refused (a record that isn't yours to take out,
one already in the set) only so the toast can say so; it isn't the check.

"Add all" on a record and "Merge into…" on a playlist are the same shape:
one ordinary save to the target, built in the browser from records this
device already holds (the record's running order, or the source playlist as
the server returned it), with the target's `version`. The source playlist of
a merge is never written, and a listener on it can still merge it into their
own set — the same read a Duplicate makes. The target must be one the caller
may change; the browser greys out sets it can't add to, and the server's
level check (above) is what refuses.

Dragging a selection onto a playlist carries the clip keys under a type of
our own, `application/x-gemtopia-clips`, newline-separated beside the grabbed
row's single key. A drop accepts that type and nothing else, refuses the whole
list if any line isn't one of the two key shapes in `lib/clipKey.ts` or if
there are more than a playlist can hold, and only looks the keys up among
records this device already has — so text or a link dragged in from another
tab can't become playlist entries (`test-clip-drag.mjs`).

### Your tags

A tag is one person's note on one track — "deep", "opening", "for the
wedding" — and nobody else ever sees it, collaborators included. That's held
by structure, and pinned by tests, not by remembering:

- **One table, two functions, one route.** `track_tags` is read by
  `repo.listTrackTags` and written by `repo.setTrackTags`, both keyed on the
  session's user id, reached only from `/api/track-tags`. `test-tags.mjs`
  reads the source and fails if a third function — or any other file — ever
  mentions the table, or if anything but that route calls the two.
- **Nothing shared is built from a tag.** Playlist entries (`toEntry`) and
  export files (`fileEntry`) are built field by field, so a track's tags have
  no way in; and the playlist API's strict schema refuses an entry that brings
  any. The API suite tags a track, puts it in a set with a collaborator and a
  share link, and checks that the tag appears in none of those responses, nor
  in another account's tag list.
- **One stored form.** `lib/tags.ts` cleans every tag on both sides — NFC,
  lower case, one space, no control characters, none of the invisible
  characters that make text read as something else (bidi overrides, zero-width
  space: the same list as chat), Zalgo cut back — and refuses rather than cuts
  anything empty or over 32 characters. The database's own CHECKs refuse
  anything outside that form whatever the app sends; a fuzz test runs
  thousands of hostile strings through the cleaner and holds every result to a
  copy of those CHECKs, so a save can't fail on a tag the app produced.
- **Bounded.** 12 tags a track and 20,000 an account, checked before anything
  is written under a transaction-scoped advisory lock (not the users row, which
  every request updates), so two tabs can't race past the ceiling together;
  120 writes a minute; session, Origin and CSRF checks like every other write.
  Tagging a selection sends up to 200 tracks in one request
  (`{ entries: [...] }`, each track once, each its whole set): the same
  function writes it, under the same lock, counted whole against the ceiling,
  and one bad tag refuses the request and writes nothing.
- **Not encrypted at rest.** Like the BPM catalogue's cue notes, tags are
  access-controlled rows. The chat's envelope encryption (above) is the model
  if they ever need it: the client loads them all and filters locally, so
  nothing on the server needs to read one.

**Digging leaks nothing between users either.** `/api/dig` takes the seed's
metadata and the exclusion lists from the caller, and those only shape what that
caller sees. The `dig_log` table is keyed on `user_id`.

### Two notes on the device: where you were, and your last search

A phone reloads the page after a while in the background, so the app keeps
two small notes in the browser's `localStorage` to pick up where it left off
(`client/resume.ts`, `client/searchMemory.ts`). With the Folder choice
(below) they are the only state the app writes there beyond display
preferences, and `localStorage` is writable by anything running on this
origin, so they are treated as untrusted input on the way back in:

- **What they hold.** The resume note: the username it belongs to, the
  crate or wantlist, the open playlist's id, the current clip's key, the
  position in seconds, whether the search was open, and when it was written.
  No track names, no playlist names, no tokens. The search note: the words
  typed, the field, and the result rows Discogs returned — public catalogue
  data. Neither holds anything a share link or an export doesn't already.
- **Read back field by field.** Each note is parsed with the same posture as
  a request body: a wrong version, a malformed field, a playlist id that
  isn't a UUID, a clip key that isn't one (`lib/clipKey.ts`), a thumbnail
  that isn't an `https:` URL — each is dropped or the note is ignored, never
  thrown on during boot. `test-resume.mjs` feeds both parsers garbage, the
  wrong shape, stale and future timestamps, oversized text and lists.
- **What a forged note can do, at most.** Open a playlist that is already in
  the signed-in account's list (the plan is made against that list, and
  `/api/playlists/[id]` decides the rest), cue a clip the crate already
  holds, re-open the search panel with rows that render as text. It cannot
  start playback, reach a record the account doesn't have, or send a request
  that a tap couldn't.
- **Bounded in time and to a person.** Both expire after twelve hours; the
  resume note names the account it belongs to and is ignored by any other
  login on the same device; **Sign out & wipe local cache** removes both.

### Your Discogs folders

The Folder filter reads the folders a person made on Discogs — "DJ",
"Listening", "Sell", "Mum's". A folder name is the user's own words about
their shelf, so it is handled like the collection index: theirs, on their
device, and nowhere else.

- **Read for the session's account only.** `/api/discogs/folders` takes no
  parameters at all; the username in the upstream URL is the session's, the
  same rule as the collection listing. `test-folders.mjs` reads the route's
  source and fails if it reads anything from the request but the session, or
  grows a second method; `test-api.mjs` covers signed-out, a revoked session,
  and a `?username=` that is not an input. Ten reads a minute per user; the
  app makes one a visit.
- **Upstream data can cost a chip, never the sync.** The folder list is
  parsed with a schema and refused whole if it doesn't fit; names are
  trimmed, cut to 80 characters and rendered as text. The folder on each
  collection row is read loosely on purpose (`lib/folderId.ts`): the listing
  is the app's critical path, so anything that isn't a positive integer is
  "not known" rather than a failed listing — and the filter never hides a
  record whose folder isn't known. A missing or malformed field fails open
  to *showing your records*, not to an empty crate.
- **Never sent on.** Folder names live in the browser's IndexedDB beside
  the collection index, which is never uploaded. They ride on the crate's
  rows the way BPMs and tags do, and like tags they have no way out:
  playlist entries and export files are built field by field, and the
  playlist API's strict schema refuses an entry carrying `folders` or
  `folderIds` — pinned in `test-folders.mjs`. The AI analysis is built from
  release metadata and never sees them.
- **Read-only.** Gemtopia reads folders; nothing in it creates one or moves
  a record between them. The write surface is unchanged
  (`test-write-surface.mjs`): one more GET to Discogs, no new write.
- **The choice is a note on the device, tied to its account.**
  `client/folderPreference.ts` keeps which folders are ticked and whether
  they are shown or hidden, because "don't play my listening albums" is
  meant to outlast a visit — so, unlike the two notes above, it has no
  expiry. It is parsed with the same posture: a wrong version, shape or type
  is no choice at all, and names are de-duplicated and bounded (60 names of
  80 characters). It names its account, so another login on the same device
  starts with no choice, never sees these names in the panel, and replaces
  the note. Once the fresh folder list is in, names that no longer exist —
  a folder renamed or removed on Discogs — are dropped. The most a forged
  note can do is show or hide records in the signed-in account's own crate,
  with the chips lit and the filter count saying so. **Sign out & wipe
  local cache** removes it.

### Asking the browser to keep the crate

The crate is the one thing here that is slow to get back, and it lives in
storage a browser may clear by itself: when the device runs short of space,
and in Safari when a site has had no tap or click in seven days of browser
use. That is an availability matter, not a confidentiality one, and nothing
on the server is affected: playlists, tempos and tags are on the account.

`client/storagePersistence.ts` asks for better with
`navigator.storage.persist()`:

- **No new data and no new request.** The call changes how the browser
  treats storage this origin already has. Nothing is stored for it and
  nothing is sent to anyone.
- **No prompt nobody asked for.** Chromium and Safari answer silently, so the
  app asks for the person once a visit, once there is a crate. Firefox answers
  with a permission prompt, so there the request waits for a button in the
  account menu. Telling the two apart reads the user-agent string, which is
  the only thing that can; a wrong guess shows the prompt once or leaves the
  button to be pressed.
- **Only the browser's answer is reported.** The account menu says "kept"
  when `persisted()` says so and offers the button when it does not; with no
  Storage API it says nothing. It does not promise the crate is safe: WebKit
  says storage in persistent mode "might be excluded from eviction", and
  neither it nor MDN says whether that covers the seven-day rule.
- **Sign-out is unchanged.** *Sign out & wipe local cache* still deletes the
  crate; a browser's agreement to keep storage does not stand in the way of
  the site deleting its own.

`test-storage-persistence.mjs` drives the rules with a fake storage manager,
and `e2e/flows/storage.mjs` replaces `navigator.storage` in a real browser
with one that counts what it is asked.

## 6. Session lifetime and revocation

Sessions are stateless: the Discogs token lives inside a sealed cookie and
there is no session table. That is deliberate — a database breach yields no
tokens — but it costs something, and until this release the cost was real: an
exfiltrated cookie stayed valid for its full 14 days, and the only kill switch
was rotating `SESSION_SECRET`, which signs out every user of the deployment.

`users.session_version` closes that without giving up the property that made
stateless sessions worth having.

**How it works.** The version is sealed into the cookie when it is issued and
compared against the stored value on every authenticated request. Bumping the
column invalidates every cookie that account holds, everywhere, on its next
request.

**It costs nothing.** `requireUser` already had to resolve the session's
Discogs username into an internal user id — one `INSERT … ON CONFLICT DO
UPDATE … RETURNING` per request. The version comes back in that same row. No
extra round trip, no session store, no cache to invalidate.

```
cookie  { u: "titomazzetta", v: 3, … }   sealed, HttpOnly, AES-256-GCM
                    │
                    ▼
  INSERT … ON CONFLICT … RETURNING id, session_version    ← already happening
                    │
        v === session_version ?
           yes → userId          no → 401 session_revoked
```

**Order of operations in the guard**, which matters:

1. decrypt and integrity-check the cookie (no database),
2. for a write, verify Origin and the CSRF token,
3. compare against the stored `session_version`.

`getSession()` deliberately does *not* do step 3 — it answers "is this cookie
ours and intact", not "is this session live". Anything calling it directly has
to do the liveness check itself, which is why the server component that renders
the app does so too rather than showing a shell to someone who has signed out.

**What it does not do.** It does not revoke the OAuth grant on Discogs' side —
that lives in the user's Discogs settings and is theirs to revoke. And there is
no per-device revocation, because stateless sessions carry nothing to
distinguish devices by. An all-or-nothing control that says so is better than a
per-device list that quietly does the same thing.

Eleven test cases cover this, including that a cookie from another device dies
too, that every route honours it rather than just the one that was checked
first, that signing back in works immediately, that one account's revoke does
not touch another's, and that revocation kills sessions without touching data.

### Invite-only sign-up

`INVITE_ONLY=true` closes open sign-up. It is a door policy, not a new identity
system: identity is still exactly what Discogs asserts in the OAuth callback.

**Who gets in** is one pure function, `admit` in `src/lib/invite-code.ts`, tested
branch by branch: admins always; existing members always (a code they carry is
left unspent for whoever it was meant for); a removed member only by spending a
fresh code; someone new freely while invite-only is off, and only with a code
while it is on. The callback looks the account up *without* creating it
(`findMember`), asks `admit`, and only then writes anything. A refusal creates
no row and no cookie, and the access token Discogs just granted is dropped.

**The code.** 8 characters from a 31-letter alphabet with look-alikes removed,
drawn with rejection sampling so no letter is favoured: 31⁸ ≈ 8.5 × 10¹¹, about
39.6 bits. That would be thin for a password; it is enough for a credential that
is single-use, lives at most 24 hours (enforced by a table CHECK as well as the
API), is testable only through a 10-per-15-minutes limit per client, and of
which one admin may hold at most 20 live at once.

**Storage.** Only `HMAC-SHA256(k, code)` is stored, where `k` is derived from
`SESSION_SECRET` under a fixed label so the cookie key is never reused for a
second purpose. A database dump yields no usable code. Rotating `SESSION_SECRET`
voids every outstanding code, which is the right behaviour for the emergency
lever and costs nothing since none outlives a day. The plaintext exists in one
HTTP response, marked `no-store`, and in the admin's clipboard.

**Single use** is enforced by Postgres, not by application logic: redemption is
one `UPDATE … SET used_at = now() WHERE code_hash = $1 AND used_at IS NULL AND
revoked_at IS NULL AND expires_at > now() RETURNING …`, in the same transaction
that creates the member. A concurrent redemption blocks on the row lock,
re-evaluates the predicate against the committed row, and matches nothing.
There is no read-then-write window.

**The code's path.** The invite form POSTs the code in the body (never a URL). It
is shape-checked, hashed, and checked for usability before Discogs is contacted,
then sealed — as its hash — inside the AES-GCM handshake cookie that already
binds the OAuth round trip, so it cannot be swapped on the way back. The POST
has no CSRF token (there is no session yet); Origin is checked instead, and the
worst a forged submission could do is start a sign-in with the attacker's own
code. CSP `form-action` names `https://www.discogs.com` alongside `'self'`,
because browsers apply it to the redirect a form submission follows.

**The admin surface** (`/api/admin/*`) runs `requireUser` first — so a revoked or
absent session gets the usual 401 — then answers anyone not in
`ADMIN_USERNAMES` with a plain 404, not a 403. Writes carry Origin and CSRF
checks and their own rate limits. Revoking is scoped to the admin who made the
code. **Remove member** sets `access_revoked_at` and bumps `session_version` in
one statement, so it takes effect on the member's next request anywhere, and
`resolveSession` refuses a removed account even with a correctly versioned
cookie. Admins are excluded in the `WHERE` clause and cannot be removed.

**What it does not do.** It does not stop a member showing someone the app on
their own device — nothing can. The rate limiter is per instance (see §12), so
a distributed guesser gets more than 10 tries per window; the code space and the
24-hour ceiling are what make that immaterial. `ADMIN_USERNAMES` trusts the
Discogs username, which is as strong as Discogs' own account security.

## 7. The LLM boundary

The optional Claude pass is the one place where model output influences what a
user sees, so it gets its own contract:

> **The model may reorder and explain the candidates the Discogs graph found.
> It may not add to them.**

Mechanically, in `lib/llm.ts`:

1. Candidates are generated first, by graph traversal over real Discogs data.
2. The model receives a compact profile and that candidate list.
3. The response is parsed as JSON and validated with Zod.
4. **Every `releaseId` is looked up in the candidate map. Anything not found, or
   named twice, is dropped.**
5. Anything the model omitted keeps its deterministic position at the end, so a
   terse response never silently loses records.

Any failure at any step — no key, budget exhausted, non-JSON, schema mismatch,
HTTP error, timeout — falls through to the deterministic ordering with
`usedLlm: false`, and the UI says which happened. There is no path where the
feature breaking degrades anything but the prose.

What is sent to Anthropic: aggregate counts of the user's own styles, labels
and artists, plus candidate release titles. No tokens, no email, no username,
no collection listing.

### Reading a sleeve

The second place a model is used, and the first that takes a photo. The same
contract, stated for it:

> **The model may transcribe what is printed on the record. It may not say
> which record it is.**

Mechanically (`lib/llm.ts` `readSleeve`, `app/api/scan/route.ts`,
`lib/sleeve.ts`):

1. The browser re-encodes the photo to a JPEG of at most 1,600px
   (`client/sleeveImage.ts`). That makes it small, and it strips every byte
   the camera wrote into the file — location, device, time — because the new
   JPEG is drawn from pixels alone. Where the browser can read a barcode
   itself (`BarcodeDetector`), it does, and the photo is never sent.
2. `POST /api/scan` takes `{ mime, image }` and nothing else: standard base64
   only, at most 900 KB decoded, a MIME from a list of three — and the first
   bytes of the decoded image must match that MIME (JPEG, PNG and WebP
   signatures), so the request's claim about the file is checked against the
   file. It sits behind the session, Origin and CSRF checks, twenty a minute
   per person (bad requests count), and the same per-user daily token budget
   as the ranking pass.
3. The image is forwarded once to the model with a prompt that asks for
   seven fields as JSON. It is not written to disk, not stored, not logged;
   nothing in the route or the client keeps it, and the thumbnail in the
   sheet is an in-memory object URL revoked when the sheet closes.
4. The answer is untrusted text. It is parsed with a strict schema, every
   string is cleaned like a chat message (bidi overrides and invisible
   characters removed) and cut to a length, a barcode keeps only its digits
   and must be 8, 12 or 13 of them, a year must be plausible, confidence is
   clamped. An answer that isn't JSON, or reads nothing searchable, is
   "nothing read" — never a guess.
5. **What the model read becomes a Discogs search the user could have
   typed**, through the same validated route (`/api/discogs/search`:
   barcode, then catalogue number, then words). The hits are ranked by what
   the search proved and how well the words agree, your own copy first. The
   model's text names no release id, chooses no candidate, and is shown only
   as "Read: …" on a card that couldn't be matched.

What is sent to Anthropic: the pixels of one photo the user chose to take of
a record, and the prompt. No session, no username, no collection listing; the
key is the deployment's, never the user's. A deployment without
`ANTHROPIC_API_KEY` answers 503 and the browser says so; the barcode path
still works where the browser has one.

---

## 8. Audio capture

BPM detection uses `getDisplayMedia({ audio: true })`. Because that is a
genuinely powerful permission, the constraints are worth stating:

- **User-initiated only.** It is behind a button; the browser shows its own
  picker and its own persistent "sharing" indicator. There is no way for the
  app to start it silently.
- **The video track is stopped and removed immediately.** Chromium only grants
  tab audio when video is also requested; we never read a pixel.
- **The analyser is not connected to `destination`.** It is a tap, not a
  monitor path — no audio is played back or re-encoded.
- **Nothing leaves the browser.** The capture feeds an onset envelope in
  memory; the only value that reaches the network is an integer BPM.
- **Teardown on unmount, on stop, and on the user revoking sharing** via the
  browser's own UI (`track.onended`).
- Nothing is downloaded from YouTube. This analyses sound the user is already
  legitimately playing, in real time, and stores a number about it.
- **The microphone, for the room.** The player's mic mode and a record-only
  track's **Listen** button use `getUserMedia({ audio })` instead, with the
  same rules: started only by a press, the browser's own prompt and
  recording indicator, a tap rather than a monitor path, nothing stored or
  sent but the BPM. Listen releases the microphone as soon as a reading
  settles, and when its card closes (the detector's teardown on unmount).
  What it hears is saved as `auto`, so it can never replace a reading you
  tapped or typed — the catalogue's precedence rule, enforced in SQL.

---

## 9. HTTP response headers

Set in `next.config.ts` (static) and `src/proxy.ts` (per-request CSP).

```
Content-Security-Policy: default-src 'none'; script-src 'self' 'nonce-<random>'
  'strict-dynamic' https:; style-src 'self' 'unsafe-inline'; img-src 'self' data:
  blob: https://i.discogs.com https://img.discogs.com https://i.ytimg.com;
  font-src 'self' data:; connect-src 'self'; frame-src
  https://www.youtube-nocookie.com https://www.youtube.com; media-src 'self' blob:;
  worker-src 'self' blob:; manifest-src 'self'; frame-ancestors 'none';
  base-uri 'none'; form-action 'self' https://www.discogs.com; object-src 'none';
  upgrade-insecure-requests
Strict-Transport-Security: max-age=63072000; includeSubDomains; preload
X-Content-Type-Options: nosniff
X-Frame-Options: DENY
Referrer-Policy: strict-origin-when-cross-origin
Permissions-Policy: camera=(), geolocation=(), payment=(), usb=(), …
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Resource-Policy: same-origin
```

Three deliberate compromises, stated rather than hidden:

- **`style-src 'unsafe-inline'`.** Next.js emits inline `<style>` tags that
  cannot currently carry a nonce. Scripts — the actual XSS execution vector —
  remain strictly nonce-gated. CSS injection without script execution is a
  defacement and exfiltration-by-selector risk: materially lower, not zero.
- **`Cross-Origin-Embedder-Policy` is omitted.** The YouTube iframe sends no
  CORP headers and would be blocked under COEP, breaking the app entirely.
  COOP is still set.
- **`Referrer-Policy` is `strict-origin-when-cross-origin`, not `no-referrer`.**
  It was `no-referrer` once, and this section went on saying so after the
  header changed. An embed host is entitled to know which site embeds it, and
  some of YouTube's subresource requests inherit the page's policy. What a
  cross-origin request carries is the origin alone, never a path or query, so
  a share token (which is a path) still cannot leak this way; a downgrade to
  HTTP carries nothing. The history, including a first explanation that
  claimed more than it could prove, is in the comment in `next.config.ts`.

Note `microphone=()` is **not** in `Permissions-Policy`: mic capture is the
documented fallback for browsers without tab audio capture.

### Encryption in transit, on every hop

| Hop | Protection |
|---|---|
| Browser ↔ Gemtopia | HTTPS only. HSTS for two years with `includeSubDomains; preload`, so after one visit the browser refuses plain HTTP to the domain outright; `upgrade-insecure-requests` in the CSP. Session and CSRF cookies are `Secure`, `HttpOnly` (the session) and `SameSite`. |
| Gemtopia ↔ Postgres (Neon) | TLS 1.2 or newer, the server certificate verified against the system CAs with its hostname checked, and SCRAM-SHA-256-PLUS channel binding, which ties the password exchange to that TLS session — a man-in-the-middle with a mis-issued certificate still couldn't relay the login. Decided in `lib/dbTls.ts`, for every non-loopback host, with no switch to turn it off. |
| Gemtopia ↔ Discogs, YouTube, Anthropic | HTTPS to fixed origins written in the code. The browser never talks to Discogs at all (`connect-src 'self'`). |

The database hop had three latent weaknesses, all found by reading the code
rather than by an incident, and all fixed with tests (`test-db-tls`):

- **A substring test on the URL.** TLS was skipped when `DATABASE_URL`
  *contained* `localhost` or `127.0.0.1` — so a host like
  `localhost.example.com`, or a password that happened to contain
  `127.0.0.1`, would have turned it off for a remote database. The host is
  now parsed and compared exactly.
- **The connection string could overrule the code.** node-postgres merges the
  SSL settings it parses from the URL *over* the ones passed in code, so a
  pasted `?sslmode=disable` or `sslmode=no-verify` silently beat
  `rejectUnauthorized: true` — and pg v9 is documented to weaken plain
  `sslmode=require` to "encrypt but don't check the certificate". The SSL
  parameters are now stripped from the string before pg sees it; the test
  shows the old behaviour (the string wins) next to the new one (the policy
  wins). A dependency upgrade can no longer quietly downgrade this.
- **The connection string asked for channel binding the driver never did.**
  Neon's connection strings end in `channel_binding=require`, but
  node-postgres doesn't read that parameter: it uses SCRAM-SHA-256-PLUS only
  when `enableChannelBinding` is set in code. So the URL promised binding and
  every login used plain SCRAM. It's set in `lib/dbTls.ts` now, and
  `verify:db` shows which mechanism the login actually used.

`npm run verify:db` connects exactly the way the app does and prints what
happened: TLS version and cipher, the certificate's subject and issuer, whether
the chain and hostname verified, and whether the login used channel binding.

---

## 10. Verifying the claims

```bash
# 1. Headers and per-request nonce (run twice — the nonce must differ)
curl -sS -D - -o /dev/null https://YOUR-APP.vercel.app/ | grep -i 'content-security-policy'

# 2. Every script tag carries a nonce — must print nothing
curl -s https://YOUR-APP.vercel.app/ | grep -o '<script[^>]*>' | grep -v nonce

# 3. No secret reached the client bundle
npm run build && grep -rl "$DISCOGS_CONSUMER_SECRET" .next/static/

# 4. Dependency hygiene
npm run audit:ci && npm ls --prod --depth=0

# 5. Types, lint, and the test suites
npm run typecheck && npm run lint
npm run test:tempo                    # 37 cases, no server needed
npm run test:mixing                   # 82 cases, no server needed
npm run test:folders                  # 24 cases: what a folder name can reach, and what reads it
npm run test:share-card               # 13 cases: what a share link's card may carry, and where its address comes from
npm run test:discogs-path             # 14 cases: where the Discogs client's signed requests can go
npm run test:video-stage              # 38 cases: where a phone puts the player, the one switch, and that the README says so
npm run dev & npm run test:api        # 216 cases: auth, CSRF, IDOR, revocation, privacy, validation
```

`test-api.mjs` forges its own session cookies using `SESSION_SECRET` — which is
only possible because the test holds the key. Without it, no session can be
manufactured. That is the sealing guarantee demonstrated rather than asserted.

CI (`.github/workflows/ci.yml`) runs typecheck, lint, the dependency audit
gate, every offline suite (`npm run test` lists them), a build with the
bundle checked for secrets, and the Postgres-backed API suite on every push,
and fails on any of them.

---

## 11. Build and deployment integrity

Everything above describes the running application. This section is about the
pipeline that produces it, because a threat model that stops at the app's own
code ignores the shortest path to production: the repository.

**Nothing reaches `main` except through a green pull request.** The
`protect-main` ruleset blocks direct pushes, force-pushes and branch deletion,
and requires a pull request whose `verify` and `CodeQL` checks pass.

Required approvals are **0**, and that is a deliberate trade rather than an
oversight. GitHub will not let a maintainer approve their own pull request, so
on a single-maintainer repository any non-zero requirement locks the only
maintainer out of their own `main` — and the predictable outcome is an admin
bypass that gets used every single time, which is not a control but a habit
with a checkbox next to it. The honest configuration is the one that survives
contact with how the repository is actually used: mandatory PR, mandatory green
checks, no force-push, and a review requirement added the day a second
committer exists.

**The repository is public; write access is not.** Anyone can fork and open a
pull request, which is the point of publishing it. Nobody outside the
collaborator list can push a branch, merge, or change a setting. Workflows
triggered by a fork's pull request require maintainer approval before they run,
so an untrusted PR cannot execute CI jobs on its own say-so.

**Workflow tokens are read-only by default.** Both workflows declare
`permissions: contents: read` at the top level; CodeQL adds exactly
`security-events: write` and nothing else. The repository default for
`GITHUB_TOKEN` is *Read repository contents and packages permissions*, so a
workflow that forgets to declare permissions gets the restrictive set, not the
permissive one.

**Third-party actions are pinned to commit SHAs, not tags.** `actions/checkout`
and `github/codeql-action` are referenced by full 40-character SHA with the
human-readable version in a trailing comment. A tag is mutable; a maintainer
(or someone who compromises one) can repoint `v7` at new code and every
consumer silently runs it on their next build. A SHA cannot be repointed.
`persist-credentials: false` on every checkout keeps the token out of
`.git/config` where a later step could read it.

**The build is reproducible from the lockfile.** CI runs `npm ci`, not
`npm install` — the lockfile is authoritative, and a dependency that drifted
fails the job rather than quietly resolving to something newer.

**A build never needs a real secret.** Every credential in CI is a visible
placeholder (see the `env:` block in `ci.yml`). If compiling this app ever
required a production value, that requirement would itself be the vulnerability
— and the pipeline proves the negative on every run by grepping the built
client bundle for the placeholder secret and failing if it appears.

**Scanning runs on a schedule, not just on push.** CodeQL
(`security-and-quality`) runs on every pull request to `main` and again weekly;
the dependency audit runs in CI and again weekly, so an advisory disclosed
against an already-pinned dependency surfaces even during a quiet month.

**The scanner moves when the pin does not, and a pull request's check sees only
the pull request.** Two things worth knowing about the control above, both
learned the direct way. The CodeQL *action* is pinned by commit, but the action
fetches whichever CodeQL release GitHub is currently rolling out, so the
analysis of `main` can change with no commit here: the same pin ran 2.27.4 on
20 November 2026 and 2.27.5 four days later. And the required check on a pull
request is diff-informed. It reports alerts in the lines the pull request
changes ("no new alerts in code changed by this pull request"), so an alert a
newer scanner raises on older code appears on `main` after the next merge,
whatever that merge was.

That is what happened. CodeQL 2.27.5 began following values through `zod`
schemas, and the first full analysis with it reported two critical
request-forgery alerts in a Discogs client that had not changed in weeks: a
release id from a request body reaches the address of a signed request. The
flow is real. What a scanner cannot see is that the schema lets only a positive
integer through, and that the host is a constant; nothing could be steered
anywhere. The alerts were not dismissed. "Validated by every caller" is a
weaker arrangement than "checked by the client that holds the token", so the
client was given its own lock (`lib/discogsPath.ts`, and the request-forgery
row in §3), every address the server asks Discogs for was recorded before and
after and compared byte for byte, and the change was scanned with the CodeQL
release GitHub was running, not the one the pin implies, before it was
proposed. The weekly scan is what bounds this kind of surprise: without any
merge, the same alerts would have surfaced within the week.

**The audit gate fails closed, with one narrow, written exception.**
`scripts/audit-gate.mjs` runs `npm audit` twice: on the whole tree and on
production dependencies only (`--omit=dev`). Any high or critical advisory in
the production tree fails the build, full stop. One that lives only in build
tooling (the CSS build, the linter) may pass, but only with an entry in
`.github/audit-allowlist.json` that names the GHSA id, gives the reason it
can't reach users, and expires within 180 days; an expired or undated entry
fails the build, so every exception gets reviewed again rather than becoming
permanent. If `npm audit` can't produce a report (the registry is down), the
gate fails rather than reading silence as clean. Without this, an advisory
with no upstream fix (October 2026: `braces`, reached only through the Next
ESLint config since the Tailwind 4 upgrade removed the other path) keeps CI red
until everyone stops reading CI. The
same run that introduced the gate found a real production advisory — an SSRF
in Next.js image optimisation — and that one was fixed by upgrading, because
the gate allows nothing else. Dependabot opens grouped patch/minor PRs weekly and separate PRs for
majors, plus monthly bumps of the pinned action SHAs — pinning is only safe if
something keeps moving the pins. Secret scanning and push protection are on:
a credential committed by mistake is rejected at push time rather than found
later.

These controls have already caught real problems rather than decorating the
repository: `npm audit` blocked the first CI run over two unauthenticated RCEs
in the pinned Next.js version, and CodeQL blocked a pull request of the
author's own over a script that logged the length of a database password.

---

## 12. Residual risks

Honest list of what is *not* solved.

1. **Discogs OAuth has no scopes, so the token we hold can delete.** This is
   the largest residual risk in the design, and it is not fixable from this
   side. OAuth 1.0a as Discogs implements it issues one access token carrying
   the full authority of the account — there is no `scope=collection:read`, and
   no way to request a token that *cannot* `DELETE /users/{u}/collection/...`.
   Every app in the ecosystem holds the same over-broad credential.

   What this app does with that authority is bounded by its own source. There
   are exactly three callers of `writeRequest`:

   | Function | Method | Path |
   |---|---|---|
   | `addToWantlist` | `PUT` | `/users/{u}/wants/{id}` |
   | `removeFromWantlist` | `DELETE` | `/users/{u}/wants/{id}` |
   | `addToCollection` | `POST` | `/users/{u}/collection/folders/1/releases/{id}` |

   So the app is **not** add-only, and an earlier version of this section said
   it was. The wantlist is a toggle — the heart has to be able to turn off, and
   that is a `DELETE`. What holds is narrower and more important: **the
   collection is add-only.** There is no `removeFromCollection` function in the
   codebase — not a guarded one, not an unreachable one; it does not exist, so
   no route, no bug and no crafted request can reach a delete against a
   collection. The `DELETE` that does exist can only ever address
   `/wants/{id}`, because that string is written at its own call site.

   In every case the method is a string literal at the call site, the username
   comes from the sealed session cookie, and the release id is a zod-validated
   positive integer. That is a property you can check rather than trust — the
   source is public; grep `writeRequest` and count the callers.

   What protects the credential itself is that it is never at rest anywhere we
   control. It exists only inside an AES-256-GCM sealed cookie in the user's
   own browser: never written to Postgres, never logged, and never present in
   client JavaScript (`connect-src 'self'` forbids the browser from reaching
   Discogs at all). A total database compromise yields zero tokens. The
   break-glass control is `SESSION_SECRET` rotation, which invalidates every
   sealed cookie in existence on the next deploy — and the backstop that does
   not depend on this app at all is that the user can revoke the application
   from their own Discogs settings.

   *Not solved:* an attacker holding both `SESSION_SECRET` and a user's sealed
   cookie would have a credential that this app's code declines to abuse but
   the Discogs API would honour if sent directly.

2. **The rate limiter is per-instance.** Vercel runs each function in its own
   isolate, so `lib/ratelimit.ts` bounds abuse per instance, not globally. A
   distributed attacker with many sessions can still exceed the Discogs budget.
   *Fix if this took real traffic:* Vercel WAF rate rules, or move the buckets
   to Upstash Redis. Traded away deliberately to keep the deployment simple.

3. **Revocation is all-or-nothing per account.** `session_version` (§6) kills
   every session a user holds, which is the honest primitive for stateless
   sessions but means you cannot sign out one lost phone and keep the laptop.
   Per-device revocation would need per-device identity in the cookie and a
   table to track it — which reintroduces the session store this design
   avoided. A reasonable middle ground, if it ever matters: a `device_label`
   sealed into the cookie and a per-user list of revoked labels.

4. **A revoked session is rejected on its next request, not instantly.**
   There is no push channel; a tab sitting idle stays rendered until it next
   calls the API. In practice that is seconds, but it is not zero.

5. **Chat is encrypted by the app; playlists and BPMs are encrypted by Neon.**
   Chat messages and notes are sealed with keys the database never holds
   (§5). Playlists and BPM readings are encrypted at rest by the provider but
   not by the app, so a provider-side compromise exposes them. Given the
   sensitivity (a DJ's track list), that was judged acceptable; the Discogs
   token, which is not acceptable to lose, deliberately never goes near the
   database.

   The chat master key lives in Vercel's environment. Whoever controls that
   account (or the running server) can read the chat — that is what "not
   end-to-end" means. The upgrade path short of end-to-end is a KMS (AWS KMS,
   GCP KMS) holding the master key so the server can ask for unwraps but never
   holds the key itself, with every unwrap audit-logged; `kek_id` is already
   the hook for that. The full end-to-end design is in
   [docs/E2EE-DESIGN.md](./docs/E2EE-DESIGN.md).

6. **`style-src 'unsafe-inline'`** — see §9.

7. **Third-party trust.** Discogs' TLS and their handling of our consumer
   secret are outside our control, as is Anthropic's handling of prompts.

8. **The YouTube iframe is third-party script** in the user's browser. CSP
   confines it to `frame-src` with no access to our DOM or cookies, but it is
   not nothing.

9. **XSS would still be serious** even though it cannot read the token. An
   attacker with script execution could drive the app's own authenticated
   `fetch` calls. `HttpOnly` limits blast radius; it does not eliminate it.

10. **A share link's card outlives the link.** Revoking kills the page; it
    cannot reach into a chat and remove the card that chat made (§5). The card
    holds the set's name and track count and nothing else, which is the whole
    of the mitigation. A name is free text, so a person who types something
    private into one and shares the link has shared that too.

11. **After a reload, the owner cannot see which sets have a live link.** The
    playlist listing deliberately never returns share tokens, and it does not
    return a "shared" flag either, so the Share button's state lasts only as
    long as the page that minted the link. From a fresh page, pressing Share
    on a set that already has a link replaces it (the old link dies, which
    fails safe) and a second press revokes. Nothing is exposed that was not
    already shared, but "what have I shared?" has no answer on screen. Planned
    with the share-token hardening: the listing says whether, never what.

12. **On a phone, a set's list covers the YouTube player.** No one's data is
    at stake: the frame is the one in item 8, and nothing new flows to or from
    it. What is at stake is availability, and it is a risk taken on purpose.
    YouTube's embedded-player rules ask that the player stay visible and
    uncovered while it plays, with no exception for a private or
    non-commercial app, and YouTube can suspend or end an app's access for
    departing from them; if it did, previews would stop for everyone here
    until the layout was put back. The mitigation is that putting it back is
    one constant (`SET_VIEW_TUCKS_VIDEO` in `src/client/videoStage.ts`), that
    every other view keeps the player on screen at 200×200 or larger, that
    the public share page never covers it, and that the README says all of
    this where a visitor will read it. The owner's decision, 2026-11-28.

13. **YouTube's player is handed the queue, not one clip.** So that a car's or
    a lock screen's next and previous work, the player is given up to sixty
    clip ids at a time — what is playing and what follows — where it used to
    be given one. Nothing new in kind crosses to YouTube: clip ids, which it
    was always sent as each was played, with no account, set name or Discogs
    data attached, and the frame is still the one in item 8. What changes is
    that YouTube learns the next fifty-nine a little before they play, and
    that the app now acts on what the player reports about itself. That
    report is read, never trusted: ids are matched against the list the app
    gave, a list that is not that list with clips removed is ignored, and
    nothing in it reaches the server. **Continue in YouTube** is a plain link
    (`rel="noopener noreferrer"`, a new tab) to an address on youtube.com that
    YouTube does not document; it carries up to fifty of the same ids, each
    re-checked against `^[A-Za-z0-9_-]{11}$` as the address is built, and is
    followed only when pressed. If the address stops working, the link opens
    one clip or an error page on youtube.com and nothing here is affected.
    `PLAYER_OWNS_QUEUE` in `src/client/playerQueue.ts` turns the whole thing
    off.

14. **No formal pen test.** This is one developer's threat model, not an audit.

### Scanning a sleeve: what is left to a third party

A photo read by the model goes to Anthropic's API under their data-handling
terms, over TLS, with the deployment's key. Gemtopia keeps nothing, but it
cannot make promises about what happens on the other side; the README says
so in the user's terms, and a browser that reads barcodes itself never sends
the photo at all. The key is a static secret held in Vercel's environment
(Production, marked sensitive). Anthropic's workload identity federation
would replace it with short-lived tokens, but it lists AWS, Google Cloud,
Microsoft Entra, GitHub Actions, Kubernetes, SPIFFE and Okta — not Vercel —
and needs a token-exchange step the app's single `fetch` client doesn't
have. Known, weighed, deferred: it becomes worth doing the day Vercel is a
supported issuer, or if the app moves to one that is.

---

## 13. Reporting

See [SECURITY.md](./SECURITY.md), which GitHub surfaces on the repository's
Security tab. In short: open a private advisory rather than a public issue.
