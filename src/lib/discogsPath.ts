/**
 * Addresses on api.discogs.com, and the second lock on what goes into one.
 *
 * Every route validates what it is given before it calls the Discogs client:
 * a release id is a positive integer by the time it leaves a route. That is
 * the first lock, and it is the only one a code scanner cannot see, because
 * a scanner follows a value through a schema without knowing what the schema
 * allows. More to the point, it is a lock held by the caller. A client that
 * signs requests with a person's Discogs token should not depend on every
 * future route remembering to check.
 *
 * So the client checks for itself, here, in three rules:
 *
 *   1. **An id is a positive whole number, or there is no request.** Not
 *      `NaN`, not `1.5`, not `1e21` (which prints as `1e+21`), not a string
 *      that happens to hold digits. TypeScript's `number` promises none of
 *      that at run time.
 *   2. **Anything that varies is one encoded segment.** A segment cannot hold
 *      a `/`, a `?` or a `#`, so it cannot become a different path, grow a
 *      query, or end the path early; and it is never `.` or `..`, which the
 *      encoding leaves alone and a URL parser would act on. For a checked id
 *      the encoding changes nothing. It is applied anyway so the rule has no
 *      exceptions, and because it is the form static analysis recognises:
 *      `encodeURIComponent` is where CodeQL's request-forgery query stops
 *      following a value.
 *   3. **The address is parsed back before it is used.** `apiUrl` builds the
 *      URL, has the platform's own parser read it, and refuses unless that
 *      parser sees exactly the origin and exactly the path that were meant:
 *      no other host, no port, no credentials, no fragment, nothing the
 *      parser tidied away. It is the one place the origin is written, and
 *      both of the client's `fetch` calls take their address from it.
 *
 * None of this changes a request the app makes today; it changes what the
 * client would do with a value it should never have been handed.
 *
 * Pure, and free of `server-only`, so `scripts/test-discogs-path.mjs` can
 * import it. That test also reads `discogs.ts` and fails if a path there is
 * ever built from a raw value again.
 */

/** The only origin the Discogs client talks to. */
export const DISCOGS_API_ORIGIN = "https://api.discogs.com";

/** A value was refused before any request was made. A bug in a caller, or an attack. */
export class DiscogsPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiscogsPathError";
  }
}

/**
 * A Discogs id — release, master, artist or label — as one path segment.
 *
 * `unknown`, not `number`: this is the run-time check, so it does not take
 * the compiler's word for what it was handed.
 */
export function idSegment(id: unknown): string {
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) {
    throw new DiscogsPathError("A Discogs id must be a positive whole number.");
  }
  return encodeURIComponent(String(id));
}

/**
 * A name — a Discogs username — as one path segment.
 *
 * Usernames come from Discogs' own identity endpoint, by way of the sealed
 * session, never from a request. They are checked here all the same.
 */
export function nameSegment(name: unknown): string {
  if (typeof name !== "string" || name === "" || name === "." || name === "..") {
    throw new DiscogsPathError("A name in a Discogs path must be a non-empty string that is not a dot segment.");
  }
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      throw new DiscogsPathError("A name in a Discogs path cannot hold control characters.");
    }
  }
  try {
    return encodeURIComponent(name);
  } catch {
    // A lone surrogate: not a string that can be sent anywhere.
    throw new DiscogsPathError("A name in a Discogs path must be well-formed text.");
  }
}

/**
 * A page number or a page size for a query string: a whole number from 1 to
 * `max`, or there is no request.
 */
export function countParam(value: unknown, max: number): string {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new DiscogsPathError(`A count in a Discogs query must be a whole number from 1 to ${max}.`);
  }
  return String(value);
}

/**
 * The address for a path on api.discogs.com — and the proof that it is the
 * address that was meant.
 *
 * `path` starts with one `/` and may carry a query. The URL is parsed back
 * and must come out with this origin, no credentials, no fragment, and the
 * very path and query that went in. A parser that changed anything (dropped
 * a `..`, swallowed a tab, read a `\` as a `/`, moved a `#` into a fragment)
 * has shown that the string did not mean what its builder thought, and the
 * request is not made.
 */
export function apiUrl(path: unknown): string {
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) {
    throw new DiscogsPathError("A Discogs path must start with a single slash.");
  }
  let url: URL;
  try {
    url = new URL(DISCOGS_API_ORIGIN + path);
  } catch {
    throw new DiscogsPathError("That is not a path a URL can hold.");
  }
  if (
    url.origin !== DISCOGS_API_ORIGIN ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== "" ||
    url.pathname + url.search !== path
  ) {
    throw new DiscogsPathError("A Discogs path must stay on api.discogs.com, exactly as it was written.");
  }
  return url.href;
}
