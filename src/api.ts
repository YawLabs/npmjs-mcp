/**
 * npm registry API client — supports both public (read-only) and authenticated endpoints.
 *
 * Config (all optional):
 *   - NPM_TOKEN                — bearer token for authenticated endpoints
 *   - NPM_REGISTRY             — alternate registry URL (defaults to https://registry.npmjs.org)
 *   - NPM_REQUEST_TIMEOUT_MS   — per-request timeout (defaults to 30000)
 *   - NPM_RETRY_BACKOFF_MS     — base backoff between retries (defaults to 500; set to 0 to disable backoff entirely, e.g. in tests)
 *   - DEBUG=npmjs-mcp          — emit one-line request traces on stderr (tokens never logged)
 *
 * Base URLs:
 *   - registry             — package metadata, search, security, auth (override via NPM_REGISTRY)
 *   - api.npmjs.org        — download statistics (npm-specific, not overrideable)
 *   - replicate.npmjs.com  — CouchDB changes feed (npm-specific, not overrideable)
 *
 * Retry policy, by request shape:
 *   - Idempotent reads (GET, and the read-only audit POSTs) retry on 429/502/503/504
 *     and on network errors, up to 2 times with exponential backoff, honoring
 *     Retry-After (clamped to 30s).
 *   - Writes (PUT/POST/DELETE that mutate) retry ONLY on 429/503 -- the statuses that
 *     mean "I did not process this". They are never retried after a network error or
 *     timeout, because the registry may have applied the change and lost the response.
 */

const DEFAULT_REGISTRY_URL = "https://registry.npmjs.org";
const DOWNLOADS_URL = "https://api.npmjs.org";
const REPLICATE_URL = "https://replicate.npmjs.com";
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_BACKOFF_MS = 500;
const MAX_RETRIES = 2;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
/**
 * Statuses safe to retry when the request is NOT idempotent (a real write).
 * 429 and 503 are explicit "I did not process this" refusals. 502 and 504 come
 * from a gateway and can mean the origin DID apply the write before the
 * response was lost -- retrying those re-sends a mutation the registry already
 * performed, which then surfaces as a spurious 409 (stale _rev) on the retry.
 */
const WRITE_RETRYABLE_STATUSES = new Set([429, 503]);
/**
 * Ceiling on a server-supplied Retry-After wait. Without it a `Retry-After: 300`
 * parks a tool call for 5 minutes per attempt -- an order of magnitude past the
 * 30s request timeout, with no way for the caller to interrupt.
 */
const MAX_RETRY_AFTER_MS = 30_000;
const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export interface ApiResponse<T = unknown> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
}

// ─── Env-driven config ──────────────────────────────────

function getRegistryUrl(): string {
  return (process.env.NPM_REGISTRY || DEFAULT_REGISTRY_URL).replace(/\/+$/, "");
}

function getTimeoutMs(): number {
  const raw = process.env.NPM_REQUEST_TIMEOUT_MS;
  if (!raw) return DEFAULT_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_MS;
}

/**
 * Compute the exponential backoff wait for a given retry attempt.
 * NPM_RETRY_BACKOFF_MS=0 is an intentional no-delay escape hatch (used by
 * tests to avoid real sleeps); 0 * 2^n is still 0, so no clamping is applied.
 */
function getBackoffMs(attempt: number): number {
  const raw = process.env.NPM_RETRY_BACKOFF_MS;
  const parsed = raw !== undefined ? Number(raw) : Number.NaN;
  const base = Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_BACKOFF_MS;
  return base * 2 ** attempt;
}

function debugEnabled(): boolean {
  const v = process.env.DEBUG;
  return v === "npmjs-mcp" || v === "*";
}

function debug(msg: string): void {
  if (debugEnabled()) console.error(`[npmjs-mcp] ${msg}`);
}

// ─── Identifier validation ──────────────────────────────
// Applied at tool boundaries so malformed input surfaces an actionable error
// client-side instead of an opaque 404 from the registry.

const PACKAGE_NAME_MAX_LENGTH = 214;
const PACKAGE_NAME_PATTERN = /^(?:@[a-zA-Z0-9][a-zA-Z0-9\-_.]*\/)?[a-zA-Z0-9][a-zA-Z0-9\-_.]*$/;
const IDENT_MAX_LENGTH = 214;
const IDENT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9\-_.]*$/;

/**
 * Validate an npm package name. Returns an error message if invalid, null if safe.
 * Intentionally permissive (allows mixed case) to accept legacy uppercase packages.
 */
export function validatePackageName(name: string): string | null {
  if (typeof name !== "string" || name.length === 0) return "Package name is empty";
  if (name.length > PACKAGE_NAME_MAX_LENGTH) {
    return `Package name exceeds ${PACKAGE_NAME_MAX_LENGTH} characters (got ${name.length}).`;
  }
  if (!PACKAGE_NAME_PATTERN.test(name)) {
    return `Invalid package name '${name}'. Names must start with an alphanumeric character and contain only [a-zA-Z0-9-_.], optionally prefixed with '@scope/' for scoped packages.`;
  }
  return null;
}

function validateIdent(value: string, label: string): string | null {
  if (typeof value !== "string" || value.length === 0) return `${label} is empty`;
  if (value.length > IDENT_MAX_LENGTH) return `${label} exceeds ${IDENT_MAX_LENGTH} characters`;
  if (!IDENT_PATTERN.test(value)) {
    return `Invalid ${label.toLowerCase()} '${value}'. Must start alphanumeric and contain only [a-zA-Z0-9-_.].`;
  }
  return null;
}

/** Validate an npm scope or org name. Accepts the leading `@` optionally. */
export function validateScope(scope: string): string | null {
  return validateIdent(scope.replace(/^@/, ""), "Scope");
}

/** Validate an npm username. Accepts the leading `@` optionally. */
export function validateUsername(username: string): string | null {
  return validateIdent(username.replace(/^@/, ""), "Username");
}

/** Validate an npm team name (no `@` prefix). */
export function validateTeam(team: string): string | null {
  return validateIdent(team, "Team name");
}

/** Validate a dist-tag name. Same charset as other idents. */
export function validateTag(tag: string): string | null {
  return validateIdent(tag, "Tag name");
}

const DOWNLOAD_PERIOD_KEYWORDS = new Set(["last-day", "last-week", "last-month", "last-year"]);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Validate a downloads-API period. The period is interpolated into the request
 * PATH, so an unvalidated value re-points the call at a different endpoint
 * (`last-week/../../-/v1/search` and friends). Accepts the documented keywords,
 * a single ISO date, or an ISO date range.
 */
export function validatePeriod(period: string): string | null {
  if (typeof period !== "string" || period.length === 0) return "Period is empty";
  if (DOWNLOAD_PERIOD_KEYWORDS.has(period)) return null;
  const [start, end, ...rest] = period.split(":");
  if (rest.length > 0)
    return `Invalid period '${period}'. A date range takes exactly two dates ('YYYY-MM-DD:YYYY-MM-DD').`;
  if (ISO_DATE.test(start) && (end === undefined || ISO_DATE.test(end))) return null;
  return (
    `Invalid period '${period}'. Use one of ${[...DOWNLOAD_PERIOD_KEYWORDS].join(", ")}, ` +
    `a single date ('YYYY-MM-DD'), or a range ('YYYY-MM-DD:YYYY-MM-DD').`
  );
}

/**
 * URL-encode a package name for use in registry paths. Throws on invalid input.
 * Scoped packages are preserved with an unencoded `@` prefix as the registry requires.
 */
export function encPkg(name: string): string {
  const err = validatePackageName(name);
  if (err) throw new Error(err);
  return name.startsWith("@") ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name);
}

/** URL-encode a scope (without the `@` prefix). Throws on invalid input. */
export function encScope(scope: string): string {
  const err = validateScope(scope);
  if (err) throw new Error(err);
  return encodeURIComponent(scope.replace(/^@/, ""));
}

/** URL-encode a username (without the `@` prefix). Throws on invalid input. */
export function encUser(username: string): string {
  const err = validateUsername(username);
  if (err) throw new Error(err);
  return encodeURIComponent(username.replace(/^@/, ""));
}

/** URL-encode a team name. Throws on invalid input. */
export function encTeam(team: string): string {
  const err = validateTeam(team);
  if (err) throw new Error(err);
  return encodeURIComponent(team);
}

/** URL-encode a dist-tag name. Throws on invalid input. */
export function encTag(tag: string): string {
  const err = validateTag(tag);
  if (err) throw new Error(err);
  return encodeURIComponent(tag);
}

// ─── Auth ──────────────────────────────────────────────

export function isAuthenticated(): boolean {
  return !!process.env.NPM_TOKEN;
}

export function requireAuth<T = unknown>(): ApiResponse<T> | null {
  if (isAuthenticated()) return null;
  return {
    ok: false,
    status: 401,
    error:
      "No NPM_TOKEN configured. Set the NPM_TOKEN environment variable to use authenticated endpoints. " +
      "Create a Granular Access Token at https://www.npmjs.com/settings/~/tokens, with 2FA bypass enabled for headless writes " +
      "(classic tokens, including Automation tokens, were revoked in December 2025).",
  };
}

function authHeaders(): Record<string, string> {
  const token = process.env.NPM_TOKEN;
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// ─── HTTP request with retry/backoff on transient failures ────

/** Ceiling on a server-supplied Retry-After wait, in ms. Exported for tests. */
export const RETRY_AFTER_CEILING_MS = MAX_RETRY_AFTER_MS;

/**
 * Parse a Retry-After header (delta-seconds or HTTP-date) into a wait in ms,
 * clamped to MAX_RETRY_AFTER_MS. A registry under load can advertise a wait far
 * longer than any caller wants to block for; clamping keeps the total call
 * bounded while still respecting the server's backpressure signal.
 *
 * Exported purely so the clamp is assertable: driving it through `request()`
 * would mean a test that actually sleeps the clamped duration, since a parsed
 * Retry-After deliberately takes precedence over the zeroed test backoff.
 */
export function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.min(Math.max(0, date - Date.now()), MAX_RETRY_AFTER_MS);
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function request<T = unknown>(
  baseUrl: string,
  path: string,
  options?: { method?: string; headers?: Record<string, string>; body?: unknown; idempotent?: boolean },
): Promise<ApiResponse<T>> {
  const method = options?.method ?? "GET";
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...options?.headers,
  };

  let fetchBody: string | undefined;
  if (options?.body !== undefined) {
    headers["Content-Type"] = "application/json";
    fetchBody = JSON.stringify(options.body);
  }

  const url = `${baseUrl}${path}`;
  // Read-shaped POSTs (the advisory/audit lookup endpoints) opt in explicitly:
  // they mutate nothing, so the full GET retry policy is safe for them.
  const idempotent = options?.idempotent ?? IDEMPOTENT_METHODS.has(method);
  const retryableStatuses = idempotent ? RETRYABLE_STATUSES : WRITE_RETRYABLE_STATUSES;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const started = Date.now();
    try {
      const res = await fetch(url, {
        method,
        headers,
        body: fetchBody,
        signal: AbortSignal.timeout(getTimeoutMs()),
      });

      if (retryableStatuses.has(res.status) && attempt < MAX_RETRIES) {
        const retryAfter = parseRetryAfter(res.headers.get("Retry-After"));
        const waitMs = retryAfter ?? getBackoffMs(attempt);
        debug(`${method} ${url} -> ${res.status} retry in ${waitMs}ms (attempt ${attempt + 1}/${MAX_RETRIES + 1})`);
        // Drain body to free the connection before retrying
        try {
          await res.text();
        } catch {
          // ignore — drain is best-effort
        }
        await sleep(waitMs);
        continue;
      }

      const elapsed = Date.now() - started;

      if (!res.ok) {
        const errorBody = await res.text();
        debug(`${method} ${url} -> ${res.status} ${elapsed}ms`);
        return { ok: false, status: res.status, error: errorBody };
      }

      if (res.status === 204 || res.headers.get("content-length") === "0") {
        debug(`${method} ${url} -> ${res.status} ${elapsed}ms`);
        return { ok: true, status: res.status };
      }

      // Read as text first so a 2xx with chunked transfer-encoding and an
      // empty body (no content-length header set) returns success rather than
      // throwing inside res.json() and getting caught below as a "network
      // error" -- which would then retry a request the server already handled.
      const text = await res.text();
      debug(`${method} ${url} -> ${res.status} ${elapsed}ms`);
      if (text.length === 0) {
        return { ok: true, status: res.status };
      }
      // Parse inside its own try. A malformed body on a 2xx is a RESPONSE
      // defect, not a transport failure -- letting it fall into the catch below
      // would retry a request the registry already answered (and, on a write,
      // already applied). Report it against the real status instead.
      let data: T;
      try {
        data = JSON.parse(text) as T;
      } catch (parseErr) {
        const detail = parseErr instanceof Error ? parseErr.message : String(parseErr);
        debug(`${method} ${url} -> ${res.status} unparseable JSON body`);
        return {
          ok: false,
          status: res.status,
          error: `Registry returned HTTP ${res.status} with an unparseable JSON body: ${detail}`,
        };
      }
      return { ok: true, status: res.status, data };
    } catch (err) {
      const message = describeFetchError(err);
      // A network error or timeout on a write is ambiguous: the registry may
      // have applied the mutation and lost the response. Retrying re-sends it
      // with the same _rev, which comes back 409 and reads like a failure on an
      // operation that actually succeeded. Surface the ambiguity instead.
      if (!idempotent) {
        debug(`${method} ${url} -> network error on non-idempotent request, not retried: ${message}`);
        return {
          ok: false,
          status: 0,
          // State the POLICY, not the history: this request may already have
          // been retried on an earlier 429/503, so "was not retried" would be
          // false in that case. What is always true is that a transport failure
          // does not trigger a re-send for a mutating method.
          error: `${message} (${method} is not re-sent after a transport failure -- the registry may have already applied this change. Re-read the current state before retrying.)`,
        };
      }
      if (attempt < MAX_RETRIES) {
        const waitMs = getBackoffMs(attempt);
        debug(`${method} ${url} -> network error retry in ${waitMs}ms (${message})`);
        await sleep(waitMs);
        continue;
      }
      debug(`${method} ${url} -> network error: ${message}`);
      return { ok: false, status: 0, error: message };
    }
  }
  // Unreachable — loop body always returns or continues within bounds
  return { ok: false, status: 0, error: "unreachable" };
}

/**
 * A failed fetch, as one line that says what actually went wrong.
 *
 * fetch rejects with a generic TypeError -- "fetch failed", or "terminated"
 * when the body read dies -- and puts the reason on `cause`: a coded error such
 * as UND_ERR_CONNECT_TIMEOUT, UND_ERR_HEADERS_TIMEOUT, UND_ERR_SOCKET,
 * ECONNREFUSED, ENOTFOUND or an ERR_SSL_* TLS failure. Node and oam (0.18.0 on)
 * both have that shape, and the bare message tells the user nothing, so the
 * code and message of the cause are appended when they add something.
 */
export function describeFetchError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const cause = err instanceof Error ? (err as { cause?: unknown }).cause : undefined;
  if (!cause || typeof cause !== "object") return message;
  const { code, message: causeMessage } = cause as { code?: unknown; message?: unknown };
  const parts: string[] = [];
  if (typeof code === "string" && code !== "" && !message.includes(code)) parts.push(code);
  if (typeof causeMessage === "string" && causeMessage !== "" && causeMessage !== message && causeMessage !== code) {
    parts.push(causeMessage);
  }
  return parts.length > 0 ? `${message} (${parts.join(": ")})` : message;
}

// ─── Registry API (public) ──────────────────────────────

/** Fetch full packument (all versions, readme, maintainers, etc). */
export function registryGet<T = unknown>(path: string): Promise<ApiResponse<T>> {
  return request<T>(getRegistryUrl(), path);
}

/** Fetch abbreviated packument (deps-only, much smaller). */
export function registryGetAbbreviated<T = unknown>(path: string): Promise<ApiResponse<T>> {
  return request<T>(getRegistryUrl(), path, {
    headers: { Accept: "application/vnd.npm.install-v1+json" },
  });
}

/**
 * POST to registry (security audit endpoints). These are read-only lookups that
 * happen to take a POST body, so they opt into the full idempotent retry policy.
 */
export function registryPost<T = unknown>(path: string, body: unknown): Promise<ApiResponse<T>> {
  return request<T>(getRegistryUrl(), path, { method: "POST", body, idempotent: true });
}

// ─── Registry API (authenticated) ───────────────────────

export function registryGetAuth<T = unknown>(path: string): Promise<ApiResponse<T>> {
  return request<T>(getRegistryUrl(), path, { headers: authHeaders() });
}

export function registryPostAuth<T = unknown>(path: string, body: unknown): Promise<ApiResponse<T>> {
  return request<T>(getRegistryUrl(), path, { method: "POST", body, headers: authHeaders() });
}

export function registryPutAuth<T = unknown>(path: string, body: unknown): Promise<ApiResponse<T>> {
  return request<T>(getRegistryUrl(), path, { method: "PUT", body, headers: authHeaders() });
}

/**
 * Authenticated DELETE. Accepts an optional body for endpoints that require it
 * (`npm_team_revoke`, `npm_team_member_remove`). DELETE-with-body is a known
 * footgun: many HTTP intermediaries (corporate proxies, some CDNs, certain
 * service-mesh sidecars) strip request bodies on DELETE per the older RFC
 * guidance. The npm registry currently accepts DELETE-with-body for these
 * team-membership endpoints, but the request shape is only safe when there is
 * no proxy between the caller and `registry.npmjs.org`. If anything tightens
 * upstream or a proxy lands in the path, the body silently vanishes and the
 * registry treats the call as an unparameterised DELETE.
 */
export function registryDeleteAuth<T = unknown>(path: string, body?: unknown): Promise<ApiResponse<T>> {
  return request<T>(getRegistryUrl(), path, { method: "DELETE", body, headers: authHeaders() });
}

// ─── Downloads / Replicate (npm-specific, not overrideable) ───

export function downloadsGet<T = unknown>(path: string): Promise<ApiResponse<T>> {
  return request<T>(DOWNLOADS_URL, path);
}

export function replicateGet<T = unknown>(path: string): Promise<ApiResponse<T>> {
  return request<T>(REPLICATE_URL, path);
}

// ─── Concurrency limiter ───

/** Create a concurrency limiter that runs at most `max` tasks simultaneously. */
export function createLimiter(max: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  return function runLimited<T>(fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        active++;
        fn()
          .then(resolve, reject)
          .finally(() => {
            active--;
            if (queue.length > 0) queue.shift()!();
          });
      };
      if (active < max) run();
      else queue.push(run);
    });
  };
}

// ─── Semver helpers (lightweight, no external deps) ───

type SemVer = [number, number, number];

/** Parse a semver string into [major, minor, patch]. Returns null if unparseable. */
function parseSemver(v: string): SemVer | null {
  const m = v.match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Compare two semver tuples: -1 if a<b, 0 if equal, 1 if a>b. */
function cmpSemver(a: SemVer, b: SemVer): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
}

interface SemverRange {
  min: SemVer | null; // inclusive lower bound
  max: SemVer | null; // exclusive upper bound
}

/** Parse a single comparator (^, ~, >=, >, <=, <, =, x-range) into a range. */
function parseSingleConstraint(r: string): SemverRange | null {
  if (r === "*" || r === "") {
    return { min: null, max: null };
  }

  if (r.startsWith("^")) {
    const base = parseSemver(r.slice(1));
    if (!base) return null;
    let max: SemVer;
    // ^1.2.3 -> <2.0.0; ^0.2.3 -> <0.3.0; ^0.0.3 -> <0.0.4
    if (base[0] > 0) max = [base[0] + 1, 0, 0];
    else if (base[1] > 0) max = [0, base[1] + 1, 0];
    else max = [0, 0, base[2] + 1];
    return { min: base, max };
  }

  if (r.startsWith("~")) {
    const base = parseSemver(r.slice(1));
    if (!base) return null;
    // ~1.2.3 -> <1.3.0
    return { min: base, max: [base[0], base[1] + 1, 0] };
  }

  if (r.startsWith(">=")) {
    const base = parseSemver(r.slice(2));
    if (!base) return null;
    return { min: base, max: null };
  }

  if (r.startsWith(">")) {
    // >1.2.3 → >=1.2.4 (safe for non-prerelease versions, which is all we match)
    // Known limitation: ">1.2.3-beta" is not semver-precise here (patch+1 skips
    // prerelease ordering). File-for-later: npm registry versions almost never
    // use ">" with a prerelease anchor, so this edge case is not worth the
    // additional complexity now.
    const base = parseSemver(r.slice(1));
    if (!base) return null;
    return { min: [base[0], base[1], base[2] + 1], max: null };
  }

  if (r.startsWith("<=")) {
    const base = parseSemver(r.slice(2));
    if (!base) return null;
    return { min: null, max: [base[0], base[1], base[2] + 1] };
  }

  if (r.startsWith("<")) {
    const base = parseSemver(r.slice(1));
    if (!base) return null;
    return { min: null, max: base };
  }

  if (r.startsWith("=")) {
    const base = parseSemver(r.slice(1));
    if (!base) return null;
    return { min: base, max: [base[0], base[1], base[2] + 1] };
  }

  // x-ranges: 1.x, 1.2.x, 1, 1.2
  const xm = r.match(/^(\d+)(?:\.(\d+|x|\*)(?:\.(\d+|x|\*))?)?$/);
  if (xm) {
    const major = Number(xm[1]);
    const minor = xm[2] !== undefined && xm[2] !== "x" && xm[2] !== "*" ? Number(xm[2]) : null;
    if (minor === null) {
      return { min: [major, 0, 0], max: [major + 1, 0, 0] };
    }
    const patch = xm[3] !== undefined && xm[3] !== "x" && xm[3] !== "*" ? Number(xm[3]) : null;
    if (patch === null) {
      return { min: [major, minor, 0], max: [major, minor + 1, 0] };
    }
    // Exact version — same shape as `=N.N.N`. Returning a range here (rather
    // than null + leaning on a fast path in maxSatisfying) lets versionsSatisfying
    // handle bare exact versions too. Without this, npm_deprecate with
    // versionRange "1.2.3" silently matched zero versions.
    return { min: [major, minor, patch], max: [major, minor, patch + 1] };
  }

  return null;
}

/**
 * Parse a range string (which may be a compound like ">=1.0.0 <2.0.0"
 * or a hyphen range like "1.2.3 - 2.3.4") into a single SemverRange.
 */
function parseRange(r: string): SemverRange | null {
  // Hyphen range: 1.2.3 - 2.3.4
  const hyphenMatch = r.match(/^(\d+\.\d+\.\d+)\s+-\s+(\d+\.\d+\.\d+)$/);
  if (hyphenMatch) {
    const low = parseSemver(hyphenMatch[1]);
    const high = parseSemver(hyphenMatch[2]);
    if (low && high) return { min: low, max: [high[0], high[1], high[2] + 1] };
    return null;
  }

  // Compound range: ">=1.0.0 <2.0.0" (multiple space-separated comparators)
  const parts = r.trim().split(/\s+/);
  if (parts.length > 1) {
    let min: SemVer | null = null;
    let max: SemVer | null = null;
    for (const part of parts) {
      const constraint = parseSingleConstraint(part);
      if (!constraint) return null;
      if (constraint.min) {
        if (!min || cmpSemver(constraint.min, min) > 0) min = constraint.min;
      }
      if (constraint.max) {
        if (!max || cmpSemver(constraint.max, max) < 0) max = constraint.max;
      }
    }
    return { min, max };
  }

  // Single constraint
  return parseSingleConstraint(r.trim());
}

/** A single sub-range (between `||` separators) with its prerelease anchor. */
interface CompiledSubRange {
  parsed: SemverRange;
  // When the sub-range names a prerelease (e.g. `^1.0.0-beta`), only
  // prereleases with the same major.minor.patch as this anchor are eligible.
  // Hyphen ranges (`1.0.0 - 2.0.0`) have whitespace around the dash and do
  // NOT set an anchor. Matches npm semver: 1.5.0-alpha does NOT satisfy
  // ^1.0.0-beta.
  prereleaseAnchor: SemVer | null;
}

/** A fully-compiled range — the cleaned input string plus parsed sub-ranges. */
interface CompiledRange {
  /** Trimmed, leading `v` stripped — used for the exact-match fast path. */
  cleaned: string;
  subRanges: CompiledSubRange[];
}

/**
 * Compile a range string into a structure that can be matched against many
 * versions without re-parsing. Splits on `||`, parses each sub-range, and
 * extracts the prerelease anchor (if any) from each sub-range's source.
 */
function compileRange(range: string): CompiledRange {
  const cleaned = range.trim().replace(/^v/, "");
  const subs = cleaned.split("||").map((s) => s.trim());
  const subRanges: CompiledSubRange[] = [];
  for (const sub of subs) {
    const parsed = parseRange(sub);
    if (!parsed) continue;
    // First-match heuristic: a compound sub-range with multiple prereleases
    // (e.g. `>=1.0.0-beta <2.0.0-rc.1`) anchors on whichever N.N.N- appears
    // first in the source string. Sufficient for the canonical npm range
    // shapes this parser targets; a hand-built sub-range that reverses the
    // comparator order could anchor on the wrong tuple. Replace with a full
    // comparator parser if the call sites ever broaden beyond registry input.
    const anchorMatch = sub.match(/(\d+)\.(\d+)\.(\d+)-/);
    const prereleaseAnchor: SemVer | null = anchorMatch
      ? [Number(anchorMatch[1]), Number(anchorMatch[2]), Number(anchorMatch[3])]
      : null;
    subRanges.push({ parsed, prereleaseAnchor });
  }
  return { cleaned, subRanges };
}

/**
 * Test a single version against a compiled range. Returns the parsed SemVer
 * tuple if the version satisfies any sub-range, or null otherwise. Returning
 * the tuple lets callers compare versions without re-parsing.
 */
function versionSatisfiesCompiled(version: string, compiled: CompiledRange): SemVer | null {
  const vp = parseSemver(version);
  if (!vp) return null;
  const isPrerelease = version.includes("-");
  for (const { parsed, prereleaseAnchor } of compiled.subRanges) {
    if (isPrerelease) {
      if (!prereleaseAnchor) continue;
      if (vp[0] !== prereleaseAnchor[0] || vp[1] !== prereleaseAnchor[1] || vp[2] !== prereleaseAnchor[2]) continue;
    }
    if (parsed.min && cmpSemver(vp, parsed.min) < 0) continue;
    if (parsed.max && cmpSemver(vp, parsed.max) >= 0) continue;
    return vp;
  }
  return null;
}

/**
 * Find the highest version from `versions` that satisfies `range`.
 * Handles ^, ~, >=, >, <=, <, =, x-ranges, hyphen ranges (1.0.0 - 2.0.0),
 * compound ranges (>=1.0.0 <2.0.0), and || unions. Falls back to null if no match.
 */
export function maxSatisfying(versions: string[], range: string): string | null {
  const compiled = compileRange(range);

  // Exact version — matches the historical fast path for callers like
  // `maxSatisfying(['1.2.3'], '1.2.3')`.
  if (versions.includes(compiled.cleaned)) return compiled.cleaned;

  let best: string | null = null;
  let bestParsed: SemVer | null = null;

  for (const v of versions) {
    const vp = versionSatisfiesCompiled(v, compiled);
    if (!vp) continue;
    if (!bestParsed || cmpSemver(vp, bestParsed) > 0) {
      best = v;
      bestParsed = vp;
    }
  }

  return best;
}

/**
 * Return every version from `versions` that satisfies `range`, preserving
 * input order. Compiles the range once, then filters — O(n) for n versions
 * instead of the O(n^2) shape of calling `maxSatisfying` per version.
 * Treats "*" and "" as match-all.
 */
export function versionsSatisfying(versions: string[], range: string): string[] {
  if (range === "*" || range === "") return [...versions];
  const compiled = compileRange(range);
  return versions.filter((v) => versionSatisfiesCompiled(v, compiled) !== null);
}

/**
 * Classify how `current` sits against `latest` on the major.minor.patch
 * triple: "none" when equal, "patch" / "minor" / "major" when `current` is
 * behind on that component (the highest differing component wins), "ahead"
 * when `current` is greater than `latest` (so an upgrade is not the answer).
 * Returns null when either string does not start with N.N.N.
 *
 * Compares the numeric triple only: a prerelease suffix is ignored, so
 * `2.0.0-beta.1` against `1.0.0` reads as "ahead".
 */
export function versionLag(current: string, latest: string): "major" | "minor" | "patch" | "none" | "ahead" | null {
  const a = parseSemver(current);
  const b = parseSemver(latest);
  if (!a || !b) return null;
  const c = cmpSemver(a, b);
  if (c === 0) return "none";
  if (c > 0) return "ahead";
  if (a[0] !== b[0]) return "major";
  if (a[1] !== b[1]) return "minor";
  return "patch";
}
