import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import {
  createLimiter,
  describeFetchError,
  encPkg,
  encScope,
  encTag,
  encTeam,
  encUser,
  maxSatisfying,
  parseRetryAfter,
  RETRY_AFTER_CEILING_MS,
  registryGet,
  registryGetAuth,
  registryPost,
  registryPutAuth,
  validatePackageName,
  validatePeriod,
  validateScope,
  validateTag,
  validateTeam,
  validateUsername,
  versionLag,
} from "./api.js";

// ─── maxSatisfying ───

describe("maxSatisfying", () => {
  const versions = ["1.0.0", "1.2.3", "1.2.4", "1.3.0", "2.0.0", "2.1.0"];

  it("returns exact match when range is an exact version", () => {
    assert.equal(maxSatisfying(versions, "1.2.3"), "1.2.3");
  });

  it("resolves caret ranges to the highest compatible minor/patch", () => {
    // ^1.2.3 means >=1.2.3 <2.0.0 — should pick 1.3.0 (highest <2.0.0)
    assert.equal(maxSatisfying(versions, "^1.2.3"), "1.3.0");
  });

  it("caret on 0.x bumps the minor, not the major", () => {
    // ^0.2.3 means >=0.2.3 <0.3.0
    const zv = ["0.2.2", "0.2.3", "0.2.9", "0.3.0", "0.4.0"];
    assert.equal(maxSatisfying(zv, "^0.2.3"), "0.2.9");
  });

  it("caret on 0.0.x bumps only the patch", () => {
    // ^0.0.3 means >=0.0.3 <0.0.4 — the exact version only
    const zv = ["0.0.2", "0.0.3", "0.0.4", "0.0.5"];
    assert.equal(maxSatisfying(zv, "^0.0.3"), "0.0.3");
  });

  it("resolves tilde ranges within the same minor", () => {
    // ~1.2.3 means >=1.2.3 <1.3.0
    assert.equal(maxSatisfying(versions, "~1.2.3"), "1.2.4");
  });

  it("tilde does not cross the minor boundary", () => {
    assert.equal(maxSatisfying(versions, "~1.2.3"), "1.2.4");
  });

  it("resolves >= ranges to the highest overall", () => {
    assert.equal(maxSatisfying(versions, ">=1.2.4"), "2.1.0");
  });

  it("resolves < ranges (exclusive upper bound)", () => {
    assert.equal(maxSatisfying(versions, "<2.0.0"), "1.3.0");
  });

  it("resolves <= ranges (inclusive upper bound)", () => {
    assert.equal(maxSatisfying(versions, "<=1.2.4"), "1.2.4");
  });

  it("resolves > ranges (exclusive lower bound)", () => {
    // >1.0.0 should pick the highest version above 1.0.0
    assert.equal(maxSatisfying(versions, ">1.0.0"), "2.1.0");
  });

  it("resolves hyphen ranges", () => {
    // 1.2.3 - 2.0.0 means >=1.2.3 <=2.0.0
    assert.equal(maxSatisfying(versions, "1.2.3 - 2.0.0"), "2.0.0");
  });

  it("resolves compound ranges (space-separated comparators)", () => {
    // >=1.2.0 <2.0.0
    assert.equal(maxSatisfying(versions, ">=1.2.0 <2.0.0"), "1.3.0");
  });

  it("resolves || union ranges", () => {
    // ^1.0.0 || ^2.0.0 — should pick the highest across both
    assert.equal(maxSatisfying(versions, "^1.0.0 || ^2.0.0"), "2.1.0");
  });

  it("handles * as match-all", () => {
    assert.equal(maxSatisfying(versions, "*"), "2.1.0");
  });

  it("handles empty string as match-all", () => {
    assert.equal(maxSatisfying(versions, ""), "2.1.0");
  });

  it("handles x-ranges on major", () => {
    // "1" or "1.x" means >=1.0.0 <2.0.0
    assert.equal(maxSatisfying(versions, "1.x"), "1.3.0");
    assert.equal(maxSatisfying(versions, "1"), "1.3.0");
  });

  it("handles x-ranges on minor", () => {
    // "1.2.x" means >=1.2.0 <1.3.0
    assert.equal(maxSatisfying(versions, "1.2.x"), "1.2.4");
  });

  it("skips prereleases when range is non-prerelease", () => {
    const withPre = ["1.0.0", "1.2.0", "2.0.0-beta.1", "2.0.0-beta.2"];
    // ^1.0.0 should pick 1.2.0, never 2.0.0-beta (prerelease excluded)
    assert.equal(maxSatisfying(withPre, "^1.0.0"), "1.2.0");
    // ^2.0.0 should fail to match any non-prerelease 2.x
    assert.equal(maxSatisfying(withPre, "^2.0.0"), null);
  });

  it("hyphen ranges do not leak prereleases (dash in separator, not a prerelease tag)", () => {
    // Regression: earlier the prerelease filter checked `sub.includes("-")` which
    // matched the hyphen-range separator and let 2.0.0-beta.1 slip through.
    const withPre = ["1.0.0", "1.2.0", "2.0.0-beta.1", "2.0.0"];
    assert.equal(maxSatisfying(withPre, "1.0.0 - 2.0.0"), "2.0.0");
  });

  // ─── versionLag ───

  it("versionLag names the highest component that differs", () => {
    assert.equal(versionLag("1.0.0", "2.0.0"), "major");
    assert.equal(versionLag("1.2.0", "1.3.0"), "minor");
    assert.equal(versionLag("1.2.3", "1.2.4"), "patch");
    assert.equal(versionLag("1.2.3", "1.2.3"), "none");
  });

  it("versionLag reports 'ahead' when current is greater, and null for unparseable input", () => {
    assert.equal(versionLag("2.0.0", "1.0.0"), "ahead");
    assert.equal(versionLag("latest", "1.0.0"), null);
    assert.equal(versionLag("1.0.0", "next"), null);
  });

  it("versionLag compares the numeric triple only (prerelease suffix ignored)", () => {
    assert.equal(versionLag("2.0.0-beta.1", "1.0.0"), "ahead");
    assert.equal(versionLag("1.0.0", "2.0.0-beta.1"), "major");
    assert.equal(versionLag("1.0.0-beta.1", "1.0.0"), "none");
  });

  it("prerelease targeting still works when range explicitly names a prerelease", () => {
    const withPre = ["1.0.0", "2.0.0-beta.1"];
    // Range explicitly names a prerelease tag (dash attached to a version) →
    // prereleases become candidates. The lightweight comparator treats all
    // prereleases at the same base version as equal, so we just assert a
    // prerelease is picked (we don't promise higher-beta preference).
    assert.equal(maxSatisfying(withPre, ">=2.0.0-beta.1"), "2.0.0-beta.1");
  });

  it("prerelease anchor only allows prereleases of the same base version (npm semver)", () => {
    // ^1.0.0-beta names a prerelease at 1.0.0 — only prereleases of 1.0.0
    // should be eligible. 1.5.0-alpha.1 has the same major but a different
    // base version and must NOT be picked, even though stable 1.x is in range.
    const withPre = ["1.0.0-beta.1", "1.0.0-beta.2", "1.5.0-alpha.1", "1.2.0"];
    // Stable 1.2.0 wins over the eligible 1.0.0-beta.* candidates; 1.5.0-alpha.1
    // is excluded entirely (different prerelease base from the anchor).
    assert.equal(maxSatisfying(withPre, "^1.0.0-beta"), "1.2.0");
  });

  it("prerelease anchor excludes off-base prereleases when no stable matches", () => {
    // Only off-base prereleases available — should return null rather than picking
    // a prerelease whose base differs from the anchor.
    const onlyOffBase = ["1.5.0-alpha.1", "1.7.0-rc.1"];
    assert.equal(maxSatisfying(onlyOffBase, "^1.0.0-beta"), null);
  });

  it("returns null when no version matches", () => {
    assert.equal(maxSatisfying(versions, "^3.0.0"), null);
  });

  it("strips a leading v prefix", () => {
    assert.equal(maxSatisfying(versions, "v1.2.3"), "1.2.3");
  });

  it("returns null for unparseable ranges", () => {
    assert.equal(maxSatisfying(versions, "not-a-range"), null);
  });
});

// ─── validatePackageName ───

describe("validatePackageName", () => {
  it("accepts simple lowercase names", () => {
    assert.equal(validatePackageName("express"), null);
    assert.equal(validatePackageName("react-dom"), null);
    assert.equal(validatePackageName("react_dom"), null);
    assert.equal(validatePackageName("react.dom"), null);
  });

  it("accepts scoped names", () => {
    assert.equal(validatePackageName("@yawlabs/npmjs-mcp"), null);
    assert.equal(validatePackageName("@anthropic-ai/sdk"), null);
  });

  it("accepts alphanumeric-led names with mixed case (legacy packages)", () => {
    // Legacy packages with uppercase exist in the registry — must not be rejected.
    assert.equal(validatePackageName("JSONStream"), null);
  });

  it("rejects empty strings", () => {
    const err = validatePackageName("");
    assert.ok(err !== null);
    assert.match(err!, /empty/i);
  });

  it("rejects names longer than 214 chars", () => {
    const longName = "a".repeat(215);
    const err = validatePackageName(longName);
    assert.ok(err !== null);
    assert.match(err!, /214/);
  });

  it("accepts names at exactly 214 chars", () => {
    const boundary = "a".repeat(214);
    assert.equal(validatePackageName(boundary), null);
  });

  it("rejects leading dot", () => {
    assert.ok(validatePackageName(".hidden") !== null);
  });

  it("rejects leading underscore", () => {
    assert.ok(validatePackageName("_private") !== null);
  });

  it("rejects path traversal attempts", () => {
    assert.ok(validatePackageName("../evil") !== null);
    assert.ok(validatePackageName("foo/bar") !== null);
  });

  it("rejects newlines and control characters", () => {
    assert.ok(validatePackageName("foo\nbar") !== null);
    assert.ok(validatePackageName("foo\tbar") !== null);
  });

  it("rejects scoped names with bad scope", () => {
    assert.ok(validatePackageName("@/pkg") !== null);
    assert.ok(validatePackageName("@.scope/pkg") !== null);
  });

  it("rejects unscoped names starting with @", () => {
    assert.ok(validatePackageName("@foo") !== null);
  });
});

// ─── encPkg ───

describe("encPkg", () => {
  it("encodes unscoped names via encodeURIComponent", () => {
    assert.equal(encPkg("express"), "express");
  });

  it("preserves leading @ for scoped packages but encodes the slash", () => {
    assert.equal(encPkg("@yawlabs/npmjs-mcp"), `@${encodeURIComponent("yawlabs/npmjs-mcp")}`);
  });

  it("throws on invalid names rather than silently producing bad URLs", () => {
    assert.throws(() => encPkg(""), /empty/i);
    assert.throws(() => encPkg("foo/bar"), /Invalid/);
    assert.throws(() => encPkg("../evil"), /Invalid/);
  });
});

// ─── Scope / username / team validators and encoders ───

describe("validateScope / validateUsername / validateTeam", () => {
  it("accepts well-formed idents (with and without leading @ where applicable)", () => {
    assert.equal(validateScope("yawlabs"), null);
    assert.equal(validateScope("@yawlabs"), null);
    assert.equal(validateUsername("alice"), null);
    assert.equal(validateUsername("@alice"), null);
    assert.equal(validateTeam("devs"), null);
  });

  it("rejects empty, CRLF, and path-traversal idents", () => {
    for (const v of ["", "bad\nident", "bad\r\nident", "../evil", "a/b"]) {
      assert.ok(validateScope(v), `validateScope should reject ${JSON.stringify(v)}`);
      assert.ok(validateUsername(v), `validateUsername should reject ${JSON.stringify(v)}`);
      assert.ok(validateTeam(v), `validateTeam should reject ${JSON.stringify(v)}`);
    }
  });

  it("rejects leading dot/underscore and non-ASCII", () => {
    assert.ok(validateScope(".hidden"));
    assert.ok(validateScope("_private"));
    assert.ok(validateUsername(".hidden"));
  });
});

describe("encScope / encUser / encTeam", () => {
  it("strip leading @ and URL-encode the remainder", () => {
    assert.equal(encScope("@yawlabs"), "yawlabs");
    assert.equal(encUser("@alice"), "alice");
    assert.equal(encTeam("devs"), "devs");
  });

  it("throw on invalid input (would otherwise build malformed URLs)", () => {
    assert.throws(() => encScope("a/b"), /Invalid/);
    assert.throws(() => encUser("bad\nident"), /Invalid/);
    assert.throws(() => encTeam(""), /empty/i);
  });
});

describe("validateTag / encTag", () => {
  it("accepts common dist-tag names", () => {
    assert.equal(validateTag("latest"), null);
    assert.equal(validateTag("next"), null);
    assert.equal(validateTag("beta"), null);
    assert.equal(validateTag("1.x"), null);
  });

  it("rejects empty, whitespace, slash, and CRLF tags", () => {
    for (const v of ["", " ", "bad tag", "a/b", "bad\nident", ".hidden", "-dash-first"]) {
      assert.ok(validateTag(v), `validateTag should reject ${JSON.stringify(v)}`);
    }
  });

  it("encTag throws on invalid input", () => {
    assert.throws(() => encTag(""), /empty/i);
    assert.throws(() => encTag("a/b"), /Invalid/);
  });

  it("encTag URL-encodes the tag", () => {
    assert.equal(encTag("beta"), "beta");
    assert.equal(encTag("1.x"), encodeURIComponent("1.x"));
  });
});

// ─── validatePeriod ───

describe("validatePeriod", () => {
  it("accepts the documented keywords", () => {
    for (const p of ["last-day", "last-week", "last-month", "last-year"]) {
      assert.equal(validatePeriod(p), null, `should accept ${p}`);
    }
  });

  it("accepts a single ISO date and an ISO date range", () => {
    assert.equal(validatePeriod("2026-01-01"), null);
    assert.equal(validatePeriod("2026-01-01:2026-12-31"), null);
  });

  it("rejects values that would re-point the request path", () => {
    // The period is interpolated into the downloads-API path, so anything
    // carrying separators must not survive validation.
    for (const p of ["last-week/../../-/v1/search", "../../etc/passwd", "last-week/foo"]) {
      assert.ok(validatePeriod(p), `should reject ${JSON.stringify(p)}`);
    }
  });

  it("rejects empty, unknown keywords, and malformed ranges", () => {
    for (const p of ["", "last-fortnight", "2026-01-01:2026-12-31:extra", "2026-1-1", ":", "2026-01-01:"]) {
      assert.ok(validatePeriod(p), `should reject ${JSON.stringify(p)}`);
    }
  });
});

// ─── Retry-After parsing and clamp ───

describe("parseRetryAfter", () => {
  it("returns null when the header is absent or unparseable", () => {
    assert.equal(parseRetryAfter(null), null);
    assert.equal(parseRetryAfter("soon-ish"), null);
  });

  it("converts delta-seconds to milliseconds", () => {
    assert.equal(parseRetryAfter("0"), 0);
    assert.equal(parseRetryAfter("5"), 5000);
  });

  it("clamps a long delta-seconds wait to the ceiling", () => {
    // Without the clamp a `Retry-After: 300` parks the tool call for 5 minutes
    // per attempt -- an order of magnitude past the 30s request timeout, with
    // no way for the caller to interrupt.
    assert.equal(parseRetryAfter("300"), RETRY_AFTER_CEILING_MS);
    assert.equal(parseRetryAfter("3600"), RETRY_AFTER_CEILING_MS);
  });

  it("clamps a far-future HTTP-date the same way", () => {
    const farFuture = new Date(Date.now() + 3_600_000).toUTCString();
    assert.equal(parseRetryAfter(farFuture), RETRY_AFTER_CEILING_MS);
  });

  it("floors a past HTTP-date at zero rather than going negative", () => {
    // A negative wait would be passed to setTimeout and fire immediately, but
    // it would also mean the clamp arithmetic had gone wrong.
    assert.equal(parseRetryAfter("Wed, 21 Oct 2015 07:28:00 GMT"), 0);
  });
});

// ─── Retry/backoff + env-driven base URL ───

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env.NPM_REGISTRY;
  delete process.env.NPM_RETRY_BACKOFF_MS;
});
after(() => {
  globalThis.fetch = originalFetch;
});

describe("retry/backoff on transient failures", () => {
  it("retries 503 up to MAX_RETRIES and eventually succeeds", async () => {
    // Zero backoff so the test isn't slow.
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    const calls: string[] = [];
    let i = 0;
    globalThis.fetch = (async () => {
      i++;
      if (i < 3) {
        calls.push(`503-${i}`);
        return new Response("service unavailable", { status: 503 });
      }
      calls.push(`200-${i}`);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const res = await registryGet("/test");
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(calls.length, 3);
  });

  it("gives up after MAX_RETRIES and returns the last failure", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    let i = 0;
    globalThis.fetch = (async () => {
      i++;
      return new Response("still unavailable", { status: 503 });
    }) as typeof fetch;

    const res = await registryGet("/test");
    assert.equal(res.ok, false);
    assert.equal(res.status, 503);
    // MAX_RETRIES = 2 → total of 3 attempts
    assert.equal(i, 3);
  });

  it("does NOT retry non-retryable statuses (e.g. 404)", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    let i = 0;
    globalThis.fetch = (async () => {
      i++;
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const res = await registryGet("/test");
    assert.equal(res.ok, false);
    assert.equal(res.status, 404);
    assert.equal(i, 1);
  });

  it("retries 429 rate-limit responses", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    let i = 0;
    globalThis.fetch = (async () => {
      i++;
      if (i < 2) return new Response("rate limited", { status: 429 });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const res = await registryGet("/test");
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(i, 2);
  });

  it("retries 502 and 504 gateway errors", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    const statuses = [502, 504, 200];
    let i = 0;
    globalThis.fetch = (async () => {
      const s = statuses[i++];
      if (s === 200) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("gateway error", { status: s });
    }) as typeof fetch;

    const res = await registryGet("/test");
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(i, 3);
  });

  it("honors Retry-After header in seconds form", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    let i = 0;
    globalThis.fetch = (async () => {
      i++;
      if (i < 2) {
        return new Response("rate limited", {
          status: 429,
          headers: { "Retry-After": "0" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const res = await registryGet("/test");
    assert.equal(res.ok, true);
    assert.equal(i, 2);
  });

  it("honors Retry-After header in HTTP-date form", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    let i = 0;
    globalThis.fetch = (async () => {
      i++;
      if (i < 2) {
        // A past date → parseRetryAfter returns max(0, …) = 0, so no real wait.
        return new Response("rate limited", {
          status: 429,
          headers: { "Retry-After": "Wed, 21 Oct 2015 07:28:00 GMT" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const res = await registryGet("/test");
    assert.equal(res.ok, true);
    assert.equal(i, 2);
  });

  it("retries on fetch network errors and eventually succeeds", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    let i = 0;
    globalThis.fetch = (async () => {
      i++;
      if (i < 2) throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const res = await registryGet("/test");
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(i, 2);
  });

  it("gives up after MAX_RETRIES on persistent network errors", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    let i = 0;
    globalThis.fetch = (async () => {
      i++;
      throw new TypeError("fetch failed");
    }) as typeof fetch;

    const res = await registryGet("/test");
    assert.equal(res.ok, false);
    assert.equal(res.status, 0);
    assert.match(res.error ?? "", /fetch failed/);
    // MAX_RETRIES = 2 → total of 3 attempts
    assert.equal(i, 3);
  });

  it("names the coded cause of a fetch failure, not just 'fetch failed'", async () => {
    // fetch rejects with a generic TypeError and puts the reason on `cause` --
    // on oam 0.18.0's new connect timeout as on Node's undici.
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    globalThis.fetch = (async () => {
      const cause = Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" });
      throw new TypeError("fetch failed", { cause });
    }) as typeof fetch;

    const res = await registryGet("/test");
    assert.equal(res.ok, false);
    assert.equal(res.status, 0);
    assert.equal(res.error, "fetch failed (UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error)");
  });

  it("registryPost retries transient failures", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    const methods: string[] = [];
    let i = 0;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      methods.push(init?.method ?? "GET");
      i++;
      if (i < 2) return new Response("unavailable", { status: 503 });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const res = await registryPost("/test", { hello: "world" });
    assert.equal(res.ok, true);
    assert.equal(i, 2);
    assert.deepEqual(methods, ["POST", "POST"]);
  });
});

describe("describeFetchError", () => {
  it("appends the code and message of the cause", () => {
    const cause = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
    assert.equal(
      describeFetchError(new TypeError("terminated", { cause })),
      "terminated (UND_ERR_SOCKET: other side closed)",
    );
  });

  it("keeps a message that already says it all", () => {
    assert.equal(describeFetchError(new TypeError("fetch failed")), "fetch failed");
    assert.equal(describeFetchError("boom"), "boom");
    const denied = Object.assign(new Error("Access to this API has been restricted"), { code: "ERR_ACCESS_DENIED" });
    assert.equal(describeFetchError(denied), "Access to this API has been restricted");
  });

  it("adds only the part that is new", () => {
    const codeOnly = Object.assign(new Error(""), { code: "ECONNREFUSED" });
    assert.equal(describeFetchError(new TypeError("fetch failed", { cause: codeOnly })), "fetch failed (ECONNREFUSED)");
    const same = new Error("fetch failed");
    assert.equal(describeFetchError(new TypeError("fetch failed", { cause: same })), "fetch failed");
  });
});

describe("write requests are not re-sent when the outcome is ambiguous", () => {
  it("does NOT retry a write after a network error -- the registry may have applied it", async () => {
    // A timeout or dropped connection on a PUT is ambiguous: the mutation may
    // have landed and only the response was lost. Re-sending it replays the
    // write against a now-stale _rev, which comes back 409 and reads like a
    // failure on an operation that actually succeeded.
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    let i = 0;
    globalThis.fetch = (async () => {
      i++;
      throw new TypeError("fetch failed");
    }) as typeof fetch;

    const res = await registryPutAuth("/test", { hello: "world" });
    assert.equal(res.ok, false);
    assert.equal(res.status, 0);
    assert.equal(i, 1, "a mutating request must be sent exactly once");
    assert.match(res.error ?? "", /is not re-sent after a transport failure/);
    assert.match(res.error ?? "", /may have already applied/);
  });

  it("does NOT retry a write on 502 -- a gateway error can follow a successful origin write", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    let i = 0;
    globalThis.fetch = (async () => {
      i++;
      return new Response("gateway error", { status: 502 });
    }) as typeof fetch;

    const res = await registryPutAuth("/test", {});
    assert.equal(res.ok, false);
    assert.equal(res.status, 502);
    assert.equal(i, 1, "502 on a write must not be re-sent");
  });

  it("DOES retry a write on 503 -- an explicit 'I did not process this' refusal", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    let i = 0;
    globalThis.fetch = (async () => {
      i++;
      if (i < 2) return new Response("unavailable", { status: 503 });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const res = await registryPutAuth("/test", {});
    assert.equal(res.ok, true);
    assert.equal(i, 2);
  });

  it("GET still retries network errors (the idempotent path is unchanged)", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    let i = 0;
    globalThis.fetch = (async () => {
      i++;
      throw new TypeError("fetch failed");
    }) as typeof fetch;

    const res = await registryGet("/test");
    assert.equal(res.ok, false);
    assert.equal(i, 3, "reads keep the full retry budget");
  });

  it("registryPost (audit lookups) keeps the idempotent retry policy despite being a POST", async () => {
    // The advisory endpoints take a POST body but mutate nothing, so they opt
    // back into network-error retries via the `idempotent` flag.
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    let i = 0;
    globalThis.fetch = (async () => {
      i++;
      if (i < 2) throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const res = await registryPost("/-/npm/v1/security/advisories/bulk", {});
    assert.equal(res.ok, true);
    assert.equal(i, 2);
  });
});

describe("response body handling", () => {
  it("reports an unparseable 2xx body against its real status instead of retrying", async () => {
    // A malformed body on a 2xx is a response defect, not a transport failure.
    // Retrying re-issues a request the registry already answered -- and, on a
    // write, already applied.
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    let i = 0;
    globalThis.fetch = (async () => {
      i++;
      return new Response("<html>not json</html>", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const res = await registryGet("/test");
    assert.equal(res.ok, false);
    assert.equal(res.status, 200, "the real status is preserved, not collapsed to 0");
    assert.equal(i, 1, "the registry already answered -- must not re-send");
    assert.match(res.error ?? "", /unparseable JSON body/);
  });

  it("handles 204 No Content with no body", async () => {
    globalThis.fetch = (async () => {
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    const res = await registryGet("/test");
    assert.equal(res.ok, true);
    assert.equal(res.status, 204);
    assert.equal(res.data, undefined);
  });

  it("handles content-length: 0 responses without attempting JSON parse", async () => {
    globalThis.fetch = (async () => {
      return new Response("", { status: 200, headers: { "content-length": "0" } });
    }) as typeof fetch;

    const res = await registryGet("/test");
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(res.data, undefined);
  });
});

describe("NPM_REGISTRY env override", () => {
  it("routes registry calls through the override URL", async () => {
    process.env.NPM_REGISTRY = "https://registry.example.internal";
    const seen: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      seen.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    await registryGet("/express");
    assert.equal(seen.length, 1);
    assert.ok(seen[0].startsWith("https://registry.example.internal/"));
  });

  it("strips trailing slashes from the override URL", async () => {
    process.env.NPM_REGISTRY = "https://registry.example.internal////";
    const seen: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      seen.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    await registryGet("/express");
    assert.equal(seen[0], "https://registry.example.internal/express");
  });
});

describe("createLimiter", () => {
  it("caps concurrent active tasks at the configured ceiling", async () => {
    // Three tasks at limit=2: two run immediately, third must wait until one
    // resolves. A regression that bursts past the ceiling (e.g. `active++`
    // landing after the queue check) would have all three active at once.
    const limit = createLimiter(2);
    let active = 0;
    let peak = 0;
    let resolve1!: () => void;
    let resolve2!: () => void;
    let resolve3!: () => void;
    const gate1 = new Promise<void>((r) => {
      resolve1 = r;
    });
    const gate2 = new Promise<void>((r) => {
      resolve2 = r;
    });
    const gate3 = new Promise<void>((r) => {
      resolve3 = r;
    });

    const make = (gate: Promise<void>) =>
      limit(async () => {
        active++;
        if (active > peak) peak = active;
        await gate;
        active--;
      });

    const p1 = make(gate1);
    const p2 = make(gate2);
    const p3 = make(gate3);

    // Let any synchronous microtasks settle before measuring peak.
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(peak, 2, "no more than 2 tasks may be active at once");

    resolve1();
    await p1;
    // Once p1 frees a slot, p3 should start and bump active back to 2.
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(active, 2);
    resolve2();
    resolve3();
    await Promise.all([p2, p3]);
    assert.equal(peak, 2);
  });

  it("preserves FIFO order across queued tasks", async () => {
    // queue.shift() drives ordering; a regression to queue.pop() would invert it.
    const limit = createLimiter(1);
    const order: number[] = [];
    const tasks = [1, 2, 3, 4].map((i) =>
      limit(async () => {
        order.push(i);
      }),
    );
    await Promise.all(tasks);
    assert.deepEqual(order, [1, 2, 3, 4]);
  });
});

describe("debug logging redaction", () => {
  it("does not include the Authorization header value in DEBUG output", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    process.env.DEBUG = "npmjs-mcp";
    process.env.NPM_TOKEN = "sup3r-s3cret-bearer-do-not-leak";
    const originalConsoleError = console.error;
    const errors: string[] = [];
    console.error = (msg: string) => {
      errors.push(String(msg));
    };

    globalThis.fetch = (async () => {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    try {
      await registryGetAuth("/whoami");
      const joined = errors.join("\n");
      assert.ok(joined.length > 0, "DEBUG should have produced at least one stderr line");
      assert.equal(
        joined.includes("sup3r-s3cret-bearer-do-not-leak"),
        false,
        `Bearer token leaked into debug output: ${joined}`,
      );
      assert.equal(joined.includes("Authorization"), false, "Authorization header name should not appear either");
    } finally {
      console.error = originalConsoleError;
      delete process.env.DEBUG;
      delete process.env.NPM_TOKEN;
      delete process.env.NPM_RETRY_BACKOFF_MS;
    }
  });
});
