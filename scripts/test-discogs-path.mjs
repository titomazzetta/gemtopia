/**
 * Discogs path tests.
 *
 *   npm run test:discogs-path
 *
 * The Discogs client signs requests with a person's token, so where those
 * requests can go is worth pinning twice: once as rules (lib/discogsPath.ts),
 * and once as a reading of the client's own source, so that a path built from
 * a raw value cannot come back unnoticed.
 *
 * The rules: an id is a positive whole number or there is no request;
 * anything that varies is one encoded segment; and the address is parsed back
 * and must be api.discogs.com and the very path that was written.
 *
 * Why this exists: in November 2026 CodeQL learned to follow a value through
 * a zod schema, and reported that a release id from a request body reaches
 * the URL of a signed request. It was right about the flow, and could not
 * know the schema only lets a positive integer through. The honest fix was
 * not to argue with it but to stop depending on the caller: the client now
 * checks for itself, and these tests are what hold it to that.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  DISCOGS_API_ORIGIN,
  DiscogsPathError,
  apiUrl,
  countParam,
  idSegment,
  nameSegment,
} from "../src/lib/discogsPath.ts";

let ran = 0;
let failed = 0;
function check(name, fn) {
  ran += 1;
  try {
    fn();
  } catch (error) {
    failed += 1;
    console.error(`FAIL  ${name}\n      ${error.message}`);
  }
}

const refuses = (fn, what) =>
  assert.throws(fn, (error) => error instanceof DiscogsPathError, `${what} was let through`);

/** A value named for a failure message; some of these cannot be turned into JSON or a string. */
function show(value) {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "symbol") return "a symbol";
  if (value !== null && typeof value === "object") return Array.isArray(value) ? "an array" : "an object";
  return String(value);
}

// Built from numbers, so no control or invisible character ever sits in this file.
const cp = (...codes) => String.fromCodePoint(...codes);
const NUL = cp(0x0), TAB = cp(0x9), LF = cp(0xa), CR = cp(0xd), DEL = cp(0x7f);
const RLO = cp(0x202e), ZWSP = cp(0x200b), LONE_HIGH = cp(0xd83d), BACKSLASH = cp(0x5c);

/* ---- ids ---- */

check("an id is a positive whole number, and comes out as its digits", () => {
  assert.equal(idSegment(1), "1");
  assert.equal(idSegment(249504), "249504");
  assert.equal(idSegment(Number.MAX_SAFE_INTEGER), "9007199254740991");
  for (const id of [1, 42, 1e9, Number.MAX_SAFE_INTEGER]) assert.match(idSegment(id), /^[1-9][0-9]*$/);
});

check("anything that is not a positive whole number is refused, whatever its type says", () => {
  const notIds = [
    0, -1, -0, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY,
    1e21, // prints as "1e+21"
    Number.MAX_SAFE_INTEGER + 1,
    "42", "1/../2", "1?x=1", "", " 7", "7 ",
    null, undefined, true, false, [], [7], {}, { valueOf: () => 7 }, 7n, new Number(7), Symbol.for("7"),
  ];
  for (const value of notIds) refuses(() => idSegment(value), `id ${show(value)}`);
});

/* ---- names ---- */

check("a name is one segment: whatever could end it or extend it is encoded", () => {
  assert.equal(nameSegment("some.dj"), "some.dj");
  assert.equal(nameSegment("Tito_M-99"), "Tito_M-99");
  assert.equal(nameSegment("a b"), "a%20b");
  assert.equal(nameSegment("a/b"), "a%2Fb");
  assert.equal(nameSegment(`a${BACKSLASH}b`), "a%5Cb");
  assert.equal(nameSegment("a?b#c"), "a%3Fb%23c");
  assert.equal(nameSegment("a&b=c"), "a%26b%3Dc");
  assert.equal(nameSegment("a@evil.example"), "a%40evil.example");
  // An escape that arrives already written is escaped again, never honoured.
  assert.equal(nameSegment("%2F"), "%252F");
  assert.equal(nameSegment("%2e%2e"), "%252e%252e");
  assert.equal(nameSegment(cp(0xe9)), "%C3%A9");
  assert.equal(nameSegment(`a${RLO}b${ZWSP}`), "a%E2%80%AEb%E2%80%8B");
  // Dots inside a longer name are just dots.
  assert.equal(nameSegment("..a"), "..a");
  assert.equal(nameSegment("a.."), "a..");
});

check("a name that is empty, a dot segment, not text, or holds a control character is refused", () => {
  for (const name of ["", ".", "..", `a${LF}b`, `a${CR}b`, `a${TAB}b`, `${NUL}`, `a${DEL}`, `a${LONE_HIGH}`, 7, null, undefined, ["a"], { toString: () => "a" }]) {
    refuses(() => nameSegment(name), `name ${show(name)}`);
  }
});

/* ---- counts ---- */

check("a count is a whole number from 1 to its limit", () => {
  assert.equal(countParam(1, 100), "1");
  assert.equal(countParam(100, 100), "100");
  for (const value of [0, 101, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "5", null, undefined, 5n]) {
    refuses(() => countParam(value, 100), `count ${show(value)}`);
  }
});

/* ---- the address ---- */

check("the address of a path is the one origin and that exact path", () => {
  assert.equal(DISCOGS_API_ORIGIN, "https://api.discogs.com");
  const user = nameSegment("some.dj");
  const paths = [
    "/oauth/identity",
    "/oauth/request_token",
    "/oauth/access_token",
    `/users/${user}/collection/folders/0/releases?page=${countParam(3, 100000)}&per_page=${countParam(100, 100)}&sort=added&sort_order=desc`,
    `/users/${user}/collection/folders`,
    `/users/${user}/wants?page=1&per_page=100&sort=added&sort_order=desc`,
    `/users/${user}/wants/${idSegment(249504)}`,
    `/users/${user}/collection/folders/1/releases/${idSegment(249504)}`,
    `/releases/${idSegment(249504)}`,
    `/artists/${idSegment(12)}/releases?per_page=60&page=2&sort=year&sort_order=desc`,
    `/labels/${idSegment(34)}/releases?per_page=80&page=1`,
    `/masters/${idSegment(56)}/versions?per_page=50&page=1`,
    `/database/search?${new URLSearchParams({ type: "release", per_page: "50", page: "1", q: "it's a 12\" / B-side & more #1?", artist: `Mr. Fingers ${cp(0xe9)}` })}`,
  ];
  for (const path of paths) {
    const address = apiUrl(path);
    assert.equal(address, `https://api.discogs.com${path}`);
    const parsed = new URL(address);
    assert.equal(parsed.origin, "https://api.discogs.com");
    assert.equal(parsed.pathname + parsed.search, path);
  }
});

check("a path that would change the host, the port or the credentials is refused", () => {
  // Each of these, glued onto the origin, names somewhere else.
  for (const path of ["@evil.example/x", ".evil.example/x", ":8080/x", ":x@evil.example/", "evil", "", "//evil.example/x", `/${BACKSLASH}evil.example/x`, `${BACKSLASH}${BACKSLASH}evil.example`, "https://evil.example/x", "?x", "#x"]) {
    refuses(() => apiUrl(path), `path ${JSON.stringify(path)}`);
  }
});

check("a path the URL parser would tidy is refused: what is signed must be what was written", () => {
  for (const path of [
    "/a/../b", "/../a", "/a/..", "/./a", "/a/.", "/a/%2e%2e/b", "/a/%2E/b", "/a/.%2e/b",
    `/a${BACKSLASH}b`, `/a${TAB}b`, `/a${LF}b`, `/a${CR}b`, "/a b", "/a#b", "/a?b#c", "/a?", "/a?q='x'", `/a/${cp(0xe9)}`, "/a\"b", "/a<b>", "/a{b}", "/a`b",
  ]) {
    refuses(() => apiUrl(path), `path ${JSON.stringify(path)}`);
  }
  for (const notText of [null, undefined, 7, ["/a"], { toString: () => "/a" }]) refuses(() => apiUrl(notText), "a path that is not text");
});

check("no name, however hostile, moves a request off the host or out of its segment", () => {
  // A small fixed alphabet of everything a URL treats as structure, and a
  // seeded generator: the same four thousand names every run.
  const alphabet = ["/", BACKSLASH, "?", "#", "@", ":", ".", "..", "%", "%2f", "%2e", "%00", "&", "=", ";", "+", " ", "a", "Z", "0", "-", "_", "~", "!", "'", "(", ")", "*", cp(0xe9), cp(0x1f4bf), RLO, ZWSP, "evil.example", "//", "http://"];
  let seed = 0x2f6e2b1;
  const next = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0);
  let built = 0;
  for (let i = 0; i < 4000; i += 1) {
    const length = 1 + (next() % 6);
    let name = "";
    for (let j = 0; j < length; j += 1) name += alphabet[next() % alphabet.length];
    let segment;
    try {
      segment = nameSegment(name);
    } catch (error) {
      assert.ok(error instanceof DiscogsPathError, `an unexpected error for ${JSON.stringify(name)}: ${error}`);
      assert.ok(name === "." || name === "..", `${JSON.stringify(name)} was refused for no stated reason`);
      continue;
    }
    built += 1;
    const address = apiUrl(`/users/${segment}/wants/${idSegment(1 + (next() % 1e6))}`);
    const parsed = new URL(address);
    assert.equal(parsed.origin, "https://api.discogs.com", `${JSON.stringify(name)} moved the request to ${parsed.origin}`);
    assert.equal(parsed.search, "", `${JSON.stringify(name)} grew a query`);
    assert.equal(parsed.hash, "");
    const parts = parsed.pathname.split("/");
    assert.equal(parts.length, 5, `${JSON.stringify(name)} changed the shape of the path: ${parsed.pathname}`);
    assert.deepEqual([parts[1], parts[3]], ["users", "wants"]);
    assert.equal(decodeURIComponent(parts[2]), name, "the name did not survive as itself");
    assert.match(parts[4], /^[1-9][0-9]*$/);
  }
  assert.ok(built > 3500, `only ${built} names were built: the generator is not exercising the rules`);
});

/* ---- the client's own source ---- */

/** Comments stripped: these read code, and the comments name what is forbidden. */
const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const client = stripComments(readFileSync("src/lib/discogs.ts", "utf8"));

function sourceFiles(dir) {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    return statSync(full).isDirectory() ? sourceFiles(full) : /\.tsx?$/.test(entry) ? [full] : [];
  });
}

check("the API's origin is written in one file, and the client never spells an address", () => {
  // The host, read out of the one place it is written. (Not spelled here as a
  // literal: this looks for text in source files, it does not vet a URL, and
  // a host name inside `includes()` is exactly what a scanner takes for one.)
  const apiHost = new URL(DISCOGS_API_ORIGIN).host;
  for (const file of sourceFiles("src")) {
    if (file === join("src", "lib", "discogsPath.ts")) continue;
    const code = stripComments(readFileSync(file, "utf8"));
    assert.ok(!code.includes(apiHost), `${file} writes the API's host itself`);
    assert.ok(!/\bDISCOGS_API_ORIGIN\b/.test(code), `${file} builds on the origin instead of asking apiUrl`);
  }
});

check("the client makes a request in two places, and both take their address from apiUrl", () => {
  const fetches = client.match(/\bfetch\([^,)]*/g) ?? [];
  assert.deepEqual(fetches, ["fetch(address", "fetch(address"], `fetch is called as: ${fetches.join(" | ")}`);
  const addresses = client.match(/\b(?:const|let|var)\s+address\b[^;]*;/g) ?? [];
  assert.deepEqual(addresses, ["const address = apiUrl(path);", "const address = apiUrl(path);"], `address is declared as: ${addresses.join(" | ")}`);
  // And nothing reassigns it on the way.
  assert.ok(!/\baddress\s*(?:\+?=)(?!=)/.test(client.replace(/const address = apiUrl\(path\);/g, "")), "address is assigned somewhere else");
});

/** Every template literal in the client that is an upstream path: it starts with "/". */
function pathTemplates() {
  return [...client.matchAll(/`(\/[^`]*)`/g)].map((match) => match[1]);
}

check("every path in the client is built from checked parts and nothing else", () => {
  const templates = pathTemplates();
  assert.ok(templates.length >= 11, `only ${templates.length} path templates were found: the reading has gone wrong`);
  const segment = /^\$\{(?:nameSegment\(username\)|idSegment\((?:releaseId|artistId|labelId|masterId)\))\}$/;
  const queryPart = /^\$\{(?:countParam\((?:page|perPage), MAX_(?:PER_)?PAGE\)|safePage\(page\)|query\.toString\(\))\}$/;
  for (const template of templates) {
    const [path, ...rest] = template.split("?");
    const query = rest.join("?");
    for (const slot of path.match(/\$\{[^}]*\}/g) ?? []) {
      assert.match(slot, segment, `a path interpolates ${slot} in \`${template}\``);
    }
    for (const slot of query.match(/\$\{[^}]*\}/g) ?? []) {
      assert.match(slot, queryPart, `a query interpolates ${slot} in \`${template}\``);
    }
    // Between the slots a path is only ever lower-case words, digits and slashes.
    assert.match(path.replace(/\$\{[^}]*\}/g, "x"), /^(?:\/[a-z0-9_]+)+$/, `an unexpected shape: \`${template}\``);
  }
});

check("nothing is glued onto a path except its own query, and no caller hands over an address", () => {
  // The two listings join a path to its query with +. Both halves are
  // templates the check above has read; the right-hand one starts with "?".
  const joins = [...client.matchAll(/`\/[^`]*`\s*\+\s*(`[^`]*`|[^`\s])/g)].map((match) => match[1]);
  assert.equal(joins.length, 2, `${joins.length} joins onto a path`);
  for (const right of joins) assert.match(right, /^`\?/, `a path is joined to ${right.slice(0, 40)}`);
  assert.ok(!/(?:signedFetch|getJson|writeRequest)\(\s*(?:"[A-Z]+",\s*)?[`"]https?:/.test(client), "a caller passes a full address");
  assert.ok(!/\$\{API\}|\bAPI\s*\+/.test(client), "the old origin constant is back");
});

check("every function that takes an id or a name passes it through its check before the request", () => {
  // Parameter names the client uses for things that end up in a path.
  for (const name of ["releaseId", "artistId", "labelId", "masterId", "username"]) {
    const raw = new RegExp("\\$\\{" + name + "\\}");
    assert.ok(!raw.test(client), `\${${name}} is interpolated raw`);
  }
  assert.ok(!/encodeURIComponent\(/.test(client), "the client encodes by hand instead of using nameSegment or idSegment");
});

console.log(`${ran - failed}/${ran} Discogs path tests passed`);
if (failed) process.exit(1);
