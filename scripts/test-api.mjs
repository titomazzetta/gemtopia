#!/usr/bin/env node
/**
 * API integration tests.
 *
 * Runs against a live dev server and a real Postgres. Exercises the parts that
 * are easy to get subtly wrong and expensive to get wrong in production:
 * authentication, CSRF, cross-user isolation (IDOR), input validation, and the
 * BPM precedence rules that live in SQL.
 *
 *   BASE=http://localhost:3222 npm run test:api
 *
 * Sessions are forged locally with the same AES-256-GCM sealing the app uses —
 * which is only possible because we hold SESSION_SECRET. That is the point:
 * without it, no session can be manufactured.
 */

import { strict as assert } from "node:assert";
import { createCipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const here = dirname(fileURLToPath(import.meta.url));

try {
  const envFile = readFileSync(join(here, "..", ".env.local"), "utf8");
  for (const line of envFile.split("\n")) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2];
  }
} catch {
  /* env supplied externally */
}

const BASE = process.env.BASE ?? "http://localhost:3222";
const KEY = Buffer.from(process.env.SESSION_SECRET ?? "", "base64url");
assert.equal(KEY.length, 32, "SESSION_SECRET must decode to 32 bytes");

let failures = 0;
let ran = 0;

/**
 * Direct database access, for the checks that have to look underneath the
 * API — "is it really ciphertext in the table?", "does a tampered row get
 * caught?". These write to rows by hand, so they only ever run against a
 * database on this machine (CI's service container, a local Postgres), never
 * a shared one; anywhere else they are skipped and say so.
 */
let dbClient;
async function db() {
  if (dbClient !== undefined) return dbClient;
  dbClient = null;
  const url = process.env.DATABASE_URL;
  if (!url) return null;
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    return null;
  }
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(host)) return null;
  dbClient = new pg.Client({ connectionString: url, ssl: false });
  await dbClient.connect();
  return dbClient;
}

async function check(name, fn) {
  ran += 1;
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL ${name}`);
    console.log(`       ${error.message}`);
  }
}

function seal(payload) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", KEY, iv);
  const ct = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(payload), "utf8")),
    cipher.final(),
  ]);
  return [
    "v1",
    iv.toString("base64url"),
    ct.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
  ].join(".");
}

/** A signed-in browser, as far as the server is concerned. */
function actor(username, sessionVersion = 1) {
  const csrf = `csrf-${username}-${randomBytes(6).toString("hex")}`;
  const session = seal({
    t: "token",
    s: "secret",
    u: username,
    v: sessionVersion,
    iat: Math.floor(Date.now() / 1000),
  });

  return {
    username,
    csrf,
    sessionVersion,
    cookie: `gt_session=${session}; gt_csrf=${csrf}`,
    async call(path, { method = "GET", body, csrfToken, cookie } = {}) {
      const headers = { accept: "application/json" };
      const jar = cookie === undefined ? this.cookie : cookie;
      if (jar) headers.cookie = jar;
      if (body !== undefined) headers["content-type"] = "application/json";

      const token = csrfToken === undefined ? this.csrf : csrfToken;
      if (method !== "GET" && token !== null) headers["x-csrf-token"] = token;

      const response = await fetch(`${BASE}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });

      const text = await response.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        /* non-JSON body */
      }
      return { status: response.status, body: json, raw: text };
    },
  };
}

const alice = actor(`alice_${randomBytes(4).toString("hex")}`);
const mallory = actor(`mallory_${randomBytes(4).toString("hex")}`);

const clip = (releaseId, video) => ({
  clipKey: `${releaseId}:${video}`,
  releaseId,
  videoId: video,
  title: "Test Track",
  artist: "Test Artist",
  releaseTitle: "Test Release",
  year: 1996,
});

console.log(`\nAPI integration tests against ${BASE}\n`);
console.log("authentication");

await check("anonymous GET /api/playlists is 401", async () => {
  const res = await alice.call("/api/playlists", { cookie: "" });
  assert.equal(res.status, 401);
  assert.equal(res.body?.error?.code, "unauthenticated");
});

await check("a tampered session cookie is rejected", async () => {
  const tampered = alice.cookie.replace(/gt_session=v1\.[^.]+\./, "gt_session=v1.AAAAAAAAAAAAAAAA.");
  const res = await alice.call("/api/playlists", { cookie: tampered });
  assert.equal(res.status, 401);
});

await check("a valid session can list playlists", async () => {
  const res = await alice.call("/api/playlists");
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.body.playlists));
});

console.log("\nattack surface");

await check("the image optimizer fetches nothing remote (the app doesn't use it)", async () => {
  // Next 16.3.6 had an SSRF in Image Optimization. The app never used
  // next/image, so the optimizer is switched off (`unoptimized`, no allowed
  // hosts): the route isn't served at all, so whatever the next advisory
  // against it is, there is nothing here for it to reach.
  for (const target of ["https://i.discogs.com/x.jpg", "http://169.254.169.254/latest/meta-data/"]) {
    const res = await fetch(`${BASE}/_next/image?url=${encodeURIComponent(target)}&w=64&q=75`);
    assert.ok([400, 404].includes(res.status), `${target}: ${res.status}`);
    assert.doesNotMatch(res.headers.get("content-type") ?? "", /^image\//, target);
  }
});

console.log("\nCSRF");

await check("POST without a CSRF token is 403", async () => {
  const res = await alice.call("/api/playlists", {
    method: "POST",
    body: { name: "nope" },
    csrfToken: null,
  });
  assert.equal(res.status, 403);
});

await check("POST with the wrong CSRF token is 403", async () => {
  const res = await alice.call("/api/playlists", {
    method: "POST",
    body: { name: "nope" },
    csrfToken: "not-the-right-token",
  });
  assert.equal(res.status, 403);
});

await check("cross-origin POST is refused", async () => {
  const response = await fetch(`${BASE}/api/playlists`, {
    method: "POST",
    headers: {
      cookie: alice.cookie,
      "content-type": "application/json",
      "x-csrf-token": alice.csrf,
      origin: "https://evil.example",
    },
    body: JSON.stringify({ name: "nope" }),
  });
  assert.equal(response.status, 403);
});

console.log("\nplaylist CRUD");

let alicePlaylistId = null;

await check("create a playlist", async () => {
  const res = await alice.call("/api/playlists", {
    method: "POST",
    body: { name: "Warehouse", entries: [clip(1001, "aaaaaaaaaaa")] },
  });
  assert.equal(res.status, 201);
  assert.equal(res.body.playlist.name, "Warehouse");
  assert.equal(res.body.playlist.items.length, 1);
  alicePlaylistId = res.body.playlist.id;
});

await check("append and reorder through PATCH", async () => {
  const res = await alice.call(`/api/playlists/${alicePlaylistId}`, {
    method: "PATCH",
    body: {
      entries: [
        clip(1002, "bbbbbbbbbbb"),
        clip(1001, "aaaaaaaaaaa"),
        clip(1003, "ccccccccccc"),
      ],
    },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.playlist.items, [
    "1002:bbbbbbbbbbb",
    "1001:aaaaaaaaaaa",
    "1003:ccccccccccc",
  ]);
});

await check("rename", async () => {
  const res = await alice.call(`/api/playlists/${alicePlaylistId}`, {
    method: "PATCH",
    body: { name: "Warehouse — late" },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.playlist.name, "Warehouse — late");
  assert.equal(res.body.playlist.items.length, 3, "rename must not drop items");
});

console.log("\ncross-user isolation (IDOR)");

await check("another user cannot read it", async () => {
  const res = await mallory.call(`/api/playlists/${alicePlaylistId}`);
  assert.equal(res.status, 404, "should 404, not 403 — do not confirm it exists");
});

await check("another user cannot modify it", async () => {
  const res = await mallory.call(`/api/playlists/${alicePlaylistId}`, {
    method: "PATCH",
    body: { name: "pwned" },
  });
  assert.equal(res.status, 404);
});

await check("another user cannot delete it", async () => {
  const res = await mallory.call(`/api/playlists/${alicePlaylistId}`, {
    method: "DELETE",
  });
  assert.equal(res.status, 404);
});

await check("...and it is genuinely untouched", async () => {
  const res = await alice.call(`/api/playlists/${alicePlaylistId}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.playlist.name, "Warehouse — late");
});

await check("another user cannot analyse it", async () => {
  const res = await mallory.call("/api/insights", {
    method: "POST",
    body: {
      playlistId: alicePlaylistId,
      refresh: false,
      seeds: [],
      ownedReleaseIds: [],
      wantlistReleaseIds: [],
    },
  });
  assert.equal(res.status, 404);
});

await check("another user's playlist list is empty of it", async () => {
  const res = await mallory.call("/api/playlists");
  assert.equal(res.status, 200);
  assert.ok(
    !res.body.playlists.some((p) => p.id === alicePlaylistId),
    "leaked into another user's listing",
  );
});

console.log("\ninput validation");

await check("rejects a malformed clip key", async () => {
  const res = await alice.call("/api/playlists", {
    method: "POST",
    body: {
      name: "bad",
      entries: [{ ...clip(1, "aaaaaaaaaaa"), clipKey: "not-a-clip-key" }],
    },
  });
  assert.equal(res.status, 400);
});

await check("rejects an unknown property", async () => {
  const res = await alice.call("/api/playlists", {
    method: "POST",
    body: { name: "bad", isAdmin: true },
  });
  assert.equal(res.status, 400, "strict schemas must reject extra keys");
});

await check("rejects an over-long name", async () => {
  const res = await alice.call("/api/playlists", {
    method: "POST",
    body: { name: "x".repeat(500) },
  });
  assert.equal(res.status, 400);
});

await check("rejects a non-uuid playlist id", async () => {
  const res = await alice.call("/api/playlists/not-a-uuid", { method: "DELETE" });
  assert.equal(res.status, 400);
});

await check("rejects a bpm outside the sane range", async () => {
  const res = await alice.call("/api/track-meta", {
    method: "PUT",
    body: { entries: [{ clipKey: "1:aaaaaaaaaaa", bpm: 9000, bpmSource: "tap" }] },
  });
  assert.equal(res.status, 400);
});

await check("rejects a bpm with no source", async () => {
  const res = await alice.call("/api/track-meta", {
    method: "PUT",
    body: { entries: [{ clipKey: "1:aaaaaaaaaaa", bpm: 128 }] },
  });
  assert.equal(
    res.status,
    400,
    "a sourceless reading would bypass the precedence rules",
  );
});

console.log("\nBPM catalogue precedence");

const KEY_A = "2001:ddddddddddd";

async function putMeta(entry) {
  const res = await alice.call("/api/track-meta", {
    method: "PUT",
    body: { entries: [entry] },
  });
  assert.equal(res.status, 200, `write failed: ${res.raw}`);
}

async function readBpm(clipKey) {
  const res = await alice.call("/api/track-meta");
  assert.equal(res.status, 200);
  return res.body.entries.find((e) => e.clipKey === clipKey) ?? null;
}

await check("an automatic reading is stored", async () => {
  await putMeta({ clipKey: KEY_A, bpm: 128, bpmSource: "auto", bpmConfidence: 0.6 });
  const row = await readBpm(KEY_A);
  assert.equal(row?.bpm, 128);
  assert.equal(row?.bpmSource, "auto");
});

await check("a stronger automatic reading replaces a weaker one", async () => {
  await putMeta({ clipKey: KEY_A, bpm: 130, bpmSource: "auto", bpmConfidence: 0.9 });
  const row = await readBpm(KEY_A);
  assert.equal(row?.bpm, 130);
});

await check("a weaker automatic reading does not", async () => {
  await putMeta({ clipKey: KEY_A, bpm: 99, bpmSource: "auto", bpmConfidence: 0.2 });
  const row = await readBpm(KEY_A);
  assert.equal(row?.bpm, 130, "a low-confidence detection overwrote a better one");
});

await check("a tap overrides any detection", async () => {
  await putMeta({ clipKey: KEY_A, bpm: 124, bpmSource: "tap", bpmConfidence: 0.8 });
  const row = await readBpm(KEY_A);
  assert.equal(row?.bpm, 124);
  assert.equal(row?.bpmSource, "tap");
});

await check("a later detection cannot overwrite a tap", async () => {
  await putMeta({ clipKey: KEY_A, bpm: 175, bpmSource: "auto", bpmConfidence: 1 });
  const row = await readBpm(KEY_A);
  assert.equal(row?.bpm, 124, "the detector clobbered a human-tapped value");
  assert.equal(row?.bpmSource, "tap");
});

await check("a manual correction still wins", async () => {
  await putMeta({ clipKey: KEY_A, bpm: 62, bpmSource: "manual", bpmConfidence: 1 });
  const row = await readBpm(KEY_A);
  assert.equal(row?.bpm, 62);
});

await check("another user's catalogue is separate", async () => {
  await putMeta({ clipKey: KEY_A, bpm: 62, bpmSource: "manual", bpmConfidence: 1 });
  const res = await mallory.call("/api/track-meta");
  assert.equal(res.status, 200);
  assert.ok(
    !res.body.entries.some((e) => e.clipKey === KEY_A),
    "BPM catalogue leaked between users",
  );
});

console.log("\ninsights guards");

await check("analysing an empty playlist is refused", async () => {
  const created = await alice.call("/api/playlists", {
    method: "POST",
    body: { name: "Empty" },
  });
  const res = await alice.call("/api/insights", {
    method: "POST",
    body: {
      playlistId: created.body.playlist.id,
      refresh: false,
      seeds: [],
      ownedReleaseIds: [],
      wantlistReleaseIds: [],
    },
  });
  assert.equal(res.status, 400);
  assert.equal(res.body?.error?.code, "empty");
  await alice.call(`/api/playlists/${created.body.playlist.id}`, { method: "DELETE" });
});

await check("seeds for releases outside the playlist are ignored", async () => {
  const res = await alice.call("/api/insights", {
    method: "POST",
    body: {
      playlistId: alicePlaylistId,
      refresh: false,
      // None of these release ids are in the playlist.
      seeds: [
        {
          releaseId: 999999,
          artistIds: [1],
          artistNames: ["Injected"],
          labelIds: [1],
          labelNames: ["Injected"],
          styles: [],
          genres: [],
          country: null,
          year: 2020,
        },
      ],
      ownedReleaseIds: [],
      wantlistReleaseIds: [],
    },
  });
  // With every seed filtered out there is nothing to profile, so the request
  // is refused rather than analysed on attacker-chosen metadata.
  assert.equal(res.status, 409);
  assert.equal(res.body?.error?.code, "no_metadata");
});


console.log("\nplaylist privacy");

await check("playlists are created private by default", async () => {
  const res = await alice.call("/api/playlists", {
    method: "POST",
    body: { name: "Privacy check" },
  });
  assert.equal(res.status, 201);
  assert.equal(
    res.body.playlist.visibility,
    "private",
    "a playlist must never default to anything but private",
  );
  await alice.call(`/api/playlists/${res.body.playlist.id}`, { method: "DELETE" });
});

await check("visibility cannot be set from the client", async () => {
  const res = await alice.call("/api/playlists", {
    method: "POST",
    body: { name: "Sneaky", visibility: "public" },
  });
  assert.equal(
    res.status,
    400,
    "strict schema must reject an attempt to set visibility",
  );
});

await check("visibility cannot be patched from the client", async () => {
  const res = await alice.call(`/api/playlists/${alicePlaylistId}`, {
    method: "PATCH",
    body: { visibility: "unlisted" },
  });
  assert.equal(res.status, 400);
});

await check("there is no public playlist route", async () => {
  // A share endpoint would be the obvious place for a leak. There isn't one.
  for (const path of [
    `/api/playlists/${alicePlaylistId}/public`,
    `/api/playlists/${alicePlaylistId}/share`,
    `/api/public/playlists/${alicePlaylistId}`,
  ]) {
    const response = await fetch(`${BASE}${path}`);
    assert.ok(
      response.status === 404 || response.status === 405,
      `${path} unexpectedly responded ${response.status}`,
    );
  }
});

console.log("\nwantlist writes");

await check("wantlist add requires authentication", async () => {
  const res = await alice.call("/api/wantlist", {
    method: "PUT",
    body: { releaseId: 12345 },
    cookie: "",
  });
  assert.equal(res.status, 401);
});

await check("wantlist add requires a CSRF token", async () => {
  const res = await alice.call("/api/wantlist", {
    method: "PUT",
    body: { releaseId: 12345 },
    csrfToken: null,
  });
  assert.equal(res.status, 403);
});

await check("wantlist rejects a non-numeric release id", async () => {
  const res = await alice.call("/api/wantlist", {
    method: "PUT",
    body: { releaseId: "not-a-number" },
  });
  assert.equal(res.status, 400);
});

await check("wantlist rejects an unknown property", async () => {
  const res = await alice.call("/api/wantlist", {
    method: "PUT",
    body: { releaseId: 123, username: "someone-else" },
  });
  assert.equal(
    res.status,
    400,
    "a client must not be able to name the account it writes to",
  );
});

console.log("\ncollection writes");

await check("collection add requires authentication", async () => {
  const res = await alice.call("/api/collection", {
    method: "POST",
    body: { releaseId: 12345 },
    cookie: "",
  });
  assert.equal(res.status, 401);
});

await check("collection add requires a CSRF token", async () => {
  const res = await alice.call("/api/collection", {
    method: "POST",
    body: { releaseId: 12345 },
    csrfToken: null,
  });
  assert.equal(res.status, 403);
});

await check("collection rejects a non-numeric release id", async () => {
  const res = await alice.call("/api/collection", {
    method: "POST",
    body: { releaseId: "not-a-number" },
  });
  assert.equal(res.status, 400);
});

await check("a client cannot name the account it writes to", async () => {
  const res = await alice.call("/api/collection", {
    method: "POST",
    body: { releaseId: 123, username: "someone-else" },
  });
  assert.equal(
    res.status,
    400,
    "username in the body must be rejected, not honoured",
  );
});

await check("there is no way to remove from a collection", async () => {
  // The promise on the sign-in page is that this app never removes anything.
  // A route that simply does not implement DELETE is the only version of that
  // promise which cannot be broken by a later refactor.
  for (const method of ["DELETE", "PUT", "PATCH"]) {
    const res = await alice.call("/api/collection?releaseId=123", { method });
    assert.ok(
      res.status === 405 || res.status === 404,
      `${method} /api/collection answered ${res.status}`,
    );
  }
});

console.log("\nids on their way into a Discogs address");

/*
 * The first of two locks. A release, artist or label id is the one thing a
 * caller chooses that ends up in the path of a request signed with their
 * Discogs token. Each route's schema lets a positive whole number through and
 * nothing else, and says so with its own 400 — not a 401 or a 502, which
 * would mean the value got as far as Discogs. The second lock is the client
 * itself (lib/discogsPath.ts, scripts/test-discogs-path.mjs), which refuses
 * the same values even if a route ever forgot to.
 *
 * A person of their own, so the limits these routes keep are not spent for
 * the tests around this one.
 */
const prober = actor(`prober_${randomBytes(4).toString("hex")}`);
const refused = (res, what) => {
  assert.equal(res.status, 400, `${what} was answered ${res.status}`);
  assert.equal(res.body?.error?.code, "bad_request", `${what} was refused by something other than the route's own check`);
};
// JSON has no NaN or Infinity; 1e21 arrives as a number that prints as "1e+21".
const BENT_IDS = [1.5, -1, 0, 1e21, "249504", "249504/../../oauth/identity", [249504], { id: 249504 }, null, true];

await check("a wantlist or collection write takes a positive whole number and nothing else", async () => {
  for (const releaseId of BENT_IDS) {
    const shown = JSON.stringify(releaseId);
    refused(await prober.call("/api/wantlist", { method: "PUT", body: { releaseId } }), `PUT /api/wantlist with ${shown}`);
    refused(await prober.call("/api/collection", { method: "POST", body: { releaseId } }), `POST /api/collection with ${shown}`);
  }
});

await check("so does taking a record off the wantlist, and a batch of releases", async () => {
  for (const raw of ["1.5", "-1", "0", "1e21", "249504/../../oauth/identity", "249504%2F..%2F..", "7 OR 1=1", "", "0x10000000000"]) {
    const res = await prober.call(`/api/wantlist?releaseId=${encodeURIComponent(raw)}`, { method: "DELETE" });
    refused(res, `DELETE /api/wantlist?releaseId=${raw}`);
  }
  for (const ids of ["1,2/../3", "1.5", "1e21", "-4", "0", "1,x"]) {
    const res = await prober.call(`/api/discogs/releases?ids=${encodeURIComponent(ids)}`);
    refused(res, `GET /api/discogs/releases?ids=${ids}`);
  }
});

await check("and so does a dig's seed: the record, its artists and its labels", async () => {
  // Three calls: the dig limit is seven a minute.
  for (const seed of [
    { releaseId: 1.5 },
    { releaseId: 1, artistIds: [12, "13/../../oauth/identity"] },
    { releaseId: 1, labelIds: [1e21] },
  ]) {
    refused(await prober.call("/api/dig", { method: "POST", body: { seed } }), `POST /api/dig with seed ${JSON.stringify(seed)}`);
  }
});

console.log("\ndiscogs search");

await check("search requires authentication", async () => {
  const res = await alice.call("/api/discogs/search?q=peacefrog", { cookie: "" });
  assert.equal(res.status, 401);
});

await check("search refuses an empty query", async () => {
  const res = await alice.call("/api/discogs/search");
  assert.equal(res.status, 400);
});

await check("search refuses a one-character query", async () => {
  // Two characters minimum: a single letter matches most of Discogs and
  // spends a request from a 60/minute budget shared with collection sync.
  const res = await alice.call("/api/discogs/search?q=a");
  assert.equal(res.status, 400);
});

await check("search rejects an unknown parameter", async () => {
  const res = await alice.call("/api/discogs/search?q=peacefrog&type=artist");
  assert.equal(
    res.status,
    400,
    "only whitelisted keys may reach the upstream query string",
  );
});

await check("the folder list needs a session, and takes no parameters from the caller", async () => {
  const anon = await alice.call("/api/discogs/folders", { cookie: "" });
  assert.equal(anon.status, 401);
  assert.equal(anon.body?.error?.code, "unauthenticated");
  // Signed in: the username is the session's, whatever the query says, so the
  // request gets past our own checks and is put to Discogs. What comes back
  // then is Discogs' to decide — in CI it refuses this suite's placeholder
  // token (our 401 "discogs_unauthorized"); on a machine with no route to it
  // the call just fails — so the status is not pinned. What is: *we* neither
  // turned the session away nor called the query a bad request.
  const res = await alice.call("/api/discogs/folders?username=someone-else");
  assert.notEqual(res.status, 400);
  assert.ok(
    !["unauthenticated", "session_revoked"].includes(res.body?.error?.code),
    `our own session check refused a live session: ${res.raw}`,
  );
});

await check("search takes the artist field on its own, with the same floor as q", async () => {
  // Accepted: not a 400. What comes back then depends on Discogs, which this
  // suite never reaches, so only the validation is pinned here.
  const ok = await alice.call("/api/discogs/search?artist=Larry+Heard");
  assert.notEqual(ok.status, 400, "artist= is a valid search on its own");
  const short = await alice.call("/api/discogs/search?artist=L");
  assert.equal(short.status, 400, "one letter is not an artist search");
});

console.log("\ndig endpoint");

await check("dig requires authentication", async () => {
  const res = await alice.call("/api/dig", {
    method: "POST",
    body: { seed: { releaseId: 1 } },
    cookie: "",
  });
  assert.equal(res.status, 401);
});

await check("dig requires a CSRF token", async () => {
  const res = await alice.call("/api/dig", {
    method: "POST",
    body: { seed: { releaseId: 1 } },
    csrfToken: null,
  });
  assert.equal(res.status, 403);
});

await check("dig rejects an oversized exclude list", async () => {
  const res = await alice.call("/api/dig", {
    method: "POST",
    body: {
      seed: { releaseId: 1 },
      excludeReleaseIds: Array.from({ length: 20_001 }, (_, i) => i + 1),
    },
  });
  assert.equal(res.status, 400);
});

await check("dig rejects an unknown property", async () => {
  const res = await alice.call("/api/dig", {
    method: "POST",
    body: { seed: { releaseId: 1 }, username: "someone-else" },
  });
  assert.equal(res.status, 400);
});

// Three calls, not more: the dig limit is 7 a minute and counts these.
await check("dig rejects a page outside 1–20 or not an integer", async () => {
  for (const page of [0, 21, "2"]) {
    const res = await alice.call("/api/dig", {
      method: "POST",
      body: { seed: { releaseId: 1 }, page },
    });
    assert.equal(res.status, 400, `page ${JSON.stringify(page)}`);
  }
});


console.log("\ndeck preferences");

await check("defaults to the Technics ±8", async () => {
  const res = await alice.call("/api/prefs");
  assert.equal(res.status, 200);
  assert.equal(res.body.pitchPercent, 8);
});

await check("can be changed to a wide range", async () => {
  const res = await alice.call("/api/prefs", {
    method: "PATCH",
    body: { pitchPercent: 16 },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.pitchPercent, 16);

  const after = await alice.call("/api/prefs");
  assert.equal(after.body.pitchPercent, 16, "did not persist");
});

await check("rejects a nonsense pitch range", async () => {
  for (const value of [0, -8, 500, 1.5, "eight"]) {
    const res = await alice.call("/api/prefs", {
      method: "PATCH",
      body: { pitchPercent: value },
    });
    assert.equal(res.status, 400, `accepted ${JSON.stringify(value)}`);
  }
});

await check("requires a CSRF token to change", async () => {
  const res = await alice.call("/api/prefs", {
    method: "PATCH",
    body: { pitchPercent: 10 },
    csrfToken: null,
  });
  assert.equal(res.status, 403);
});

await check("is per user, not global", async () => {
  const res = await mallory.call("/api/prefs");
  assert.equal(res.status, 200);
  assert.equal(
    res.body.pitchPercent,
    8,
    "another user inherited someone else's deck setting",
  );
});


console.log("\nsession revocation");

// A dedicated account so revoking does not disturb the other suites.
const revoker = actor(`revoke_${randomBytes(4).toString("hex")}`);

await check("a fresh session works", async () => {
  const res = await revoker.call("/api/playlists");
  assert.equal(res.status, 200);
});

await check("a session claiming a future version is refused", async () => {
  const impostor = actor(revoker.username, 99);
  const res = await impostor.call("/api/playlists", { cookie: impostor.cookie });
  assert.equal(res.status, 401);
  assert.equal(res.body?.error?.code, "session_revoked");
});

await check("revoke requires a CSRF token", async () => {
  const res = await revoker.call("/api/auth/revoke", {
    method: "POST",
    csrfToken: null,
  });
  assert.equal(res.status, 403);
});

await check("revoke requires authentication", async () => {
  const res = await revoker.call("/api/auth/revoke", {
    method: "POST",
    cookie: "",
  });
  assert.equal(res.status, 401);
});

let bumpedVersion = null;

await check("signing out everywhere bumps the version", async () => {
  const res = await revoker.call("/api/auth/revoke", { method: "POST" });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.ok(res.body.sessionVersion > 1, "version did not advance");
  bumpedVersion = res.body.sessionVersion;
});

await check("...and the cookie that did it is now dead", async () => {
  const res = await revoker.call("/api/playlists");
  assert.equal(res.status, 401);
  assert.equal(res.body?.error?.code, "session_revoked");
});

await check("...as is a cookie held on another device", async () => {
  // Same account, same original version — the "phone left in a bag" case.
  const otherDevice = actor(revoker.username, 1);
  const res = await otherDevice.call("/api/playlists", {
    cookie: otherDevice.cookie,
  });
  assert.equal(res.status, 401);
  assert.equal(res.body?.error?.code, "session_revoked");
});

await check("the session probe says a revoked session is signed out", async () => {
  const dead = actor(revoker.username, 1);
  const res = await dead.call("/api/auth/me", { cookie: dead.cookie });
  assert.equal(res.status, 200);
  assert.equal(res.body?.authenticated, false);
});

await check("every route rejects a revoked session, not just playlists", async () => {
  const dead = actor(revoker.username, 1);
  const routes = [
    ["/api/playlists", "GET", undefined],
    ["/api/track-meta", "GET", undefined],
    ["/api/prefs", "GET", undefined],
    ["/api/prefs", "PATCH", { pitchPercent: 10 }],
    ["/api/wantlist", "PUT", { releaseId: 1 }],
    ["/api/dig", "POST", { seed: { releaseId: 1 } }],
    // These two spend the Discogs token sealed in the cookie, and used to
    // check only that the cookie decrypted — not that it was still current.
    ["/api/discogs/collection", "GET", undefined],
    ["/api/discogs/releases?ids=1", "GET", undefined],
    ["/api/discogs/folders", "GET", undefined],
    // The admin surface sits behind the same check before it asks who you are.
    ["/api/admin/invites", "GET", undefined],
    ["/api/admin/invites", "POST", { hours: 1 }],
    ["/api/admin/encryption", "GET", undefined],
    ["/api/admin/encryption", "POST", { action: "seal-older" }],
  ];
  for (const [path, method, body] of routes) {
    const res = await dead.call(path, { method, body, cookie: dead.cookie });
    assert.equal(res.status, 401, `${method} ${path} allowed a revoked session`);
    assert.equal(res.body?.error?.code, "session_revoked", `${method} ${path}`);
  }
});

await check("a session issued after the bump works again", async () => {
  const reissued = actor(revoker.username, bumpedVersion);
  const res = await reissued.call("/api/playlists", { cookie: reissued.cookie });
  assert.equal(res.status, 200, "signing back in should work immediately");
});

await check("revoking is per account, not global", async () => {
  const res = await alice.call("/api/playlists");
  assert.equal(
    res.status,
    200,
    "another user was signed out by someone else's revoke",
  );
});

await check("the revoked user's data survived", async () => {
  const reissued = actor(revoker.username, bumpedVersion);
  const prefs = await reissued.call("/api/prefs", { cookie: reissued.cookie });
  assert.equal(prefs.status, 200);
  assert.ok(
    typeof prefs.body.pitchPercent === "number",
    "revocation should kill sessions, not data",
  );
});

console.log("\nyour tags");

{
  // Fresh accounts: nothing earlier in the run can make these pass by accident.
  const tagger = actor(`tagger_${randomBytes(4).toString("hex")}`);
  const partner = actor(`partner_${randomBytes(4).toString("hex")}`);
  for (const a of [tagger, partner]) await a.call("/api/playlists");

  const KEY = "2002:t.B1";
  const CLIP = "2003:ggggggggggg";
  const putTags = (who, clipKey, tags, extra = {}) =>
    who.call("/api/track-tags", { method: "PUT", body: { clipKey, tags }, ...extra });
  const tagsOf = async (who, clipKey) => {
    const res = await who.call("/api/track-tags");
    assert.equal(res.status, 200);
    return res.body.entries.find((e) => e.clipKey === clipKey)?.tags ?? [];
  };

  await check("tags need a session, and the CSRF token to change", async () => {
    assert.equal((await tagger.call("/api/track-tags", { cookie: "" })).status, 401);
    assert.equal((await putTags(tagger, KEY, ["deep"], { cookie: "" })).status, 401);
    assert.equal((await putTags(tagger, KEY, ["deep"], { csrfToken: null })).status, 403);
    assert.equal((await putTags(tagger, KEY, ["deep"], { csrfToken: "wrong" })).status, 403);
    assert.deepEqual(await tagsOf(tagger, KEY), [], "a refused write wrote nothing");
  });

  await check("a track's tags are stored in one form, whatever was typed", async () => {
    const res = await putTags(tagger, KEY, ["  #Deep ", "OPENING", "deep", "dee\u200Bp", "\u202Eclosing"]);
    assert.equal(res.status, 200, res.raw);
    assert.deepEqual(res.body, { clipKey: KEY, tags: ["closing", "deep", "opening"] });
    assert.deepEqual(await tagsOf(tagger, KEY), ["closing", "deep", "opening"]);
  });

  await check("a save is the whole set: it replaces, and an empty one clears", async () => {
    assert.deepEqual((await putTags(tagger, KEY, ["deep", "peak time"])).body.tags, ["deep", "peak time"]);
    assert.deepEqual(await tagsOf(tagger, KEY), ["deep", "peak time"]);
    assert.deepEqual((await putTags(tagger, KEY, [])).body.tags, []);
    const res = await tagger.call("/api/track-tags");
    assert.ok(!res.body.entries.some((e) => e.clipKey === KEY), "a cleared track is gone from the list");
  });

  await check("bad tags are refused whole, and nothing changes", async () => {
    assert.equal((await putTags(tagger, KEY, ["keep"])).status, 200);
    const refusals = [
      ["x".repeat(33)],
      ["fine", "   "],
      ["#"],
      Array.from({ length: 13 }, (_, i) => `t${i}`),
      [42],
      "deep",
    ];
    for (const tags of refusals) {
      const res = await putTags(tagger, KEY, tags);
      assert.equal(res.status, 400, `${JSON.stringify(tags).slice(0, 40)} → ${res.status}`);
    }
    for (const body of [
      { clipKey: "not-a-key", tags: [] },
      { clipKey: KEY, tags: [], userId: "someone-else" },
      { clipKey: KEY },
    ]) {
      const res = await tagger.call("/api/track-tags", { method: "PUT", body });
      assert.equal(res.status, 400, JSON.stringify(body));
    }
    assert.deepEqual(await tagsOf(tagger, KEY), ["keep"]);
  });

  await check("someone else's tags are invisible, and theirs never touch yours", async () => {
    const secret = `secret-${randomBytes(3).toString("hex")}`;
    assert.equal((await putTags(tagger, KEY, [secret])).status, 200);
    const theirs = await partner.call("/api/track-tags");
    assert.equal(theirs.status, 200);
    assert.ok(!theirs.raw.includes(secret), "tags leaked between accounts");
    // The same track, tagged by them, and then cleared by them: yours stay.
    assert.equal((await putTags(partner, KEY, ["theirs"])).status, 200);
    assert.deepEqual(await tagsOf(tagger, KEY), [secret]);
    assert.equal((await putTags(partner, KEY, [])).status, 200);
    assert.deepEqual(await tagsOf(tagger, KEY), [secret]);
  });

  await check("tags never travel with a playlist, a collaborator's view or a share link", async () => {
    const secret = `private-${randomBytes(3).toString("hex")}`;
    assert.equal((await putTags(tagger, CLIP, [secret])).status, 200);

    const created = await tagger.call("/api/playlists", {
      method: "POST",
      body: { name: "Tagged set", entries: [clip(2003, "ggggggggggg")] },
    });
    assert.equal(created.status, 201);
    const id = created.body.playlist.id;
    assert.ok(!created.raw.includes(secret));
    assert.ok(!(await tagger.call(`/api/playlists/${id}`)).raw.includes(secret));
    assert.ok(!(await tagger.call("/api/playlists")).raw.includes(secret));

    // A collaborator on the same set.
    const link = await tagger.call(`/api/playlists/${id}/collab`, { method: "POST", body: { on: true } });
    const token = new URL(link.body.url).pathname.split("/")[2];
    assert.equal((await partner.call(`/api/join/${token}`, { method: "POST" })).status, 200);
    const seen = await partner.call(`/api/playlists/${id}`);
    assert.equal(seen.status, 200);
    assert.ok(!seen.raw.includes(secret), "a collaborator saw your tags");
    assert.ok(!(await partner.call("/api/track-tags")).raw.includes(secret));

    // And the public share link.
    const share = await tagger.call(`/api/playlists/${id}/share`, { method: "POST", body: { shared: true } });
    const shareToken = share.body.shareUrl.split("/s/").pop();
    const shared = await fetch(`${BASE}/api/shared/${shareToken}`);
    assert.equal(shared.status, 200);
    assert.ok(!(await shared.text()).includes(secret), "a share link carried your tags");
  });

  await check("the playlist API won't take tags in an entry, even if a client sends them", async () => {
    const res = await tagger.call("/api/playlists", {
      method: "POST",
      body: { name: "Smuggled", entries: [{ ...clip(2004, "hhhhhhhhhhh"), tags: ["deep"] }] },
    });
    assert.equal(res.status, 400);
  });

  const putMany = (who, entries, extra = {}) =>
    who.call("/api/track-tags", { method: "PUT", body: { entries }, ...extra });

  await check("a selection's tags save in one request, each track's whole set", async () => {
    const keys = ["2101:t.A1", "2102:t.A1", "2103:ggggggggggg"];
    assert.equal((await putTags(tagger, keys[0], ["warm"])).status, 200);
    const res = await putMany(tagger, [
      { clipKey: keys[0], tags: ["warm", "#Opening"] },
      { clipKey: keys[1], tags: ["OPENING"] },
      { clipKey: keys[2], tags: ["opening", "dee\u200Bp"] },
    ]);
    assert.equal(res.status, 200, res.raw);
    assert.deepEqual(res.body.entries, [
      { clipKey: keys[0], tags: ["opening", "warm"] },
      { clipKey: keys[1], tags: ["opening"] },
      { clipKey: keys[2], tags: ["deep", "opening"] },
    ]);
    assert.deepEqual(await tagsOf(tagger, keys[2]), ["deep", "opening"]);
    // An empty set in a batch clears that track, the same as on its own.
    assert.deepEqual((await putMany(tagger, [{ clipKey: keys[1], tags: [] }, { clipKey: keys[0], tags: ["warm"] }])).body.entries, [
      { clipKey: keys[1], tags: [] },
      { clipKey: keys[0], tags: ["warm"] },
    ]);
  });

  await check("a batch is all or nothing, bounded, and needs the same session and CSRF", async () => {
    const before = await tagsOf(tagger, "2101:t.A1");
    const refusals = [
      [{ clipKey: "2101:t.A1", tags: ["fine"] }, { clipKey: "2102:t.A1", tags: ["x".repeat(33)] }],
      [{ clipKey: "2101:t.A1", tags: ["a"] }, { clipKey: "2101:t.A1", tags: ["b"] }],
      [{ clipKey: "2101:t.A1", tags: ["fine"] }, { clipKey: "../etc", tags: [] }],
      [],
      Array.from({ length: 201 }, (_, i) => ({ clipKey: `${3000 + i}:t.A1`, tags: ["many"] })),
    ];
    for (const entries of refusals) {
      const res = await putMany(tagger, entries);
      assert.equal(res.status, 400, `${JSON.stringify(entries).slice(0, 60)} → ${res.status}`);
    }
    assert.deepEqual(await tagsOf(tagger, "2101:t.A1"), before, "a refused batch changed nothing");
    assert.equal((await putMany(tagger, [{ clipKey: "2101:t.A1", tags: ["x"] }, { clipKey: "2102:t.A1", tags: ["y"] }], { cookie: "" })).status, 401);
    assert.equal((await putMany(tagger, [{ clipKey: "2101:t.A1", tags: ["x"] }, { clipKey: "2102:t.A1", tags: ["y"] }], { csrfToken: null })).status, 403);
    assert.equal((await tagger.call("/api/track-tags", { method: "PUT", body: { entries: [{ clipKey: "2101:t.A1", tags: [] }], userId: "x" } })).status, 400);
    const full = await putMany(tagger, Array.from({ length: 200 }, (_, i) => ({ clipKey: `${4000 + i}:t.A1`, tags: ["batch"] })));
    assert.equal(full.status, 200, "200 tracks is one request's worth");
    assert.equal(full.body.entries.length, 200);
    assert.equal((await putMany(tagger, full.body.entries.map((e) => ({ clipKey: e.clipKey, tags: [] })))).status, 200);
  });

  await check("a batch touches only your own tags", async () => {
    const secret = `mine-${randomBytes(3).toString("hex")}`;
    assert.equal((await putTags(tagger, "2201:t.A1", [secret])).status, 200);
    assert.equal((await putMany(partner, [{ clipKey: "2201:t.A1", tags: [] }, { clipKey: "2202:t.A1", tags: ["theirs"] }])).status, 200);
    assert.deepEqual(await tagsOf(tagger, "2201:t.A1"), [secret], "their batch clear left yours alone");
    assert.ok(!(await partner.call("/api/track-tags")).raw.includes(secret));
  });

  const sql = await db();
  if (!sql) {
    console.log("  skip the per-account tag ceiling (no local DATABASE_URL)");
  } else {
    await check("an account can hold 20,000 tags, and not one more", async () => {
      const user = await sql.query(`SELECT id FROM users WHERE username_key = $1`, [
        tagger.username.toLowerCase(),
      ]);
      const userId = user.rows[0].id;
      const before = Number(
        (await sql.query(`SELECT count(*) AS n FROM track_tags WHERE user_id = $1`, [userId])).rows[0].n,
      );
      // Fill to one short of the ceiling, straight into the table.
      await sql.query(
        `INSERT INTO track_tags (user_id, clip_key, tag)
         SELECT $1, (9000000 + g)::text || ':t.A1', 'bulk'
           FROM generate_series(1, $2::int) AS g`,
        [userId, 20_000 - before - 1],
      );
      try {
        const two = await putTags(tagger, "8000001:t.A1", ["a", "b"]);
        assert.equal(two.status, 409, two.raw);
        assert.equal(two.body.error.code, "tag_limit");
        assert.deepEqual(await tagsOf(tagger, "8000001:t.A1"), [], "a refused save wrote nothing");
        assert.equal((await putTags(tagger, "8000001:t.A1", ["a"])).status, 200, "the last one fits");
        assert.equal((await putTags(tagger, "8000002:t.A1", ["c"])).status, 409);
        // Replacing a track's tags with as many isn't growth.
        assert.equal((await putTags(tagger, "8000001:t.A1", ["z"])).status, 200);
        // A batch is counted whole: one that would pass the ceiling writes nothing.
        const over = await putMany(tagger, [
          { clipKey: "8000001:t.A1", tags: ["z"] },
          { clipKey: "8000003:t.A1", tags: ["d"] },
        ]);
        assert.equal(over.status, 409, over.raw);
        assert.deepEqual(await tagsOf(tagger, "8000003:t.A1"), []);
        // Swapping tags between tracks in one batch is no growth either.
        assert.equal((await putMany(tagger, [
          { clipKey: "8000001:t.A1", tags: [] },
          { clipKey: "8000003:t.A1", tags: ["d"] },
        ])).status, 200);
      } finally {
        await sql.query(`DELETE FROM track_tags WHERE user_id = $1 AND tag = 'bulk'`, [userId]);
      }
    });
  }
}

console.log("\ncleanup");

await check("delete removes the playlist", async () => {
  const res = await alice.call(`/api/playlists/${alicePlaylistId}`, {
    method: "DELETE",
  });
  assert.equal(res.status, 200);
  const after = await alice.call(`/api/playlists/${alicePlaylistId}`);
  assert.equal(after.status, 404);
});


console.log("\nrate-limit isolation");

await check("one route's limit does not consume another's", async () => {
  /*
   * Buckets are keyed by the caller id string alone, so two routes passing the
   * same identifier shared one counter — and the smallest limit any of them
   * declared became the effective limit for all. A minute of legitimate BPM
   * writes (120/min) would exhaust the 20/min allowed for share links and lock
   * the user out of a feature they had not touched.
   *
   * Spend well past the share route's allowance on track-meta writes, then
   * check the share route still answers.
   */
  const spender = actor(`spender_${randomBytes(4).toString("hex")}`);

  const created = await spender.call("/api/playlists", {
    method: "POST",
    body: { name: "Budget", entries: [clip(4001, "eeeeeeeeeee")] },
  });
  assert.equal(created.status, 201);

  for (let i = 0; i < 30; i += 1) {
    const res = await spender.call("/api/track-meta", {
      method: "PUT",
      body: {
        entries: [
          { clipKey: `500${i}:fffffffffff`, bpm: 120 + i, bpmSource: "auto", bpmConfidence: 0.8 },
        ],
      },
    });
    assert.equal(res.status, 200, `track-meta write ${i} was refused`);
  }

  const share = await spender.call(`/api/playlists/${created.body.playlist.id}/share`, {
    method: "POST",
    body: { shared: true },
  });
  assert.equal(share.status, 200, "share was rate-limited by another route's traffic");
});

console.log("\nshare links");

let shareUrl = null;
let shareToken = null;
let sharedPlaylistId = null;

await check("a new playlist is not shared", async () => {
  const res = await alice.call("/api/playlists", {
    method: "POST",
    body: { name: "B2B set", entries: [clip(2001, "ccccccccccc")] },
  });
  assert.equal(res.status, 201);
  sharedPlaylistId = res.body.playlist.id;
  // The token must never appear in any playlist response body. A list call
  // that returned tokens would leak every share link in one response.
  assert.ok(!JSON.stringify(res.body).includes("share_token"));
  assert.ok(!JSON.stringify(res.body).includes("shareToken"));
});

await check("a list response never carries a share token", async () => {
  const res = await alice.call("/api/playlists");
  assert.equal(res.status, 200);
  const body = JSON.stringify(res.body);
  assert.ok(!body.includes("shareToken"));
  assert.ok(!body.includes("share_token"));
});

await check("the owner can mint a share link", async () => {
  const res = await alice.call(`/api/playlists/${sharedPlaylistId}/share`, {
    method: "POST",
    body: { shared: true },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.shared, true);
  assert.ok(typeof res.body.shareUrl === "string");
  shareUrl = res.body.shareUrl;
  shareToken = shareUrl.split("/s/").pop();
  // 32 bytes, base64url.
  assert.equal(shareToken.length, 43);
  assert.match(shareToken, /^[A-Za-z0-9_-]{43}$/);
});

await check("the link reads without any session at all", async () => {
  const res = await fetch(`${BASE}/api/shared/${shareToken}`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.playlist.name, "B2B set");
  assert.equal(body.playlist.items.length, 1);
});

await check("a shared response leaks nothing about its owner", async () => {
  const res = await fetch(`${BASE}/api/shared/${shareToken}`);
  const body = JSON.stringify(await res.json());
  // No user id, no username, no playlist id, no token echoed back.
  assert.ok(!body.includes(alice.username), "username leaked");
  assert.ok(!body.includes(sharedPlaylistId), "playlist id leaked");
  assert.ok(!body.toLowerCase().includes("user_id"), "user_id leaked");
  assert.ok(!body.includes(shareToken), "token echoed");
});

await check("minting again issues a different token", async () => {
  const res = await alice.call(`/api/playlists/${sharedPlaylistId}/share`, {
    method: "POST",
    body: { shared: true },
  });
  assert.equal(res.status, 200);
  assert.notEqual(res.body.shareUrl, shareUrl, "token was reused");
  // And the previous one must be dead, not merely superseded.
  const old = await fetch(`${BASE}/api/shared/${shareToken}`);
  assert.equal(old.status, 404);
  shareUrl = res.body.shareUrl;
  shareToken = shareUrl.split("/s/").pop();
});

await check("a stranger cannot share someone else's playlist", async () => {
  const res = await mallory.call(`/api/playlists/${sharedPlaylistId}/share`, {
    method: "POST",
    body: { shared: true },
  });
  // 404, not 403: the response must not confirm the id exists.
  assert.equal(res.status, 404);
});

await check("a stranger cannot revoke someone else's link", async () => {
  const res = await mallory.call(`/api/playlists/${sharedPlaylistId}/share`, {
    method: "POST",
    body: { shared: false },
  });
  assert.equal(res.status, 404);
  // And the link still works, because that call must have changed nothing.
  const still = await fetch(`${BASE}/api/shared/${shareToken}`);
  assert.equal(still.status, 200);
});

await check("sharing requires a CSRF token like every other write", async () => {
  const res = await alice.call(`/api/playlists/${sharedPlaylistId}/share`, {
    method: "POST",
    body: { shared: true },
    csrfToken: "wrong-token",
  });
  assert.equal(res.status, 403);
});

await check("an unknown token is 404", async () => {
  const fake = "a".repeat(43);
  const res = await fetch(`${BASE}/api/shared/${fake}`);
  assert.equal(res.status, 404);
});

for (const [label, bad] of [
  ["too short", "abc"],
  ["too long", "a".repeat(60)],
  ["path traversal", "..%2f..%2fapi%2fplaylists"],
  ["sql-ish", "%27%20OR%20%271%27%3D%271"],
]) {
  await check(`a ${label} token is 404, not an error`, async () => {
    const res = await fetch(`${BASE}/api/shared/${bad}`);
    assert.equal(res.status, 404);
  });
}

await check("the shared route refuses writes", async () => {
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const res = await fetch(`${BASE}/api/shared/${shareToken}`, { method });
    assert.ok(res.status === 405 || res.status === 404, `${method} gave ${res.status}`);
  }
});

await check("the public page renders and refuses indexing", async () => {
  const res = await fetch(`${BASE}/s/${shareToken}`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes("B2B set"));
  // A share link is private-by-obscurity; indexing one makes it public.
  assert.match(res.headers.get("x-robots-tag") ?? html, /noindex/i);
});

/** One <meta> tag's content, by property or name, as the page sent it. */
const metaOf = (html, key) => {
  const tag = html.match(new RegExp(`<meta[^>]*(?:property|name)="${key}"[^>]*>`, "i"))?.[0] ?? null;
  return tag ? (tag.match(/content="([^"]*)"/i)?.[1] ?? null) : null;
};

await check("a pasted link gets a card: the set's name and count, at the configured address", async () => {
  const html = await (await fetch(`${BASE}/s/${shareToken}`)).text();
  assert.equal(metaOf(html, "og:title"), "B2B set");
  assert.equal(metaOf(html, "og:site_name"), "Gemtopia");
  assert.match(metaOf(html, "og:description") ?? "", /^1 track, /);
  // The same address the owner was handed, which is built from APP_ORIGIN.
  assert.equal(metaOf(html, "og:url"), shareUrl);
  const image = new URL(metaOf(html, "og:image"));
  assert.equal(image.origin, new URL(shareUrl).origin);
  assert.equal(image.pathname, "/og-set.png");
  // noindex stays. nofollow would cancel the credit Discogs' terms ask its links to pass.
  const robots = metaOf(html, "robots") ?? "";
  assert.match(robots, /noindex/);
  assert.ok(!/nofollow/.test(robots), `robots is "${robots}"`);
});

await check("the card says nothing about who made the set or what is in it", async () => {
  const html = await (await fetch(`${BASE}/s/${shareToken}`)).text();
  const card = ["og:title", "og:description", "og:site_name", "og:url", "og:image", "description"].map((k) => metaOf(html, k) ?? "").join(" | ");
  assert.ok(!card.includes(alice.username), "the owner is on the card");
  assert.ok(!card.includes(sharedPlaylistId), "the playlist id is on the card");
  // The set holds one clip; neither its key nor its release is on the card.
  assert.ok(!card.includes("ccccccccccc") && !card.includes("2001"), `a track is on the card: ${card}`);
  // And the page as a whole still names no owner.
  assert.ok(!html.includes(alice.username), "the page names its owner");
});

await check("the card's picture is a public file of the size chats ask for", async () => {
  const html = await (await fetch(`${BASE}/s/${shareToken}`)).text();
  const res = await fetch(new URL(new URL(metaOf(html, "og:image")).pathname, BASE));
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /^image\/png/);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.ok(bytes.length < 600_000, `${bytes.length} bytes: WhatsApp wants under 600 KB`);
  assert.equal(bytes.subarray(1, 4).toString("latin1"), "PNG");
  assert.equal(bytes.readUInt32BE(16), 1200);
  assert.equal(bytes.readUInt32BE(20), 630);
});

await check("the card's address never comes from the request", async () => {
  // Whatever Host a caller claims, and whatever a proxy header says, the card
  // points at APP_ORIGIN. Otherwise anyone could mint a Gemtopia-looking card
  // for their own site by asking for this page under another name.
  const target = new URL(`${BASE}/s/${shareToken}`);
  const spoofed = await new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: target.hostname, port: target.port, path: target.pathname, method: "GET", headers: { Host: "evil.example", "X-Forwarded-Host": "evil.example" } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
  assert.ok(!spoofed.body.includes("evil.example"), "a claimed host reached the page");
  if (spoofed.status === 200) assert.equal(metaOf(spoofed.body, "og:url"), shareUrl);
});

await check("a set's name cannot break out of its card, or steer the text around it", async () => {
  const rlo = String.fromCodePoint(0x202e);
  const name = `</title><script>alert(1)</script>"${rlo}x`;
  const made = await alice.call("/api/playlists", { method: "POST", body: { name, entries: [clip(2002, "ddddddddddd")] } });
  assert.equal(made.status, 201);
  const link = await alice.call(`/api/playlists/${made.body.playlist.id}/share`, { method: "POST", body: { shared: true } });
  assert.equal(link.status, 200);
  const html = await (await fetch(link.body.shareUrl.replace(/^https?:\/\/[^/]+/, BASE))).text();
  assert.ok(!html.includes("<script>alert(1)</script>"), "the name arrived as markup");
  const title = metaOf(html, "og:title") ?? "";
  assert.ok(title.includes("alert(1)"), `the card lost the name: ${title}`);
  assert.ok(!title.includes(rlo), "a direction override is on the card");
  await alice.call(`/api/playlists/${made.body.playlist.id}`, { method: "DELETE" });
});

await check("revoking kills the link permanently", async () => {
  const off = await alice.call(`/api/playlists/${sharedPlaylistId}/share`, {
    method: "POST",
    body: { shared: false },
  });
  assert.equal(off.status, 200);
  assert.equal(off.body.shared, false);
  assert.equal(off.body.shareUrl, null);

  const api = await fetch(`${BASE}/api/shared/${shareToken}`);
  assert.equal(api.status, 404);

  const page = await fetch(`${BASE}/s/${shareToken}`);
  assert.equal(page.status, 404);
});

await check("a dead link's page is the generic card: no name, no address", async () => {
  const html = await (await fetch(`${BASE}/s/${shareToken}`)).text();
  assert.ok(!html.includes("B2B set"), "a revoked set is still named");
  assert.equal(metaOf(html, "og:url"), null);
  const title = metaOf(html, "og:title");
  assert.ok(title === null || title === "A set on Gemtopia", `og:title is "${title}"`);
});

console.log("\nBPM re-read");

await check("a reading can be deleted, and only by its owner", async () => {
  const key = "3001:ddddddddddd";
  const saved = await alice.call("/api/track-meta", {
    method: "PUT",
    body: { entries: [{ clipKey: key, bpm: 128, bpmSource: "auto", bpmConfidence: 0.9 }] },
  });
  assert.equal(saved.status, 200);

  // Mallory deleting Alice's key must report nothing removed and change nothing.
  const theirs = await mallory.call("/api/track-meta", {
    method: "DELETE",
    body: { clipKey: key },
  });
  assert.equal(theirs.status, 200);
  assert.equal(theirs.body.removed, false);

  const stillThere = await alice.call("/api/track-meta");
  assert.ok(stillThere.body.entries.some((e) => e.clipKey === key));

  const mine = await alice.call("/api/track-meta", {
    method: "DELETE",
    body: { clipKey: key },
  });
  assert.equal(mine.status, 200);
  assert.equal(mine.body.removed, true);

  const gone = await alice.call("/api/track-meta");
  assert.ok(!gone.body.entries.some((e) => e.clipKey === key));
});

await check("a malformed clip key is rejected", async () => {
  const res = await alice.call("/api/track-meta", {
    method: "DELETE",
    body: { clipKey: "not-a-clip-key" },
  });
  assert.equal(res.status, 400);
});

await check("deleting needs CSRF", async () => {
  const res = await alice.call("/api/track-meta", {
    method: "DELETE",
    body: { clipKey: "3001:ddddddddddd" },
    csrfToken: "wrong",
  });
  assert.equal(res.status, 403);
});

console.log("\nrecord-only tracks");

{
  const dj = actor(`dj_${randomBytes(4).toString("hex")}`);
  await dj.call("/api/playlists");
  const rec = (releaseId, pos, title) => ({
    clipKey: `${releaseId}:t.${pos}`,
    releaseId,
    videoId: null,
    title,
    artist: "Test Artist",
    releaseTitle: "Test EP",
    year: 1996,
  });
  let setId = null;

  await check("a record-only track goes in a playlist next to clips", async () => {
    const res = await dj.call("/api/playlists", {
      method: "POST",
      body: { name: "From the shelf", entries: [clip(6001, "ggggggggggg"), rec(6002, "B2", "Home")] },
    });
    assert.equal(res.status, 201, res.raw);
    setId = res.body.playlist.id;
    const [a, b] = res.body.playlist.entries;
    assert.equal(a.videoId, "ggggggggggg");
    assert.equal(b.clipKey, "6002:t.B2");
    assert.equal(b.videoId, null);
  });

  await check("the key and the video must agree, both ways", async () => {
    const bad = [
      { ...rec(6002, "B2", "Home"), videoId: "ggggggggggg" },
      { ...clip(6001, "ggggggggggg"), videoId: null },
      { ...clip(6001, "ggggggggggg"), videoId: "hhhhhhhhhhh" },
      { ...rec(6002, "B2", "Home"), clipKey: "6002:t.B 2" },
      { ...rec(6002, "B2", "Home"), clipKey: "6002:silent" },
      { ...rec(6002, "B2", "Home"), clipKey: "6002:t.ABCDEFGHIJKLMNOPQ" },
    ];
    for (const entry of bad) {
      const res = await dj.call(`/api/playlists/${setId}`, {
        method: "PATCH",
        body: { entries: [entry] },
      });
      assert.equal(res.status, 400, JSON.stringify(entry));
    }
    assert.equal((await dj.call(`/api/playlists/${setId}`)).body.playlist.entries.length, 2);
  });

  await check("a BPM can be logged for a record-only track", async () => {
    const put = await dj.call("/api/track-meta", {
      method: "PUT",
      body: { entries: [{ clipKey: "6002:t.B2", bpm: 122.5, bpmSource: "tap" }] },
    });
    assert.equal(put.status, 200, put.raw);
    const got = (await dj.call("/api/track-meta")).body.entries.find((e) => e.clipKey === "6002:t.B2");
    assert.equal(Number(got.bpm), 122.5);
  });

  await check("a share link lists it, and its player only gets the clip", async () => {
    const share = await dj.call(`/api/playlists/${setId}/share`, { method: "POST", body: { shared: true } });
    assert.equal(share.status, 200);
    const token = share.body.shareUrl.split("/s/").pop();
    const api = await (await fetch(`${BASE}/api/shared/${token}`)).json();
    assert.equal(api.playlist.items.length, 2);
    assert.equal(api.playlist.items[1].videoId, null);
    const page = await fetch(`${BASE}/s/${token}`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes("record only"), "the record-only row is marked");
    assert.ok(html.includes("Home"));
  });
}

console.log("\ncollaborative playlists");

{
  // Fresh accounts, so nothing earlier in the run can make these pass by accident.
  const owner = actor(`owner_${randomBytes(4).toString("hex")}`);
  const friend = actor(`friend_${randomBytes(4).toString("hex")}`);
  const third = actor(`third_${randomBytes(4).toString("hex")}`);
  const stranger = actor(`stranger_${randomBytes(4).toString("hex")}`);
  for (const a of [owner, friend, third, stranger]) await a.call("/api/playlists");

  let playlistId = null;
  let token = null;
  const find = async (who) =>
    (await who.call("/api/playlists")).body?.playlists?.find((p) => p.id === playlistId) ?? null;

  await check("a new playlist is private, and owned", async () => {
    const res = await owner.call("/api/playlists", {
      method: "POST",
      body: { name: "B2B at the Lot", entries: [clip(5001, "ccccccccccc")] },
    });
    assert.equal(res.status, 201);
    playlistId = res.body.playlist.id;
    assert.equal(res.body.playlist.role, "owner");
    assert.deepEqual(res.body.playlist.collaborators, []);
    assert.equal(res.body.playlist.joinLinkOn, false);
    assert.equal((await friend.call(`/api/playlists/${playlistId}`)).status, 404);
  });

  await check("only the owner can make a join link", async () => {
    const nope = await friend.call(`/api/playlists/${playlistId}/collab`, {
      method: "POST",
      body: { on: true },
    });
    assert.equal(nope.status, 404);
    const res = await owner.call(`/api/playlists/${playlistId}/collab`, {
      method: "POST",
      body: { on: true },
    });
    assert.equal(res.status, 200);
    const url = new URL(res.body.url);
    const parts = url.pathname.split("/");
    assert.equal(parts[1], "join");
    token = parts[2];
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal((await find(owner)).joinLinkOn, true);
  });

  await check("the owner can copy the same link again", async () => {
    const res = await owner.call(`/api/playlists/${playlistId}/collab`);
    assert.equal(res.status, 200);
    assert.ok(res.body.url.endsWith(`/join/${token}`));
    assert.equal((await friend.call(`/api/playlists/${playlistId}/collab`)).status, 404);
  });

  await check("holding the link shows what it is, and adds nobody", async () => {
    const res = await friend.call(`/api/join/${token}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.preview.name, "B2B at the Lot");
    assert.equal(res.body.preview.alreadyIn, false);
    assert.equal(res.body.preview.tracks, 1);
    assert.ok(!("items" in res.body.preview) && !("entries" in res.body.preview));
    assert.equal(await find(friend), null, "previewing must not join");
  });

  await check("joining needs a session and a CSRF token", async () => {
    assert.equal((await friend.call(`/api/join/${token}`, { method: "POST", cookie: "" })).status, 401);
    assert.equal(
      (await friend.call(`/api/join/${token}`, { method: "POST", csrfToken: "wrong" })).status,
      403,
    );
  });

  await check("a wrong or malformed link is one indistinguishable 404", async () => {
    const wrong = randomBytes(32).toString("base64url");
    assert.equal((await friend.call(`/api/join/${wrong}`)).status, 404);
    assert.equal((await friend.call(`/api/join/${wrong}`, { method: "POST" })).status, 404);
    assert.equal((await friend.call("/api/join/not-a-token")).status, 404);
  });

  await check("pressing Join adds you as a collaborator", async () => {
    const res = await friend.call(`/api/join/${token}`, { method: "POST" });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, "joined");
    assert.equal(res.body.playlistId, playlistId);
    const mine = await find(friend);
    assert.ok(mine, "joined playlist is in the friend's list");
    assert.equal(mine.role, "editor");
    assert.equal(mine.owner, owner.username);
    assert.equal(mine.joinLinkOn, false, "an editor is never told about the link");
    assert.deepEqual((await find(owner)).collaborators, [friend.username]);
    const again = await friend.call(`/api/join/${token}`, { method: "POST" });
    assert.equal(again.body.status, "already");
  });

  await check("a collaborator can change the records, and is credited for them", async () => {
    const current = await find(friend);
    const entries = [
      ...current.entries.map((e) => ({
        clipKey: e.clipKey,
        releaseId: e.releaseId,
        videoId: e.videoId,
        title: e.title,
        artist: e.artist,
        releaseTitle: e.releaseTitle,
        year: e.year,
      })),
      clip(5002, "ddddddddddd"),
    ];
    const res = await friend.call(`/api/playlists/${playlistId}`, {
      method: "PATCH",
      body: { entries, version: current.version },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.playlist.version, current.version + 1);
    const byKey = new Map(res.body.playlist.entries.map((e) => [e.clipKey, e.addedBy]));
    assert.equal(byKey.get("5001:ccccccccccc"), owner.username, "owner's record keeps its credit");
    assert.equal(byKey.get("5002:ddddddddddd"), friend.username);
  });

  await check("an edit against an old version is refused, not merged over", async () => {
    const res = await owner.call(`/api/playlists/${playlistId}`, {
      method: "PATCH",
      body: { entries: [clip(5003, "eeeeeeeeeee")], version: 1 },
    });
    assert.equal(res.status, 409);
    assert.equal(res.body?.error?.code, "playlist_changed");
    assert.equal((await find(owner)).entries.length, 2, "the refused edit changed nothing");
  });

  const asEntries = (playlist) =>
    playlist.entries.map((e) => ({
      clipKey: e.clipKey,
      releaseId: e.releaseId,
      videoId: e.videoId,
      title: e.title,
      artist: e.artist,
      releaseTitle: e.releaseTitle,
      year: e.year,
    }));

  await check("a collaborator can reorder the whole set", async () => {
    const current = await find(friend);
    const res = await friend.call(`/api/playlists/${playlistId}`, {
      method: "PATCH",
      body: { entries: asEntries(current).reverse(), version: current.version },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(
      res.body.playlist.entries.map((e) => e.clipKey),
      current.entries.map((e) => e.clipKey).reverse(),
    );
  });

  await check("a collaborator cannot take out the owner's record", async () => {
    const current = await find(friend);
    const res = await friend.call(`/api/playlists/${playlistId}`, {
      method: "PATCH",
      body: {
        entries: asEntries(current).filter((e) => e.clipKey !== "5001:ccccccccccc"),
        version: current.version,
      },
    });
    assert.equal(res.status, 403);
    assert.equal(res.body?.error?.code, "not_your_record");
    const after = await find(owner);
    assert.ok(after.entries.some((e) => e.clipKey === "5001:ccccccccccc"), "still there");
    assert.equal(after.version, current.version, "nothing was written");
  });

  await check("…not even by swapping it for another record", async () => {
    const current = await find(friend);
    const entries = asEntries(current).map((e) =>
      e.clipKey === "5001:ccccccccccc" ? clip(5009, "zzzzzzzzzzz") : e,
    );
    const res = await friend.call(`/api/playlists/${playlistId}`, {
      method: "PATCH",
      body: { entries, version: current.version },
    });
    assert.equal(res.status, 403);
  });

  await check("a collaborator can take out a record they added", async () => {
    const current = await find(friend);
    const res = await friend.call(`/api/playlists/${playlistId}`, {
      method: "PATCH",
      body: {
        entries: asEntries(current).filter((e) => e.clipKey !== "5002:ddddddddddd"),
        version: current.version,
      },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.playlist.entries.map((e) => e.clipKey), ["5001:ccccccccccc"]);
  });

  await check("the owner can take out anyone's record", async () => {
    // Friend adds one back, then the owner removes it.
    let current = await find(friend);
    const added = await friend.call(`/api/playlists/${playlistId}`, {
      method: "PATCH",
      body: { entries: [...asEntries(current), clip(5004, "fffffffffff")], version: current.version },
    });
    assert.equal(added.status, 200);
    current = await find(owner);
    const res = await owner.call(`/api/playlists/${playlistId}`, {
      method: "PATCH",
      body: {
        entries: asEntries(current).filter((e) => e.clipKey !== "5004:fffffffffff"),
        version: current.version,
      },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.playlist.entries.map((e) => e.clipKey), ["5001:ccccccccccc"]);
  });

  await check("a collaborator cannot rename, delete, share or manage people", async () => {
    assert.equal(
      (await friend.call(`/api/playlists/${playlistId}`, { method: "PATCH", body: { name: "Mine now" } })).status,
      404,
    );
    assert.equal((await friend.call(`/api/playlists/${playlistId}`, { method: "DELETE" })).status, 404);
    assert.equal(
      (await friend.call(`/api/playlists/${playlistId}/share`, { method: "POST", body: { shared: true } })).status,
      404,
    );
    assert.equal(
      (await friend.call(`/api/playlists/${playlistId}/members`, {
        method: "DELETE",
        body: { username: owner.username },
      })).status,
      404,
      "nobody can remove the owner",
    );
    assert.equal((await find(owner)).name, "B2B at the Lot");
  });

  await check("a collaborator cannot remove another collaborator", async () => {
    assert.equal((await third.call(`/api/join/${token}`, { method: "POST" })).status, 200);
    const res = await friend.call(`/api/playlists/${playlistId}/members`, {
      method: "DELETE",
      body: { username: third.username },
    });
    assert.equal(res.status, 404);
    assert.ok(await find(third));
  });

  /* ---- chat ---- */
  const chat = `/api/playlists/${playlistId}/messages`;
  let ownerMessageId = null;
  let friendMessageId = null;

  await check("what happened to the set is in its chat, as notes", async () => {
    const res = await owner.call(chat);
    assert.equal(res.status, 200);
    assert.equal(res.body.hasMore, false);
    const notes = [...res.body.messages].reverse();
    assert.ok(notes.every((m) => m.kind !== "text"), "nobody has typed anything yet");
    assert.deepEqual(
      notes.map((m) => [m.kind, m.author, m.meta?.clipKey ?? null]),
      [
        ["joined", friend.username, null],
        ["added", friend.username, "5002:ddddddddddd"],
        ["removed", friend.username, "5002:ddddddddddd"],
        ["added", friend.username, "5004:fffffffffff"],
        ["removed", owner.username, "5004:fffffffffff"],
        ["joined", third.username, null],
      ],
      "joins, adds and removals — and nothing for reorders, refused edits, or edits before anyone joined",
    );
    assert.equal(notes[1].meta.title, "Test Track");
    assert.equal(notes[4].meta.addedBy, friend.username, "whose record the owner took out");
  });

  await check("the unread marker counts other people's activity, not your own", async () => {
    const res = await owner.call(chat);
    const newestByOther = res.body.messages.find((m) => m.author !== owner.username);
    assert.equal((await find(owner)).lastMessageId, newestByOther.id);
    assert.equal((await find(friend)).lastMessageId, res.body.messages[0].id, "third's join");
  });

  await check("strangers cannot read or post in the chat — one 404", async () => {
    assert.equal((await stranger.call(chat)).status, 404);
    assert.equal((await stranger.call(chat, { method: "POST", body: { body: "hi" } })).status, 404);
    assert.equal((await stranger.call("/api/playlists/not-a-uuid/messages")).status, 404);
  });

  await check("posting needs a session and a CSRF token", async () => {
    assert.equal((await friend.call(chat, { method: "POST", body: { body: "hi" }, cookie: "" })).status, 401);
    assert.equal(
      (await friend.call(chat, { method: "POST", body: { body: "hi" }, csrfToken: "wrong" })).status,
      403,
    );
  });

  await check("the owner and a collaborator can both post", async () => {
    const a = await owner.call(chat, { method: "POST", body: { body: "Open with the Theo Parrish?" } });
    assert.equal(a.status, 201);
    assert.equal(a.body.message.author, owner.username);
    assert.equal(a.body.message.mine, true);
    ownerMessageId = a.body.message.id;
    const b = await friend.call(chat, { method: "POST", body: { body: "Yes — then my Moodymann" } });
    assert.equal(b.status, 201);
    friendMessageId = b.body.message.id;
    const seen = (await owner.call(chat)).body.messages.filter((m) => m.kind === "text");
    assert.deepEqual(seen.map((m) => m.id), [friendMessageId, ownerMessageId], "newest first");
    assert.equal(seen[0].mine, false);
    assert.equal(seen[1].mine, true);
    assert.equal(seen[0].meta, null);
    assert.equal((await find(owner)).lastMessageId, friendMessageId);
    assert.equal((await find(friend)).lastMessageId, ownerMessageId, "your own message is not unread");
  });

  await check("a message is stored as text: markup and SQL stay inert", async () => {
    const hostile = `<img src=x onerror=alert(1)>'); DROP TABLE playlist_messages; --`;
    const res = await friend.call(chat, { method: "POST", body: { body: hostile } });
    assert.equal(res.status, 201);
    assert.equal(res.body.message.body, hostile, "verbatim — escaping happens on output");
    assert.equal((await owner.call(chat)).status, 200, "the table is still there");
    await friend.call(`${chat}/${res.body.message.id}`, { method: "DELETE" });
  });

  await check("messages are normalised before they are stored", async () => {
    const res = await friend.call(chat, { method: "POST", body: { body: "  pay \u202Egnp.exe \u200B " } });
    assert.equal(res.status, 201);
    assert.equal(res.body.message.body, "pay gnp.exe");
    await friend.call(`${chat}/${res.body.message.id}`, { method: "DELETE" });
  });

  await check("empty, too long, and wrongly shaped messages are refused", async () => {
    assert.equal((await friend.call(chat, { method: "POST", body: { body: "   " } })).status, 400);
    assert.equal((await friend.call(chat, { method: "POST", body: { body: "x".repeat(501) } })).status, 400);
    assert.equal((await friend.call(chat, { method: "POST", body: { text: "hi" } })).status, 400);
    assert.equal(
      (await friend.call(chat, { method: "POST", body: { body: "hi", author: owner.username } })).status,
      400,
      "nobody posts as someone else",
    );
    assert.equal((await friend.call(chat, { method: "POST", body: { body: 42 } })).status, 400);
    assert.equal(
      (await friend.call(chat, { method: "POST", body: { body: "hi", kind: "added", meta: {} } })).status,
      400,
      "nobody can post a note",
    );
  });

  await check("a malformed cursor is refused", async () => {
    assert.equal((await friend.call(`${chat}?before=1;DROP`)).status, 400);
    assert.equal((await friend.call(`${chat}?before=${ownerMessageId}`)).status, 200);
  });

  await check("a collaborator cannot delete someone else's message", async () => {
    const res = await friend.call(`${chat}/${ownerMessageId}`, { method: "DELETE" });
    assert.equal(res.status, 404);
    assert.ok((await owner.call(chat)).body.messages.some((m) => m.id === ownerMessageId));
  });

  await check("a message id from another playlist, or nonsense, is a 404", async () => {
    assert.equal((await stranger.call(`${chat}/${friendMessageId}`, { method: "DELETE" })).status, 404);
    assert.equal((await owner.call(`${chat}/abc`, { method: "DELETE" })).status, 404);
    assert.equal((await owner.call(`${chat}/0`, { method: "DELETE" })).status, 404);
  });

  await check("the owner can delete anyone's message", async () => {
    const res = await owner.call(`${chat}/${friendMessageId}`, { method: "DELETE" });
    assert.equal(res.status, 200);
    assert.ok(!(await friend.call(chat)).body.messages.some((m) => m.id === friendMessageId));
  });

  await check("anyone can delete their own message", async () => {
    const posted = await third.call(chat, { method: "POST", body: { body: "I'll bring the 12s" } });
    assert.equal(posted.status, 201);
    const res = await third.call(`${chat}/${posted.body.message.id}`, { method: "DELETE" });
    assert.equal(res.status, 200);
  });

  await check("unread counts other people's messages since you last read, on any device", async () => {
    const latest = (await owner.call(chat)).body.messages[0].id;
    const mark = await owner.call(chat, { method: "PUT", body: { readUpTo: latest } });
    assert.equal(mark.status, 200);
    assert.equal((await find(owner)).unread, 0);
    await friend.call(chat, { method: "POST", body: { body: "New one for you" } });
    assert.equal((await find(owner)).unread, 1);
    await owner.call(chat, { method: "POST", body: { body: "My own doesn't count" } });
    assert.equal((await find(owner)).unread, 1);
    assert.equal((await find(friend)).unread > 0, true, "the owner's reply is unread for the friend");
  });

  await check("reading can't be pushed past the newest message", async () => {
    await owner.call(chat, { method: "PUT", body: { readUpTo: "999999999999" } });
    assert.equal((await find(owner)).unread, 0);
    // `third`, not `friend`: friend has used up the chat's posting allowance
    // for this half-minute in the checks above.
    assert.equal((await third.call(chat, { method: "POST", body: { body: "Still counts" } })).status, 201);
    assert.equal((await find(owner)).unread, 1, "a far-future mark didn't swallow the next message");
  });

  await check("marking read is yours, on playlists you're on, and well-formed", async () => {
    const latest = (await owner.call(chat)).body.messages[0].id;
    assert.equal((await stranger.call(chat, { method: "PUT", body: { readUpTo: latest } })).status, 404);
    assert.equal((await owner.call(chat, { method: "PUT", body: { readUpTo: "abc" } })).status, 400);
    assert.equal((await owner.call(chat, { method: "PUT", body: { readUpTo: latest, user: "x" } })).status, 400);
    assert.equal(
      (await owner.call(chat, { method: "PUT", body: { readUpTo: latest }, csrfToken: "wrong" })).status,
      403,
    );
  });

  await check("strangers still cannot see it at all", async () => {
    assert.equal((await stranger.call(`/api/playlists/${playlistId}`)).status, 404);
    assert.equal(await find(stranger), null);
  });

  await check("turning the link off stops new joins, keeps everyone in", async () => {
    const off = await owner.call(`/api/playlists/${playlistId}/collab`, {
      method: "POST",
      body: { on: false },
    });
    assert.equal(off.status, 200);
    assert.equal(off.body.url, null);
    assert.equal((await stranger.call(`/api/join/${token}`)).status, 404);
    assert.equal((await stranger.call(`/api/join/${token}`, { method: "POST" })).status, 404);
    assert.ok(await find(friend));
    assert.ok(await find(third));
  });

  await check("the owner can remove a collaborator; they lose it at once", async () => {
    const res = await owner.call(`/api/playlists/${playlistId}/members`, {
      method: "DELETE",
      body: { username: third.username },
    });
    assert.equal(res.status, 200);
    assert.equal((await third.call(`/api/playlists/${playlistId}`)).status, 404);
    assert.equal(await find(third), null);
  });

  await check("the chat notes who was taken off", async () => {
    const res = await owner.call(`/api/playlists/${playlistId}/messages`);
    const last = res.body.messages[0];
    assert.equal(last.kind, "left");
    assert.equal(last.author, third.username);
    assert.equal(last.meta.removed, true);
  });

  await check("…and the chat with it", async () => {
    assert.equal((await third.call(`/api/playlists/${playlistId}/messages`)).status, 404);
    assert.equal(
      (await third.call(`/api/playlists/${playlistId}/messages`, { method: "POST", body: { body: "still here?" } })).status,
      404,
    );
  });

  /* ---- chat encryption at rest ---- */
  const sql = await db();
  const rowsOf = async () =>
    (
      await sql.query(
        `SELECT id::text AS id, author_id::text AS author_id, kind, body, meta, sealed
           FROM playlist_messages WHERE playlist_id = $1 ORDER BY id`,
        [playlistId],
      )
    ).rows;
  const shownAs = async (id) => (await owner.call(chat)).body.messages.find((m) => m.id === id);

  if (!sql) {
    console.log("  skip database-level encryption checks (no local DATABASE_URL)");
  } else {
    await check("in the database every message and note is ciphertext, and nothing else", async () => {
      const rows = await rowsOf();
      assert.ok(rows.length >= 5, "messages and notes to look at");
      for (const row of rows) {
        assert.ok(Buffer.isBuffer(row.sealed) && row.sealed.length >= 29, `row ${row.id} is sealed`);
        assert.equal(row.body, null, `row ${row.id} keeps no plaintext body`);
        assert.equal(row.meta, null, `row ${row.id} keeps no plaintext metadata`);
        for (const needle of ["Open with the Theo Parrish?", "Test Track", "Still counts", friend.username]) {
          assert.equal(row.sealed.includes(Buffer.from(needle)), false, `"${needle}" visible in row ${row.id}`);
        }
      }
      const key = (await sql.query(`SELECT kek_id, wrapped_key FROM playlist_chat_keys WHERE playlist_id = $1`, [playlistId])).rows[0];
      assert.ok(key, "the playlist has its own key");
      assert.equal(key.wrapped_key.length, 61, "stored only wrapped");
      assert.match(key.kek_id, /^[A-Za-z0-9_-]{16}$/);
      assert.equal((await shownAs(ownerMessageId)).body, "Open with the Theo Parrish?", "and readable through the API");
    });

    await check("a tampered ciphertext is shown as unreadable — never as altered text", async () => {
      const [{ sealed }] = (await sql.query(`SELECT sealed FROM playlist_messages WHERE id = $1`, [ownerMessageId])).rows;
      try {
        await sql.query(
          `UPDATE playlist_messages SET sealed = set_byte(sealed, 20, get_byte(sealed, 20) # 1) WHERE id = $1`,
          [ownerMessageId],
        );
        const res = await owner.call(chat);
        assert.equal(res.status, 200, "one bad row doesn't take the chat down");
        const shown = res.body.messages.find((m) => m.id === ownerMessageId);
        assert.equal(shown.unreadable, true);
        assert.doesNotMatch(shown.body, /Theo Parrish/);
      } finally {
        await sql.query(`UPDATE playlist_messages SET sealed = $2 WHERE id = $1`, [ownerMessageId, sealed]);
      }
      assert.equal((await shownAs(ownerMessageId)).body, "Open with the Theo Parrish?", "restored");
    });

    await check("a ciphertext copied into another row doesn't open there", async () => {
      const rows = await rowsOf();
      const other = rows.find((r) => r.id !== ownerMessageId && r.kind === "text");
      const source = rows.find((r) => r.id === ownerMessageId);
      try {
        await sql.query(`UPDATE playlist_messages SET sealed = $2 WHERE id = $1`, [other.id, source.sealed]);
        const shown = await shownAs(other.id);
        assert.equal(shown.unreadable, true);
        assert.doesNotMatch(shown.body, /Theo Parrish/);
      } finally {
        await sql.query(`UPDATE playlist_messages SET sealed = $2 WHERE id = $1`, [other.id, other.sealed]);
      }
    });

    await check("re-attributing a message to someone else in the database is caught", async () => {
      const [{ author_id }] = (await sql.query(`SELECT author_id::text AS author_id FROM playlist_messages WHERE id = $1`, [ownerMessageId])).rows;
      const [{ id: friendId }] = (await sql.query(`SELECT id::text AS id FROM users WHERE username_key = lower($1)`, [friend.username])).rows;
      try {
        await sql.query(`UPDATE playlist_messages SET author_id = $2 WHERE id = $1`, [ownerMessageId, friendId]);
        const shown = await shownAs(ownerMessageId);
        assert.equal(shown.unreadable, true, "shown under the friend's name, it must not read as theirs");
      } finally {
        await sql.query(`UPDATE playlist_messages SET author_id = $2 WHERE id = $1`, [ownerMessageId, author_id]);
      }
    });

    await check("a message whose author deleted their account still reads", async () => {
      const [{ author_id }] = (await sql.query(`SELECT author_id::text AS author_id FROM playlist_messages WHERE id = $1`, [ownerMessageId])).rows;
      try {
        await sql.query(`UPDATE playlist_messages SET author_id = NULL WHERE id = $1`, [ownerMessageId]);
        const shown = await shownAs(ownerMessageId);
        assert.equal(shown.unreadable, undefined);
        assert.equal(shown.body, "Open with the Theo Parrish?");
        assert.equal(shown.author, null);
      } finally {
        await sql.query(`UPDATE playlist_messages SET author_id = $2 WHERE id = $1`, [ownerMessageId, author_id]);
      }
    });
  }

  /* ---- the set's BPM ---- */
  const bpmOf = async (who, key) =>
    (await find(who)).entries.find((e) => e.clipKey === key) ?? null;
  const logBpm = (who, clipKey, bpm, bpmSource) =>
    who.call("/api/track-meta", { method: "PUT", body: { entries: [{ clipKey, bpm, bpmSource }] } });

  await check("a collaborator's BPM becomes the set's, for a record they don't own", async () => {
    assert.equal((await logBpm(friend, "5001:ccccccccccc", 128, "tap")).status, 200);
    const seen = await bpmOf(owner, "5001:ccccccccccc");
    assert.equal(seen.bpm, 128);
    assert.equal(seen.bpmBy, friend.username);
    assert.equal((await bpmOf(friend, "5001:ccccccccccc")).bpm, 128, "the same number on both screens");
  });

  await check("an auto-detect doesn't replace someone's tap", async () => {
    await logBpm(owner, "5001:ccccccccccc", 131, "auto");
    assert.equal((await bpmOf(owner, "5001:ccccccccccc")).bpm, 128);
  });

  await check("a later tap does", async () => {
    await logBpm(owner, "5001:ccccccccccc", 127, "tap");
    const seen = await bpmOf(friend, "5001:ccccccccccc");
    assert.equal(seen.bpm, 127);
    assert.equal(seen.bpmBy, owner.username);
  });

  await check("someone not on the playlist can't touch its BPMs", async () => {
    await logBpm(stranger, "5001:ccccccccccc", 99, "tap");
    assert.equal((await bpmOf(owner, "5001:ccccccccccc")).bpm, 127);
  });

  await check("a record comes in with the BPM its adder logged", async () => {
    await logBpm(friend, "5010:jjjjjjjjjjj", 122, "tap");
    const current = await find(friend);
    const res = await friend.call(`/api/playlists/${playlistId}`, {
      method: "PATCH",
      body: { entries: [...asEntries(current), clip(5010, "jjjjjjjjjjj")], version: current.version },
    });
    assert.equal(res.status, 200);
    const added = res.body.playlist.entries.find((e) => e.clipKey === "5010:jjjjjjjjjjj");
    assert.equal(added.bpm, 122);
    assert.equal(added.bpmBy, friend.username);
  });

  await check("the set's BPMs survive a reorder", async () => {
    const current = await find(owner);
    const res = await owner.call(`/api/playlists/${playlistId}`, {
      method: "PATCH",
      body: { entries: asEntries(current).reverse(), version: current.version },
    });
    assert.equal(res.status, 200);
    const byKey = new Map(res.body.playlist.entries.map((e) => [e.clipKey, e.bpm]));
    assert.equal(byKey.get("5001:ccccccccccc"), 127);
    assert.equal(byKey.get("5010:jjjjjjjjjjj"), 122);
  });

  await check("taking your reading back takes it off the set — not anyone else's", async () => {
    const res = await owner.call("/api/track-meta", {
      method: "DELETE",
      body: { clipKey: "5001:ccccccccccc" },
    });
    assert.equal(res.status, 200);
    assert.equal((await bpmOf(friend, "5001:ccccccccccc")).bpm, null);
    assert.equal((await bpmOf(friend, "5010:jjjjjjjjjjj")).bpm, 122);
  });

  /* ---- duplicating ---- */
  let copyId = null;
  let copyName = null;

  await check("a collaborator can duplicate the shared set into a private copy", async () => {
    const original = await find(friend);
    const res = await friend.call(`/api/playlists/${playlistId}/duplicate`, { method: "POST" });
    assert.equal(res.status, 201);
    const copy = res.body.playlist;
    copyId = copy.id;
    copyName = copy.name;
    assert.notEqual(copy.id, playlistId);
    assert.equal(copy.name, `${original.name} (copy)`);
    assert.equal(copy.role, "owner");
    assert.deepEqual(copy.collaborators, []);
    assert.equal(copy.joinLinkOn, false);
    assert.deepEqual(
      copy.entries.map((e) => e.clipKey),
      original.entries.map((e) => e.clipKey),
      "the same running order",
    );
    const kept = copy.entries.find((e) => e.clipKey === "5010:jjjjjjjjjjj");
    assert.equal(kept.bpm, 122, "the set's BPM comes with it");
    assert.equal(kept.bpmBy, friend.username, "and who measured it");
    assert.ok(copy.entries.every((e) => e.addedBy === friend.username), "every row is the copier's now");
  });

  await check("the copy is the copier's alone: no one else can see it", async () => {
    for (const who of [owner, third, stranger]) {
      assert.equal((await who.call(`/api/playlists/${copyId}`)).status, 404, who.username);
      const listed = (await who.call("/api/playlists")).body.playlists.some((p) => p.id === copyId);
      assert.equal(listed, false, who.username);
    }
  });

  await check("the copy brings no chat, and no share link", async () => {
    const chat = await friend.call(`/api/playlists/${copyId}/messages`);
    assert.equal(chat.status, 200);
    assert.deepEqual(chat.body.messages, []);
    const list = (await friend.call("/api/playlists")).body.playlists.find((p) => p.id === copyId);
    assert.ok(!("shareToken" in list) && !("shareUrl" in list));
  });

  await check("reworking the copy leaves the shared set as it was", async () => {
    const before = await find(owner);
    const copy = (await friend.call(`/api/playlists/${copyId}`)).body.playlist;
    const res = await friend.call(`/api/playlists/${copyId}`, {
      method: "PATCH",
      body: { entries: asEntries(copy).reverse().slice(1), version: copy.version },
    });
    assert.equal(res.status, 200);
    const after = await find(owner);
    assert.deepEqual(after.entries.map((e) => e.clipKey), before.entries.map((e) => e.clipKey));
    assert.equal(after.version, before.version);
  });

  await check("a second copy is told apart from the first", async () => {
    const res = await friend.call(`/api/playlists/${playlistId}/duplicate`, { method: "POST" });
    assert.equal(res.status, 201);
    assert.equal(res.body.playlist.name, copyName.replace(/ \(copy\)$/, " (copy 2)"));
    assert.equal((await friend.call(`/api/playlists/${res.body.playlist.id}`, { method: "DELETE" })).status, 200);
  });

  await check("someone not on the playlist can't copy it — the same 404 as reading it", async () => {
    const res = await stranger.call(`/api/playlists/${playlistId}/duplicate`, { method: "POST" });
    assert.equal(res.status, 404);
    const theirs = (await stranger.call("/api/playlists")).body.playlists;
    assert.ok(!theirs.some((p) => p.name.startsWith("B2B at the Lot")), "nothing was created");
  });

  await check("duplicating needs a session, a CSRF token and a real id", async () => {
    assert.equal(
      (await friend.call(`/api/playlists/${playlistId}/duplicate`, { method: "POST", cookie: "" })).status,
      401,
    );
    assert.equal(
      (await friend.call(`/api/playlists/${playlistId}/duplicate`, { method: "POST", csrfToken: null })).status,
      403,
    );
    assert.equal((await friend.call(`/api/playlists/not-a-uuid/duplicate`, { method: "POST" })).status, 400);
    assert.equal((await friend.call(`/api/playlists/${playlistId}/duplicate`)).status, 405, "GET is not a copy");
  });

  await check("the copy outlives its original's changes, and deletes on its own", async () => {
    assert.equal((await friend.call(`/api/playlists/${copyId}`, { method: "DELETE" })).status, 200);
    assert.ok(await find(owner), "deleting the copy leaves the original");
  });

  await check("a collaborator can leave", async () => {
    const res = await friend.call(`/api/playlists/${playlistId}/members`, {
      method: "DELETE",
      body: { username: friend.username },
    });
    assert.equal(res.status, 200);
    assert.equal((await friend.call(`/api/playlists/${playlistId}`)).status, 404);
    assert.deepEqual((await find(owner)).collaborators, []);
    const last = (await owner.call(`/api/playlists/${playlistId}/messages`)).body.messages[0];
    assert.equal(last.kind, "left");
    assert.equal(last.author, friend.username);
    assert.equal(last.meta.removed, false);
  });

  await check("a BPM stays with the set after the person who logged it leaves", async () => {
    const kept = (await find(owner)).entries.find((e) => e.clipKey === "5010:jjjjjjjjjjj");
    assert.equal(kept.bpm, 122);
    assert.equal(kept.bpmBy, friend.username);
  });

  await check("the owner deleting it takes it from everyone", async () => {
    assert.equal((await owner.call(`/api/playlists/${playlistId}`, { method: "DELETE" })).status, 200);
    assert.equal(await find(owner), null);
  });

  if (sql) {
    await check("…its key, and with it the chat's ciphertext, goes too", async () => {
      assert.equal((await sql.query(`SELECT 1 FROM playlist_chat_keys WHERE playlist_id = $1`, [playlistId])).rows.length, 0);
      assert.equal((await sql.query(`SELECT 1 FROM playlist_messages WHERE playlist_id = $1`, [playlistId])).rows.length, 0);
    });
  }
}

console.log("\ncollaborator levels");

{
  const boss = actor(`boss_${randomBytes(4).toString("hex")}`);
  const adder = actor(`adder_${randomBytes(4).toString("hex")}`);
  const trusted = actor(`trusted_${randomBytes(4).toString("hex")}`);
  const listener = actor(`listener_${randomBytes(4).toString("hex")}`);
  const outsider = actor(`outsider_${randomBytes(4).toString("hex")}`);
  for (const a of [boss, adder, trusted, listener, outsider]) await a.call("/api/playlists");

  const created = await boss.call("/api/playlists", {
    method: "POST",
    body: { name: "Levels", entries: [clip(7001, "aaaaaaaaaaa"), clip(7002, "bbbbbbbbbbb")] },
  });
  const id = created.body.playlist.id;
  const link = await boss.call(`/api/playlists/${id}/collab`, { method: "POST", body: { on: true } });
  const token = new URL(link.body.url).pathname.split("/")[2];
  for (const a of [adder, trusted, listener]) await a.call(`/api/join/${token}`, { method: "POST" });

  const view = async (who) => (await who.call(`/api/playlists/${id}`)).body?.playlist ?? null;
  const levelOf = async (name) => (await view(boss)).members.find((m) => m.name === name)?.role;
  const setLevel = (who, username, role, extra = {}) =>
    who.call(`/api/playlists/${id}/members`, { method: "PATCH", body: { username, role }, ...extra });
  const entriesOf = (playlist) =>
    playlist.entries.map((e) => ({
      clipKey: e.clipKey, releaseId: e.releaseId, videoId: e.videoId, title: e.title,
      artist: e.artist, releaseTitle: e.releaseTitle, year: e.year,
    }));
  const save = async (who, entries) => {
    const current = await view(who);
    return who.call(`/api/playlists/${id}`, { method: "PATCH", body: { entries, version: current.version } });
  };

  await check("joining gives Add, and everyone on the set sees each person's level", async () => {
    for (const a of [adder, trusted, listener]) assert.equal((await view(a)).role, "editor", a.username);
    const members = (await view(adder)).members;
    assert.deepEqual(
      members.map((m) => [m.name, m.role]),
      [[adder.username, "editor"], [trusted.username, "editor"], [listener.username, "editor"]],
    );
    assert.equal((await outsider.call(`/api/playlists/${id}`)).status, 404);
  });

  await check("only the owner sets levels; everyone else gets the same 404", async () => {
    for (const who of [adder, trusted, listener, outsider]) {
      const res = await setLevel(who, listener.username, "full");
      assert.equal(res.status, 404, who.username);
    }
    assert.equal(await levelOf(listener.username), "editor", "nothing changed");
    assert.equal((await setLevel(boss, listener.username, "full", { cookie: "" })).status, 401);
    assert.equal((await setLevel(boss, listener.username, "full", { csrfToken: null })).status, 403);
    for (const role of ["owner", "admin", "FULL", "", null]) {
      assert.equal((await setLevel(boss, listener.username, role)).status, 400, String(role));
    }
    assert.equal((await setLevel(boss, outsider.username, "full")).status, 404, "not on the set");
    assert.equal((await setLevel(boss, boss.username, "viewer")).status, 404, "the owner has no level");
    const extra = await boss.call(`/api/playlists/${id}/members`, {
      method: "PATCH",
      body: { username: listener.username, role: "full", playlistId: id },
    });
    assert.equal(extra.status, 400, "nothing but { username, role }");
  });

  await check("the owner gives full control and makes a listener, and the chat says so", async () => {
    const full = await setLevel(boss, trusted.username, "full");
    assert.equal(full.status, 200, full.raw);
    assert.equal(full.body.changed, true);
    assert.equal((await setLevel(boss, listener.username, "viewer")).body.changed, true);
    assert.equal((await setLevel(boss, listener.username, "viewer")).body.changed, false, "the same level again is a no-op");
    assert.equal((await view(trusted)).role, "full");
    assert.equal((await view(listener)).role, "viewer");
    const notes = (await adder.call(`/api/playlists/${id}/messages`)).body.messages.filter((m) => m.kind === "role");
    assert.equal(notes.length, 2, "one note per change, none for the no-op");
    assert.ok(notes.every((n) => n.author === boss.username));
    assert.deepEqual(
      notes.map((n) => [n.meta.member, n.meta.role]).sort(),
      [[listener.username, "viewer"], [trusted.username, "full"]].sort(),
    );
  });

  await check("a listener reads, plays and chats — and can't change the set", async () => {
    const before = await view(listener);
    assert.ok(before, "they can see it");
    const add = await save(listener, [...entriesOf(before), clip(7003, "ccccccccccc")]);
    assert.equal(add.status, 403, add.raw);
    assert.equal(add.body.error.code, "view_only");
    const reorder = await save(listener, [...entriesOf(before)].reverse());
    assert.equal(reorder.status, 403, "not even a reorder");
    assert.deepEqual(entriesOf(await view(boss)), entriesOf(before), "nothing changed");
    const rename = await listener.call(`/api/playlists/${id}`, { method: "PATCH", body: { name: "Mine now" } });
    assert.equal(rename.status, 404);
    const post = await listener.call(`/api/playlists/${id}/messages`, { method: "POST", body: { body: "sounds great" } });
    assert.ok(post.status === 200 || post.status === 201, post.raw);
    const copy = await listener.call(`/api/playlists/${id}/duplicate`, { method: "POST" });
    assert.equal(copy.status, 201, "a private copy of what they can see is theirs");
  });

  await check("full control takes out anyone's records and renames — and nothing owner-only", async () => {
    // The adder puts one in; full control takes out the owner's and theirs.
    const withAdd = await save(adder, [...entriesOf(await view(adder)), clip(7004, "ddddddddddd")]);
    assert.equal(withAdd.status, 200, withAdd.raw);
    const trimmed = entriesOf(await view(trusted)).filter((e) => e.releaseId === 7002);
    const res = await save(trusted, trimmed);
    assert.equal(res.status, 200, res.raw);
    assert.deepEqual(entriesOf(await view(boss)).map((e) => e.releaseId), [7002]);
    const rename = await trusted.call(`/api/playlists/${id}`, { method: "PATCH", body: { name: "Levels, renamed" } });
    assert.equal(rename.status, 200);
    assert.equal((await view(boss)).name, "Levels, renamed");
    assert.equal((await trusted.call(`/api/playlists/${id}`, { method: "DELETE" })).status, 404, "delete");
    assert.ok(await view(boss), "still there");
    assert.equal((await trusted.call(`/api/playlists/${id}/share`, { method: "POST", body: { shared: true } })).status, 404, "share link");
    assert.equal((await trusted.call(`/api/playlists/${id}/collab`, { method: "POST", body: { on: false } })).status, 404, "join link");
    assert.equal((await trusted.call(`/api/playlists/${id}/members`, { method: "DELETE", body: { username: adder.username } })).status, 404, "removing people");
    assert.equal((await setLevel(trusted, adder.username, "full")).status, 404, "giving levels");
  });

  await check("an editor still takes out only their own; lowering a level counts from the next edit", async () => {
    await save(boss, [...entriesOf(await view(boss)), clip(7005, "eeeeeeeeeee")]);
    const adderTry = await save(adder, entriesOf(await view(adder)).filter((e) => e.releaseId !== 7005));
    assert.equal(adderTry.status, 403);
    assert.equal(adderTry.body.error.code, "not_your_record");
    assert.equal((await setLevel(boss, trusted.username, "editor")).status, 200);
    const trustedTry = await save(trusted, entriesOf(await view(trusted)).filter((e) => e.releaseId !== 7005));
    assert.equal(trustedTry.status, 403, "full control is gone");
    const rename = await trusted.call(`/api/playlists/${id}`, { method: "PATCH", body: { name: "Again" } });
    assert.equal(rename.status, 404);
  });

  await check("a listener's tempo doesn't become the set's; an editor's does", async () => {
    const key = "7005:eeeeeeeeeee";
    await listener.call("/api/track-meta", { method: "PUT", body: { entries: [{ clipKey: key, bpm: 140, bpmSource: "tap" }] } });
    assert.equal((await view(boss)).entries.find((e) => e.clipKey === key).bpm, null);
    await adder.call("/api/track-meta", { method: "PUT", body: { entries: [{ clipKey: key, bpm: 122, bpmSource: "tap" }] } });
    assert.equal((await view(boss)).entries.find((e) => e.clipKey === key).bpm, 122);
  });

  await check("leaving and coming back through the link keeps the level the owner chose", async () => {
    assert.equal((await listener.call(`/api/playlists/${id}/members`, { method: "DELETE", body: { username: listener.username } })).status, 200);
    assert.equal((await listener.call(`/api/playlists/${id}`)).status, 404, "gone while away");
    assert.equal((await listener.call(`/api/join/${token}`, { method: "POST" })).body.status, "joined");
    assert.equal((await view(listener)).role, "viewer", "still a listener");
    // Taken off by the owner, the same.
    await boss.call(`/api/playlists/${id}/members`, { method: "DELETE", body: { username: listener.username } });
    await listener.call(`/api/join/${token}`, { method: "POST" });
    assert.equal((await view(listener)).role, "viewer");
    // And back at the default, it's the default that's remembered: nothing.
    await setLevel(boss, listener.username, "editor");
    await listener.call(`/api/playlists/${id}/members`, { method: "DELETE", body: { username: listener.username } });
    await listener.call(`/api/join/${token}`, { method: "POST" });
    assert.equal((await view(listener)).role, "editor");
  });

  await check("full control doesn't come back through a link that's still live", async () => {
    // Someone taken off for misusing full control opens the same link again:
    // they're back at Add, and taking out the owner's record is refused.
    assert.equal((await setLevel(boss, trusted.username, "full")).status, 200);
    await boss.call(`/api/playlists/${id}/members`, { method: "DELETE", body: { username: trusted.username } });
    assert.equal((await trusted.call(`/api/join/${token}`, { method: "POST" })).body.status, "joined");
    assert.equal((await view(trusted)).role, "editor", "the default, not full control");
    const ownersRecord = (await view(trusted)).entries.find((e) => e.addedBy === boss.username);
    assert.ok(ownersRecord, "the owner has a record in it");
    const res = await save(trusted, entriesOf(await view(trusted)).filter((e) => e.clipKey !== ownersRecord.clipKey));
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, "not_your_record");
    // The same when they leave on their own.
    await setLevel(boss, trusted.username, "full");
    await trusted.call(`/api/playlists/${id}/members`, { method: "DELETE", body: { username: trusted.username } });
    await trusted.call(`/api/join/${token}`, { method: "POST" });
    assert.equal((await view(trusted)).role, "editor");
  });
}

console.log("\nscanning a sleeve");

/*
 * The one route that takes an image. A stub stands in for the Anthropic API
 * (ANTHROPIC_BASE_URL points the server at it; CI and the rig set it), so
 * the whole path runs — body checks, the image's real type, the call, the
 * strict parse of the answer — without a key or a network.
 */
{
  const JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAAIAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDCooorzj7E/9k=";
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFElEQVR4nGM8ISfHgA0wYRUdtBIA0MoBFD5jqJkAAAAASUVORK5CYII=";
  const stubUrl = process.env.ANTHROPIC_BASE_URL ?? "";
  const stubPort = /^https?:\/\/(127\.0\.0\.1|localhost):(\d+)\/?$/.exec(stubUrl)?.[2];
  const seen = [];
  let answer = () => ({ artist: "Moodymann", title: "Silentintroduction", label: "Planet E", catno: "PE 65225-1", barcode: null, year: 1997, confidence: 0.9 });
  const stub = stubPort
    ? createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          seen.push({ url: req.url, key: req.headers["x-api-key"], body: JSON.parse(body) });
          const text = answer();
          // A real answer is a tool_use block (the call forces the "read" tool);
          // a string answer stands in for a model that replied in prose.
          const content = typeof text === "string"
            ? [{ type: "text", text }]
            : [{ type: "tool_use", id: "toolu_01", name: "read", input: text }];
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ content, usage: { input_tokens: 900, output_tokens: 60 } }));
        });
      })
    : null;
  if (stub) await new Promise((resolve) => stub.listen(Number(stubPort), "127.0.0.1", resolve));

  // A fresh actor per group: the limit is per person, and every request
  // counts, bad ones included.
  const fresh = async () => {
    const who = actor(`scanner_${randomBytes(4).toString("hex")}`);
    await who.call("/api/playlists");
    return who;
  };
  let scanner = await fresh();
  const scan = (body, extra = {}) => scanner.call("/api/scan", { method: "POST", body, ...extra });

  await check("a sleeve read needs a session and a CSRF token, and takes exactly one small image", async () => {
    assert.equal((await scan({ image: JPEG, mime: "image/jpeg" }, { cookie: "" })).status, 401);
    assert.equal((await scan({ image: JPEG, mime: "image/jpeg" }, { csrfToken: null })).status, 403);
    for (const bad of [
      {},
      { image: JPEG },
      { mime: "image/jpeg" },
      { image: JPEG, mime: "image/gif" },
      { image: JPEG, mime: "image/jpeg", extra: 1 },
      { image: `data:image/jpeg;base64,${JPEG}`, mime: "image/jpeg" },
      { image: "not base64!!", mime: "image/jpeg" },
      { image: "A".repeat(1_300_000), mime: "image/jpeg" },
    ]) {
      assert.equal((await scan(bad)).status, 400, JSON.stringify(bad).slice(0, 60));
    }
  });

  await check("the image's own bytes decide what it is, not the request", async () => {
    const lie = await scan({ image: PNG, mime: "image/jpeg" });
    assert.equal(lie.status, 400, lie.raw);
    const text = await scan({ image: Buffer.from("just some text that is long enough to pass the length check, twice over, fine").toString("base64"), mime: "image/jpeg" });
    assert.equal(text.status, 400);
  });

  if (!stub) {
    console.log("      (no ANTHROPIC_BASE_URL stub: skipping the read itself)");
  } else {
    scanner = await fresh();
    await check("a readable sleeve comes back as cleaned fields, and the photo went to the model once", async () => {
      seen.length = 0;
      answer = () => ({ artist: " Moodymann\u200B", title: "Silentintroduction", label: "Planet E", catno: " PE 65225-1 ", barcode: "5 020105 123456", year: "1997", confidence: 2, extra: "x" });
      const res = await scan({ image: JPEG, mime: "image/jpeg" });
      assert.equal(res.status, 200, res.raw);
      assert.deepEqual(res.body.read, {
        barcode: "5020105123456", catno: "PE 65225-1", label: "Planet E", artist: "Moodymann", title: "Silentintroduction",
        year: 1997, confidence: 1, source: "model",
      });
      assert.equal(seen.length, 1, "one call");
      const call = seen[0];
      assert.equal(call.url, "/v1/messages");
      assert.equal(call.key, process.env.ANTHROPIC_API_KEY, "the server's key, never the user's anything");
      assert.equal(call.body.model, "claude-haiku-5-5", "the sleeve model, not the ranking one");
      const image = call.body.messages[0].content.find((c) => c.type === "image");
      assert.equal(image.source.media_type, "image/jpeg");
      assert.equal(image.source.data, JPEG, "the bytes as sent, nothing re-read from anywhere");
      assert.ok(res.body.model);
      assert.equal(call.body.tool_choice?.name, "read", "the answer is forced through a tool, so it arrives as JSON");
      assert.ok(Array.isArray(call.body.tools) && call.body.tools[0].input_schema, "with a schema the API checks");
    });

    await check("a model that answers in prose around the JSON is still read", async () => {
      seen.length = 0;
      answer = () => 'Here is what I can see on the sleeve:\n```json\n{"artist": "Theo Parrish", "title": "Parallel Dimensions", "catno": "SS-010", "label": "Sound Signature", "barcode": null, "year": 2000, "confidence": 0.8}\n```\nLet me know if you need anything else.';
      const res = await scan({ image: JPEG, mime: "image/jpeg" });
      assert.equal(res.status, 200, res.raw);
      assert.equal(res.body.read?.catno, "SS-010");
      assert.equal(res.body.read?.artist, "Theo Parrish");
    });

    await check("a PNG is sent as a PNG", async () => {
      seen.length = 0;
      const res = await scan({ image: PNG, mime: "image/png" });
      assert.equal(res.status, 200, res.raw);
      assert.equal(seen[0].body.messages[0].content.find((c) => c.type === "image").source.media_type, "image/png");
    });

    await check("an answer that isn't JSON, or reads nothing, is 'nothing read' — never a crash, never a guess", async () => {
      answer = () => "I can't see a record here.";
      let res = await scan({ image: JPEG, mime: "image/jpeg" });
      assert.equal(res.status, 200, res.raw);
      assert.equal(res.body.read, null);
      answer = () => ({ label: "KDJ", confidence: 0.4 });
      res = await scan({ image: JPEG, mime: "image/jpeg" });
      assert.equal(res.body.read, null, "a label alone finds nothing exact");
      answer = () => ({ artist: "x".repeat(2000), title: "<script>alert(1)</script>", catno: "KDJ 44\u202E" });
      res = await scan({ image: JPEG, mime: "image/jpeg" });
      assert.equal(Array.from(res.body.read.artist).length, 200, "cut to the limit");
      assert.equal(res.body.read.title, "<script>alert(1)</script>", "kept as text; the UI never renders it as markup");
      assert.equal(res.body.read.catno, "KDJ 44", "a bidi override is stripped");
    });

    await check("twenty reads a minute, then a 429 — bad requests count too", async () => {
      scanner = await fresh();
      answer = () => ({ artist: "A", title: "B" });
      seen.length = 0;
      let last = null;
      for (let i = 0; i < 21; i++) last = await scan(i % 2 ? { image: JPEG, mime: "image/jpeg" } : { nope: true });
      assert.equal(last.status, 429, last.raw);
      assert.equal(last.body.error.code, "rate_limited");
      assert.equal(seen.length, 10, "ten good ones reached the model; the refused one didn't");
    });
  }

  if (stub) await new Promise((resolve) => stub.close(resolve));
}

console.log("\ninvite codes");

/*
 * The admin half needs the server to name an admin. CI sets
 * ADMIN_USERNAMES=ci_admin; locally, set it for the dev server and here, or
 * those checks are skipped (and say so) rather than failing for the wrong
 * reason. Everything a stranger or a plain member can reach runs regardless.
 */
const adminName = (process.env.ADMIN_USERNAMES ?? "").split(",")[0]?.trim() || null;
const admin = adminName ? actor(adminName) : null;

/** The invite form, exactly as a browser sends it. */
async function submitCode(code, { origin = BASE } = {}) {
  const response = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...(origin ? { origin } : {}),
    },
    body: new URLSearchParams({ code }).toString(),
  });
  return { status: response.status, location: response.headers.get("location") ?? "" };
}

await check("the admin routes are a 404 to a member, not a 403", async () => {
  const list = await mallory.call("/api/admin/invites");
  assert.equal(list.status, 404);
  const make = await mallory.call("/api/admin/invites", { method: "POST", body: { hours: 1 } });
  assert.equal(make.status, 404);
  const revoke = await mallory.call(`/api/admin/invites/${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`, {
    method: "DELETE",
  });
  assert.equal(revoke.status, 404);
  const remove = await mallory.call(`/api/admin/members/${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`, {
    method: "DELETE",
  });
  assert.equal(remove.status, 404);
});

await check("the admin routes need a session at all", async () => {
  const res = await mallory.call("/api/admin/invites", { cookie: "" });
  assert.equal(res.status, 401);
});

await check("a code that cannot be a code is refused before Discogs is asked", async () => {
  for (const code of ["nope", "ABCD-EFG0", "' OR 1=1 --", ""]) {
    const res = await submitCode(code);
    assert.equal(res.status, 303, code);
    assert.match(res.location, /auth_error=invite_invalid/, code);
  }
});

await check("a well-formed code nobody made is refused the same way", async () => {
  const res = await submitCode("ABCD-EFGH");
  assert.equal(res.status, 303);
  assert.match(res.location, /auth_error=invite_invalid/);
  // Parse the redirect and compare whole origins. A substring test on the URL
  // ("does it mention discogs.com?") is the pattern CodeQL rightly flags: a
  // host can carry that text anywhere. Staying on our own origin is the
  // stronger claim anyway — nothing here should send the browser elsewhere.
  const ours = new URL(process.env.APP_ORIGIN ?? BASE).origin;
  assert.equal(new URL(res.location, ours).origin, ours, "an unknown code left the app");
});

await check("the invite form refuses another site's origin", async () => {
  const res = await submitCode("ABCD-EFGH", { origin: "https://evil.example" });
  assert.equal(res.status, 303);
  assert.match(res.location, /auth_error=invalid/);
});

if (!admin) {
  console.log("  skip admin checks (set ADMIN_USERNAMES for the server and this run)");
} else {
  let made = null;

  await check("an admin makes a code: XXXX-XXXX, one hour, never cached", async () => {
    const res = await admin.call("/api/admin/invites", { method: "POST", body: { hours: 1 } });
    assert.equal(res.status, 201);
    assert.match(res.body.code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    const hours = (res.body.expiresAt - Date.now()) / 3_600_000;
    assert.ok(hours > 0.9 && hours <= 1.01, `lives ${hours} h`);
    made = res.body;
  });

  await check("making a code needs CSRF", async () => {
    const res = await admin.call("/api/admin/invites", {
      method: "POST",
      body: { hours: 1 },
      csrfToken: "wrong",
    });
    assert.equal(res.status, 403);
  });

  await check("only an hour or a day", async () => {
    for (const hours of [0, 2, 168, "1", -1, 1.5]) {
      const res = await admin.call("/api/admin/invites", { method: "POST", body: { hours } });
      assert.equal(res.status, 400, `hours=${JSON.stringify(hours)}`);
    }
    const extra = await admin.call("/api/admin/invites", {
      method: "POST",
      body: { hours: 1, forUser: "someone" },
    });
    assert.equal(extra.status, 400, "unknown fields are refused");
  });

  await check("the list shows status, never the code or its hash", async () => {
    const res = await admin.call("/api/admin/invites");
    assert.equal(res.status, 200);
    const row = res.body.invites.find((i) => i.id === made?.id);
    assert.ok(row, "the new code is listed");
    assert.equal(row.status, "live");
    assert.ok(!res.raw.includes(made.code), "the plaintext code came back");
    assert.ok(!res.raw.includes(made.code.replace("-", "")), "the plaintext code came back");
    assert.ok(!/[0-9a-f]{64}/.test(res.raw), "a hash came back");
    assert.ok(Array.isArray(res.body.members));
    // The AI line: on or off, and which models — never the key.
    assert.equal(res.body.ai.configured, Boolean(process.env.ANTHROPIC_API_KEY));
    assert.equal(res.body.ai.sleeveModel, "claude-haiku-5-5");
    assert.ok(typeof res.body.ai.rankingModel === "string" && res.body.ai.rankingModel.length > 0);
    if (process.env.ANTHROPIC_API_KEY) assert.ok(!res.raw.includes(process.env.ANTHROPIC_API_KEY), "the key came back");
  });

  await check("a live code passes the door (and is only spent after Discogs)", async () => {
    // Discogs is unreachable from CI, so a good code gets as far as asking it
    // for a request token and fails there — which is the proof it passed.
    const res = await submitCode(made.code.toLowerCase());
    assert.ok(
      !/invite_invalid/.test(res.location),
      `a live code was refused at the door: ${res.status} ${res.location}`,
    );
    const list = await admin.call("/api/admin/invites");
    assert.equal(
      list.body.invites.find((i) => i.id === made.id).status,
      "live",
      "checking a code at the door must not spend it",
    );
  });

  await check("a revoked code is dead at the door", async () => {
    const res = await admin.call(`/api/admin/invites/${made.id}`, { method: "DELETE" });
    assert.equal(res.status, 200);
    const again = await admin.call(`/api/admin/invites/${made.id}`, { method: "DELETE" });
    assert.equal(again.status, 404, "revoking twice should find nothing");
    const door = await submitCode(made.code);
    assert.match(door.location, /auth_error=invite_invalid/);
  });

  await check("a member can be removed: signed out now, and stays out", async () => {
    const leaver = actor(`leaver_${randomBytes(4).toString("hex")}`);
    assert.equal((await leaver.call("/api/playlists")).status, 200);

    const members = await admin.call("/api/admin/invites");
    const row = members.body.members.find((m) => m.username === leaver.username);
    assert.ok(row, "the member is listed");

    const removed = await admin.call(`/api/admin/members/${row.id}`, { method: "DELETE" });
    assert.equal(removed.status, 200);

    const after = await leaver.call("/api/playlists");
    assert.equal(after.status, 401);
    assert.equal(after.body?.error?.code, "session_revoked");

    // Even a cookie sealed with the new version is refused: the flag, not
    // just the version, keeps them out.
    const forged = actor(leaver.username, 2);
    const again = await forged.call("/api/playlists", { cookie: forged.cookie });
    assert.equal(again.status, 401);
  });

  await check("an admin cannot be removed, even by themselves", async () => {
    const members = await admin.call("/api/admin/invites");
    const me = members.body.members.find((m) => m.username === admin.username);
    assert.ok(me);
    const res = await admin.call(`/api/admin/members/${me.id}`, { method: "DELETE" });
    assert.equal(res.status, 404);
    assert.equal((await admin.call("/api/playlists")).status, 200);
  });

  await check("a malformed id is a 400, not a query", async () => {
    const res = await admin.call("/api/admin/invites/1%20OR%201=1", { method: "DELETE" });
    assert.equal(res.status, 400);
  });
}

console.log("\nchat encryption administration");

await check("the encryption admin routes are a 404 to a member", async () => {
  assert.equal((await mallory.call("/api/admin/encryption")).status, 404);
  assert.equal(
    (await mallory.call("/api/admin/encryption", { method: "POST", body: { action: "seal-older" } })).status,
    404,
  );
});

if (admin) {
  await check("status: a configured key, its public id only, and counts", async () => {
    const res = await admin.call("/api/admin/encryption");
    assert.equal(res.status, 200);
    assert.equal(res.body.configured, true, "CHAT_MASTER_KEY must be set for the API tests");
    assert.match(res.body.currentKeyId, /^[A-Za-z0-9_-]{16}$/);
    assert.equal(typeof res.body.messages.sealed, "number");
    const raw = JSON.stringify(res.body);
    assert.ok(!raw.includes(process.env.CHAT_MASTER_KEY ?? "no-key-in-env"), "never the key itself");
  });

  await check("actions need CSRF and a known action", async () => {
    assert.equal(
      (await admin.call("/api/admin/encryption", { method: "POST", body: { action: "seal-older" }, csrfToken: "wrong" })).status,
      403,
    );
    assert.equal((await admin.call("/api/admin/encryption", { method: "POST", body: { action: "decrypt-all" } })).status, 400);
    assert.equal((await admin.call("/api/admin/encryption", { method: "POST", body: { action: "rewrap", key: "x" } })).status, 400);
  });

  const sql = await db();
  if (!sql) {
    console.log("  skip sealing older messages (no local DATABASE_URL)");
  } else {
    await check("messages from before encryption are read as before, then sealed in place", async () => {
      // A shared playlist with a chat written by the old code: plaintext rows.
      const created = await admin.call("/api/playlists", {
        method: "POST",
        body: { name: "From before", entries: [clip(7001, "kkkkkkkkkkk")] },
      });
      assert.equal(created.status, 201);
      const id = created.body.playlist.id;
      const [{ id: adminId }] = (await sql.query(`SELECT id::text AS id FROM users WHERE username_key = lower($1)`, [admin.username])).rows;

      await sql.query(`ALTER TABLE playlist_messages DROP CONSTRAINT IF EXISTS playlist_messages_sealed_required`);
      try {
        await sql.query(
          `INSERT INTO playlist_messages (playlist_id, author_id, kind, body, meta) VALUES
             ($1, $2, 'text', 'Written before encryption', NULL),
             ($1, $2, 'added', 'added Older Record', '{"clipKey":"7001:kkkkkkkkkkk","title":"Older Record"}'::jsonb)`,
          [id, adminId],
        );
        const before = (await admin.call(`/api/playlists/${id}/messages`)).body.messages;
        assert.deepEqual(before.map((m) => m.body).sort(), ["Written before encryption", "added Older Record"]);

        const status = (await admin.call("/api/admin/encryption")).body;
        assert.ok(status.messages.plaintext >= 2);
        assert.equal(status.plaintextRefused, false);

        const res = await admin.call("/api/admin/encryption", { method: "POST", body: { action: "seal-older" } });
        assert.equal(res.status, 200);
        assert.ok(res.body.result.sealed >= 2);
        assert.equal(res.body.result.remaining, 0);
        assert.equal(res.body.status.messages.plaintext, 0);

        const rows = (await sql.query(`SELECT body, meta, sealed FROM playlist_messages WHERE playlist_id = $1`, [id])).rows;
        for (const row of rows) {
          assert.equal(row.body, null);
          assert.equal(row.meta, null);
          assert.equal(row.sealed.includes(Buffer.from("Older Record")), false);
        }
        const after = (await admin.call(`/api/playlists/${id}/messages`)).body.messages;
        assert.deepEqual(after.map((m) => m.body).sort(), ["Written before encryption", "added Older Record"], "same text, now sealed");
        assert.equal(after.find((m) => m.kind === "added").meta.title, "Older Record");
      } finally {
        // Re-add the lock exactly as db/schema.sql does once nothing is plaintext.
        await sql.query(`ALTER TABLE playlist_messages ADD CONSTRAINT playlist_messages_sealed_required CHECK (sealed IS NOT NULL)`);
        await admin.call(`/api/playlists/${id}`, { method: "DELETE" });
      }
    });

    await check("once locked, the database itself refuses a plaintext message", async () => {
      assert.equal((await admin.call("/api/admin/encryption")).body.plaintextRefused, true);
      const created = await admin.call("/api/playlists", { method: "POST", body: { name: "Locked", entries: [] } });
      const id = created.body.playlist.id;
      try {
        await assert.rejects(
          sql.query(`INSERT INTO playlist_messages (playlist_id, kind, body) VALUES ($1, 'text', 'plain')`, [id]),
          (error) => error.code === "23514",
          "check_violation",
        );
      } finally {
        await admin.call(`/api/playlists/${id}`, { method: "DELETE" });
      }
    });

    await check("the lock waits for a sealed row: running the block before a deploy can't lock out the code still live", async () => {
      // The block exactly as an operator pastes it into the SQL editor.
      const schema = readFileSync(join(here, "..", "db", "schema.sql"), "utf8");
      const start = schema.indexOf("-- Chat encryption at rest");
      assert.ok(start > 0, "the block is in db/schema.sql");
      const block = schema.slice(start);
      const locked = async () =>
        (await sql.query(`SELECT 1 FROM pg_constraint WHERE conname = 'playlist_messages_sealed_required'`)).rows.length > 0;

      const created = await admin.call("/api/playlists", { method: "POST", body: { name: "Rollout", entries: [] } });
      const id = created.body.playlist.id;
      // One transaction, rolled back: the chat table is emptied and the lock
      // dropped only inside it. No API calls in here — the ALTERs hold the
      // table until the rollback.
      await sql.query("BEGIN");
      try {
        await sql.query(`ALTER TABLE playlist_messages DROP CONSTRAINT IF EXISTS playlist_messages_sealed_required`);
        await sql.query(`DELETE FROM playlist_messages`);

        await sql.query(block);
        assert.equal(await locked(), false, "no chat yet: the old code may be the one running");

        await sql.query(`INSERT INTO playlist_messages (playlist_id, kind, body) VALUES ($1, 'text', 'from the old code')`, [id]);
        await sql.query(block);
        assert.equal(await locked(), false, "plaintext left: not yet");

        await sql.query(`INSERT INTO playlist_messages (playlist_id, kind, sealed) VALUES ($1, 'text', $2)`, [id, randomBytes(64)]);
        await sql.query(block);
        assert.equal(await locked(), false, "sealed rows, but plaintext still left: not yet");

        await sql.query(`DELETE FROM playlist_messages WHERE sealed IS NULL`);
        await sql.query(block);
        assert.equal(await locked(), true, "all sealed, and the new code is live: locked");

        await sql.query(block);
        assert.equal(await locked(), true, "and a re-run changes nothing");
      } finally {
        await sql.query("ROLLBACK");
        await admin.call(`/api/playlists/${id}`, { method: "DELETE" });
      }
      assert.equal(await locked(), true, "the real table is untouched");
    });

    await check("a key wrapped by a master key that's no longer configured is reported, not guessed at", async () => {
      const created = await admin.call("/api/playlists", { method: "POST", body: { name: "Orphan key", entries: [] } });
      const id = created.body.playlist.id;
      try {
        await sql.query(
          `INSERT INTO playlist_chat_keys (playlist_id, kek_id, wrapped_key) VALUES ($1, 'AAAAAAAAAAAAAAAA', $2)`,
          [id, Buffer.alloc(61, 7)],
        );
        const status = (await admin.call("/api/admin/encryption")).body;
        assert.ok(status.playlistKeys.missing >= 1);
        const rewrap = await admin.call("/api/admin/encryption", { method: "POST", body: { action: "rewrap" } });
        assert.equal(rewrap.status, 200);
        assert.ok(rewrap.body.result.missing >= 1, "left alone and counted, never replaced");
      } finally {
        await admin.call(`/api/playlists/${id}`, { method: "DELETE" });
      }
    });
  }
}

await dbClient?.end();

console.log(
  failures === 0
    ? `\nAll ${ran} API tests passed.\n`
    : `\n${failures} of ${ran} API tests failed.\n`,
);
process.exit(failures === 0 ? 0 : 1);
