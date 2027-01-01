import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { accessTools } from "./access.js";
import { analysisTools } from "./analysis.js";
import { authTools } from "./auth.js";
import { dependencyTools } from "./dependencies.js";
import { downloadTools } from "./downloads.js";
import { orgTools } from "./orgs.js";
import { packageTools } from "./packages.js";
import { provenanceTools } from "./provenance.js";
import { registryTools } from "./registry.js";
import { searchTools } from "./search.js";
import { securityTools } from "./security.js";
import { trustTools } from "./trust.js";
import { workflowTools } from "./workflows.js";

// ─── Test helpers ───

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

let lastRequest: CapturedRequest | undefined;
let requests: CapturedRequest[] = [];
const originalFetch = globalThis.fetch;

function mockFetch(status = 200, responseData: unknown = {}) {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const headers: Record<string, string> = {};
    if (init?.headers) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k] = v;
      }
    }
    let body: unknown;
    if (init?.body) {
      const raw = init.body.toString();
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    }
    lastRequest = { url, method, headers, body };
    requests.push(lastRequest);

    if (status === 204) {
      return new Response(null, { status: 204, headers: { "content-length": "0" } });
    }
    return new Response(JSON.stringify(responseData), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}

// Mock that returns different data per URL pattern
function mockFetchMulti(routes: Record<string, unknown>, fallbackStatus = 200) {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const headers: Record<string, string> = {};
    if (init?.headers) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k] = v;
      }
    }
    let body: unknown;
    if (init?.body) {
      const raw = init.body.toString();
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    }
    lastRequest = { url, method, headers, body };
    requests.push(lastRequest);

    // Find matching route (longest-match-first was attempted but reverted: several
    // tests use routes where a longer key like "replicate.npmjs.com/" is a prefix
    // of the URL matched by a shorter key like "/_changes", so sorting by length
    // descending causes the wrong fixture to be returned for those routes).
    for (const [pattern, data] of Object.entries(routes)) {
      if (url.includes(pattern)) {
        return new Response(JSON.stringify(data), {
          status: fallbackStatus,
          headers: { "Content-Type": "application/json" },
        });
      }
    }
    return new Response(JSON.stringify({}), {
      status: fallbackStatus,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}

// biome-ignore lint/complexity/noBannedTypes: test helper needs generic function matching
function findTool(tools: readonly { name: string; handler: Function }[], name: string) {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`Tool ${name} not found`);
  return tool;
}

const REGISTRY = "https://registry.npmjs.org";
const DOWNLOADS = "https://api.npmjs.org";
const REPLICATE = "https://replicate.npmjs.com";

// ─── Setup / teardown ───

before(() => {
  process.env.NPM_TOKEN = "test-token-123";
});

after(() => {
  globalThis.fetch = originalFetch;
  delete process.env.NPM_TOKEN;
});

beforeEach(() => {
  lastRequest = undefined;
  requests = [];
  mockFetch();
});

// ─── Search ───

describe("Search handlers", () => {
  it("npm_search calls GET /-/v1/search with query", async () => {
    mockFetch(200, { objects: [], total: 0 });
    const tool = findTool(searchTools, "npm_search");
    await tool.handler({ query: "express" });
    assert.equal(lastRequest!.method, "GET");
    assert.ok(lastRequest!.url.startsWith(`${REGISTRY}/-/v1/search`));
    assert.ok(lastRequest!.url.includes("text=express"));
  });

  it("npm_search passes size and from params", async () => {
    mockFetch(200, { objects: [], total: 0 });
    const tool = findTool(searchTools, "npm_search");
    await tool.handler({ query: "mcp", size: 5, from: 10 });
    assert.ok(lastRequest!.url.includes("size=5"));
    assert.ok(lastRequest!.url.includes("from=10"));
  });

  it("npm_search passes score weights", async () => {
    mockFetch(200, { objects: [], total: 0 });
    const tool = findTool(searchTools, "npm_search");
    await tool.handler({ query: "test", quality: 0.8, popularity: 0.5, maintenance: 0.3 });
    assert.ok(lastRequest!.url.includes("quality=0.8"));
    assert.ok(lastRequest!.url.includes("popularity=0.5"));
    assert.ok(lastRequest!.url.includes("maintenance=0.3"));
  });

  it("npm_search rejects an empty or whitespace-only query without a round-trip", async () => {
    // `z.string()` carries no .min(1), so an empty query reaches the handler
    // from a real client. The registry answers it with total: 0, which masks a
    // caller bug behind a successful-looking response.
    const tool = findTool(searchTools, "npm_search");
    for (const query of ["", "   ", "\t\n"]) {
      requests = [];
      lastRequest = undefined;
      const result = (await tool.handler({ query })) as { ok: boolean; status: number; error: string };
      assert.equal(result.ok, false, `should reject ${JSON.stringify(query)}`);
      assert.equal(result.status, 400);
      assert.match(result.error, /Query cannot be empty/);
      assert.equal(lastRequest, undefined, "must not hit the registry");
    }
  });

  it("npm_search preserves full publisher object", async () => {
    mockFetch(200, {
      objects: [
        {
          package: {
            name: "test",
            version: "1.0.0",
            date: "2026-01-01",
            publisher: { username: "user1", email: "user1@test.com" },
          },
          score: { final: 0.5, detail: { quality: 0.5, popularity: 0.5, maintenance: 0.5 } },
          searchScore: 1,
        },
      ],
      total: 1,
    });
    const tool = findTool(searchTools, "npm_search");
    const result = (await tool.handler({ query: "test" })) as { data: { results: { publisher: unknown }[] } };
    assert.deepEqual(result.data.results[0].publisher, { username: "user1", email: "user1@test.com" });
  });
});

// ─── Packages ───

describe("Package handlers", () => {
  const packument = {
    name: "express",
    description: "Fast web framework",
    "dist-tags": { latest: "4.18.2" },
    versions: {
      "4.18.2": {
        name: "express",
        version: "4.18.2",
        license: "MIT",
        dist: { shasum: "abc", tarball: "https://registry.npmjs.org/express/-/express-4.18.2.tgz" },
      },
    },
    time: { created: "2010-01-01", modified: "2024-01-01", "4.18.2": "2024-01-01" },
    maintainers: [{ name: "dougwilson" }],
    readme: "# Express",
  };

  it("npm_package calls GET /{name}", async () => {
    mockFetch(200, packument);
    const tool = findTool(packageTools, "npm_package");
    await tool.handler({ name: "express" });
    assert.equal(lastRequest!.url, `${REGISTRY}/express`);
  });

  it("npm_package encodes scoped packages", async () => {
    mockFetch(200, { ...packument, name: "@scope/pkg" });
    const tool = findTool(packageTools, "npm_package");
    await tool.handler({ name: "@scope/pkg" });
    assert.ok(lastRequest!.url.includes(`${REGISTRY}/@${encodeURIComponent("scope/pkg")}`));
  });

  it("npm_package returns structured data", async () => {
    mockFetch(200, packument);
    const tool = findTool(packageTools, "npm_package");
    const result = (await tool.handler({ name: "express" })) as { ok: boolean; data: Record<string, unknown> };
    assert.equal(result.ok, true);
    assert.equal(result.data.name, "express");
    assert.equal(result.data.latest, "4.18.2");
    assert.equal(result.data.versionCount, 1);
  });

  it("npm_package handles missing dist-tags.latest", async () => {
    mockFetch(200, { ...packument, "dist-tags": {} });
    const tool = findTool(packageTools, "npm_package");
    const result = (await tool.handler({ name: "express" })) as { ok: boolean; data: Record<string, unknown> };
    assert.equal(result.ok, true);
    assert.equal(result.data.latest, undefined);
  });

  it("npm_version calls GET /{name}/{version}", async () => {
    mockFetch(200, packument.versions["4.18.2"]);
    const tool = findTool(packageTools, "npm_version");
    await tool.handler({ name: "express", version: "4.18.2" });
    assert.equal(lastRequest!.url, `${REGISTRY}/express/4.18.2`);
  });

  it("npm_version defaults to latest", async () => {
    mockFetch(200, packument.versions["4.18.2"]);
    const tool = findTool(packageTools, "npm_version");
    await tool.handler({ name: "express" });
    assert.equal(lastRequest!.url, `${REGISTRY}/express/latest`);
  });

  it("npm_version returns structured data", async () => {
    mockFetch(200, packument.versions["4.18.2"]);
    const tool = findTool(packageTools, "npm_version");
    const result = (await tool.handler({ name: "express" })) as { ok: boolean; data: Record<string, unknown> };
    assert.equal(result.ok, true);
    assert.equal(result.data.name, "express");
    assert.equal(result.data.version, "4.18.2");
    assert.ok("dist" in result.data);
    assert.ok("dependencies" in result.data);
    assert.deepEqual(result.data.bin, []);
    assert.deepEqual(result.data.installScripts, []);
    assert.deepEqual(result.data.oamNotes, []);
  });

  it("npm_version reports bin commands, module type and install-phase scripts", async () => {
    mockFetch(200, {
      name: "@scope/tool",
      version: "1.2.3",
      type: "module",
      bin: "cli.js",
      scripts: { test: "node --test", build: "tsc", postinstall: "node install.js" },
      dist: { shasum: "abc", tarball: "https://registry.npmjs.org/@scope/tool/-/tool-1.2.3.tgz" },
    });
    const tool = findTool(packageTools, "npm_version");
    const result = (await tool.handler({ name: "@scope/tool" })) as {
      ok: boolean;
      data: { bin: string[]; type: string; installScripts: string[]; oamNotes: string[] };
    };
    assert.equal(result.ok, true);
    assert.deepEqual(result.data.bin, ["tool"], "a string bin is named after the unscoped package");
    assert.equal(result.data.type, "module");
    assert.deepEqual(result.data.installScripts, ["postinstall"], "test/build scripts are not install phases");
    assert.equal(result.data.oamNotes.length, 1);
    assert.match(result.data.oamNotes[0], /postinstall/);
    assert.match(result.data.oamNotes[0], /oam trust add @scope\/tool/);
    assert.match(result.data.oamNotes[0], /--allow-scripts=@scope\/tool/);
  });

  it("npm_version flags a native addon built by an install script", async () => {
    mockFetch(200, {
      name: "bcrypt",
      version: "6.0.0",
      bin: { bcrypt: "bin/bcrypt" },
      scripts: { test: "jest", install: "node-gyp-build" },
      dist: { shasum: "abc", tarball: "https://registry.npmjs.org/bcrypt/-/bcrypt-6.0.0.tgz" },
    });
    const tool = findTool(packageTools, "npm_version");
    const result = (await tool.handler({ name: "bcrypt" })) as {
      ok: boolean;
      data: { bin: string[]; installScripts: string[]; oamNotes: string[] };
    };
    assert.deepEqual(result.data.bin, ["bcrypt"]);
    assert.deepEqual(result.data.installScripts, ["install"]);
    assert.equal(result.data.oamNotes.length, 2);
    assert.match(result.data.oamNotes[1], /Native addon/);
    assert.match(result.data.oamNotes[1], /OAM_ENABLE_NATIVE_ADDONS=1/);
  });

  it("npm_version treats gypfile: true as native even without an install script", async () => {
    mockFetch(200, {
      name: "pkg",
      version: "1.0.0",
      gypfile: true,
      scripts: { build: "node-gyp rebuild" },
      dist: { shasum: "abc", tarball: "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz" },
    });
    const tool = findTool(packageTools, "npm_version");
    const result = (await tool.handler({ name: "pkg" })) as {
      ok: boolean;
      data: { gypfile: boolean; installScripts: string[]; oamNotes: string[] };
    };
    assert.equal(result.data.gypfile, true);
    assert.deepEqual(result.data.installScripts, []);
    assert.equal(result.data.oamNotes.length, 1);
    assert.match(result.data.oamNotes[0], /Native addon/);
  });

  it("npm_version names a string bin after a non-scoped package and lists all three install phases in order", async () => {
    mockFetch(200, {
      name: "foo",
      version: "1.0.0",
      bin: "cli.js",
      scripts: { postinstall: "echo p", preinstall: "echo pre", install: "echo i", test: "x" },
      dist: { shasum: "abc", tarball: "https://registry.npmjs.org/foo/-/foo-1.0.0.tgz" },
    });
    const tool = findTool(packageTools, "npm_version");
    const result = (await tool.handler({ name: "foo" })) as {
      ok: boolean;
      data: { bin: string[]; installScripts: string[]; oamNotes: string[] };
    };
    assert.deepEqual(result.data.bin, ["foo"]);
    assert.deepEqual(result.data.installScripts, ["preinstall", "install", "postinstall"]);
    assert.equal(result.data.oamNotes.length, 1);
    assert.match(result.data.oamNotes[0], /preinstall, install, postinstall/);
  });

  it("npm_version does not flag a build script outside the install phases as native", async () => {
    mockFetch(200, {
      name: "better-sqlite3",
      version: "12.0.0",
      scripts: { build: "node-gyp rebuild", test: "mocha" },
      dist: { shasum: "abc", tarball: "https://registry.npmjs.org/better-sqlite3/-/better-sqlite3-12.0.0.tgz" },
    });
    const tool = findTool(packageTools, "npm_version");
    const result = (await tool.handler({ name: "better-sqlite3" })) as {
      ok: boolean;
      data: { installScripts: string[]; oamNotes: string[] };
    };
    assert.deepEqual(result.data.installScripts, []);
    assert.deepEqual(result.data.oamNotes, []);
  });

  it("npm_versions calls GET /{name}", async () => {
    mockFetch(200, packument);
    const tool = findTool(packageTools, "npm_versions");
    await tool.handler({ name: "express" });
    assert.equal(lastRequest!.url, `${REGISTRY}/express`);
  });

  it("npm_versions filters undated versions out of the sorted list but reports the raw count in `total`", async () => {
    // 0.9.0 is in `versions` but has no `time` entry — the registry occasionally
    // exposes this when a publish is mid-flight. The handler must not include
    // a NaN-dated row in the sorted output. `total` still reflects the raw
    // published-version count so callers don't see a phantom drop.
    mockFetch(200, {
      name: "ghost",
      "dist-tags": { latest: "1.0.0" },
      versions: {
        "0.9.0": { name: "ghost", version: "0.9.0", dist: { shasum: "x", tarball: "t" } },
        "1.0.0": { name: "ghost", version: "1.0.0", dist: { shasum: "x", tarball: "t" } },
      },
      time: { created: "2024-01-01", modified: "2024-01-02", "1.0.0": "2024-01-02" },
      maintainers: [{ name: "alice" }],
    });
    const tool = findTool(packageTools, "npm_versions");
    const result = (await tool.handler({ name: "ghost" })) as {
      data: { total: number; showing: number; versions: Array<{ version: string; date: string }> };
    };
    assert.equal(result.data.total, 2);
    assert.equal(result.data.showing, 1);
    assert.equal(result.data.versions.length, 1);
    assert.equal(result.data.versions[0].version, "1.0.0");
  });

  it("npm_versions with limit: 0 returns every version, not zero", async () => {
    // The description advertises "Set limit=0 to return all" and the schema
    // permits it (.min(0)); every other test uses the default. An inverted
    // `limit > 0` guard would silently return an empty list on a documented input.
    mockFetch(200, {
      name: "many",
      "dist-tags": { latest: "1.2.0" },
      versions: {
        "1.0.0": { name: "many", version: "1.0.0" },
        "1.1.0": { name: "many", version: "1.1.0" },
        "1.2.0": { name: "many", version: "1.2.0" },
      },
      time: { created: "2020-01-01", "1.0.0": "2021-01-01", "1.1.0": "2022-01-01", "1.2.0": "2023-01-01" },
    });
    const tool = findTool(packageTools, "npm_versions");
    const result = (await tool.handler({ name: "many", limit: 0 })) as {
      data: { total: number; showing: number; versions: Array<{ version: string }> };
    };
    assert.equal(result.data.total, 3);
    assert.equal(result.data.showing, 3);
    assert.deepEqual(
      result.data.versions.map((v) => v.version),
      ["1.2.0", "1.1.0", "1.0.0"],
      "newest first, nothing truncated",
    );
  });

  it("npm_readme returns readme content", async () => {
    mockFetch(200, packument);
    const tool = findTool(packageTools, "npm_readme");
    const result = (await tool.handler({ name: "express" })) as { data: { readme: string } };
    assert.equal(result.data.readme, "# Express");
  });

  it("npm_readme handles missing readme", async () => {
    mockFetch(200, { ...packument, readme: undefined });
    const tool = findTool(packageTools, "npm_readme");
    const result = (await tool.handler({ name: "express" })) as { data: { readme: string } };
    assert.equal(result.data.readme, "(no readme available)");
  });

  it("npm_dist_tags calls GET /-/package/{name}/dist-tags", async () => {
    mockFetch(200, { latest: "4.18.2" });
    const tool = findTool(packageTools, "npm_dist_tags");
    await tool.handler({ name: "express" });
    assert.ok(lastRequest!.url.includes("/-/package/express/dist-tags"));
  });
});

// ─── Dependencies ───

describe("Dependency handlers", () => {
  const versionDoc = {
    name: "express",
    version: "4.18.2",
    dependencies: { "content-type": "~1.0.5", accepts: "~1.3.8" },
    devDependencies: { mocha: "^10.0.0" },
    peerDependencies: {},
    optionalDependencies: {},
    license: "MIT",
  };

  it("npm_dependencies calls GET /{name}/{version}", async () => {
    mockFetch(200, versionDoc);
    const tool = findTool(dependencyTools, "npm_dependencies");
    await tool.handler({ name: "express", version: "4.18.2" });
    assert.equal(lastRequest!.url, `${REGISTRY}/express/4.18.2`);
  });

  it("npm_dependencies defaults version to latest", async () => {
    mockFetch(200, versionDoc);
    const tool = findTool(dependencyTools, "npm_dependencies");
    await tool.handler({ name: "express" });
    assert.equal(lastRequest!.url, `${REGISTRY}/express/latest`);
  });

  it("npm_dependencies returns counts", async () => {
    mockFetch(200, versionDoc);
    const tool = findTool(dependencyTools, "npm_dependencies");
    const result = (await tool.handler({ name: "express" })) as { data: { totalDeps: number; totalDevDeps: number } };
    assert.equal(result.data.totalDeps, 2);
    assert.equal(result.data.totalDevDeps, 1);
  });

  it("npm_license_check flags non-permissive licenses", async () => {
    mockFetchMulti({
      // Parent version doc (fetched via /express/latest)
      "/express/latest": { name: "express", version: "4.18.2", dependencies: { gpl: "1.0.0" }, license: "MIT" },
      // Abbreviated packument for dep (fetched to resolve version range)
      "/gpl": {
        name: "gpl",
        "dist-tags": { latest: "1.0.0" },
        versions: { "1.0.0": { name: "gpl", version: "1.0.0" } },
      },
    });
    const tool = findTool(dependencyTools, "npm_license_check");
    const result = (await tool.handler({ name: "express" })) as {
      data: { flagged: number; issues: { name: string; license: string }[] };
    };
    assert.equal(result.data.flagged, 1);
    assert.equal(result.data.issues[0].name, "gpl");
    // Version doc returns {} from mock fallback, so license is UNKNOWN
    assert.equal(result.data.issues[0].license, "UNKNOWN");
  });

  it("npm_license_check accepts custom allowed list", async () => {
    // More specific routes must come first (url.includes matching is order-dependent)
    mockFetchMulti({
      "/express/latest": { name: "express", version: "4.18.2", dependencies: { gpl: "1.0.0" }, license: "MIT" },
      "/gpl/1.0.0": { name: "gpl", version: "1.0.0", license: "GPL-3.0" },
      "/gpl": {
        name: "gpl",
        "dist-tags": { latest: "1.0.0" },
        versions: { "1.0.0": { name: "gpl", version: "1.0.0" } },
      },
    });
    const tool = findTool(dependencyTools, "npm_license_check");
    const result = (await tool.handler({ name: "express", allowed: ["MIT", "GPL-3.0"] })) as {
      data: { flagged: number; allowed: string[] };
    };
    assert.equal(result.data.flagged, 0);
    assert.ok(result.data.allowed.includes("GPL-3.0"));
  });

  it("npm_license_check marks a dep FETCH_ERROR when the abbreviated packument call fails", async () => {
    // Distinguishes "registry didn't respond" from "license missing". A regression
    // that collapsed both to UNKNOWN would silently hide network blips during
    // license resolution.
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    try {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        const headers: Record<string, string> = {};
        if (init?.headers) {
          for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
            headers[k] = v;
          }
        }
        lastRequest = { url, method, headers, body: undefined };
        requests.push(lastRequest);
        if (url.endsWith("/express/latest")) {
          return new Response(
            JSON.stringify({
              name: "express",
              version: "4.18.2",
              dependencies: { flakydep: "1.0.0" },
              license: "MIT",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        // flakydep abbreviated packument: 503 — should surface as FETCH_ERROR.
        return new Response("unavailable", { status: 503 });
      }) as typeof fetch;
      const tool = findTool(dependencyTools, "npm_license_check");
      const result = (await tool.handler({ name: "express" })) as {
        data: { packages: Array<{ name: string; license: string }>; flagged: number };
      };
      const flaky = result.data.packages.find((p) => p.name === "flakydep");
      assert.ok(flaky, "flakydep row should be present");
      assert.equal(flaky!.license, "FETCH_ERROR");
      assert.ok(result.data.flagged >= 1, "FETCH_ERROR is not in the default allowed set, so flagged should fire");
    } finally {
      delete process.env.NPM_RETRY_BACKOFF_MS;
    }
  });

  it("npm_license_check matches SPDX ids case-insensitively", async () => {
    // SPDX identifiers are case-insensitive per spec; a package declaring
    // `license: "mit"` (lowercase) must not be flagged when the allow-list
    // names "MIT" (uppercase canonical), and vice versa for a lowercased
    // allow-list entry against an upstream `Apache-2.0` declaration.
    mockFetchMulti({
      "/express/latest": {
        name: "express",
        version: "4.18.2",
        dependencies: { lowerlic: "1.0.0", upperlic: "1.0.0" },
        license: "MIT",
      },
      "/lowerlic/1.0.0": { name: "lowerlic", version: "1.0.0", license: "mit" },
      "/lowerlic": {
        name: "lowerlic",
        "dist-tags": { latest: "1.0.0" },
        versions: { "1.0.0": { name: "lowerlic", version: "1.0.0" } },
      },
      "/upperlic/1.0.0": { name: "upperlic", version: "1.0.0", license: "Apache-2.0" },
      "/upperlic": {
        name: "upperlic",
        "dist-tags": { latest: "1.0.0" },
        versions: { "1.0.0": { name: "upperlic", version: "1.0.0" } },
      },
    });
    const tool = findTool(dependencyTools, "npm_license_check");
    const result = (await tool.handler({ name: "express", allowed: ["MIT", "apache-2.0"] })) as {
      data: { flagged: number; allowed: string[] };
    };
    assert.equal(result.data.flagged, 0);
    // The echoed `allowed` preserves the original case the caller passed —
    // normalization is internal to the comparison, not the response shape.
    assert.deepEqual(result.data.allowed, ["MIT", "apache-2.0"]);
  });

  it("npm_dep_tree walks transitive deps up to the requested depth", async () => {
    // Graph: root@1.0.0 -> a@^1.0.0, b@^1.0.0 ; a@1.0.0 -> c@^1.0.0 ; b/c: leaves
    mockFetchMulti({
      "/root": {
        name: "root",
        "dist-tags": { latest: "1.0.0" },
        versions: {
          "1.0.0": {
            name: "root",
            version: "1.0.0",
            dependencies: { a: "^1.0.0", b: "^1.0.0" },
          },
        },
      },
      "/a": {
        name: "a",
        "dist-tags": { latest: "1.0.0" },
        versions: {
          "1.0.0": { name: "a", version: "1.0.0", dependencies: { c: "^1.0.0" } },
        },
      },
      "/b": {
        name: "b",
        "dist-tags": { latest: "1.0.0" },
        versions: {
          "1.0.0": { name: "b", version: "1.0.0", dependencies: {} },
        },
      },
      "/c": {
        name: "c",
        "dist-tags": { latest: "1.0.0" },
        versions: {
          "1.0.0": { name: "c", version: "1.0.0", dependencies: {} },
        },
      },
    });

    const tool = findTool(dependencyTools, "npm_dep_tree");
    const result = (await tool.handler({ name: "root", depth: 3 })) as {
      data: {
        root: string;
        totalPackages: number;
        tree: Record<string, { version: string; dependencies: Record<string, string> }>;
      };
    };
    assert.equal(result.data.root, "root@1.0.0");
    // All four packages (root, a, b, c) should resolve within depth 3.
    assert.equal(result.data.totalPackages, 4);
    assert.ok(result.data.tree["root@1.0.0"]);
    assert.ok(result.data.tree["a@1.0.0"]);
    assert.ok(result.data.tree["b@1.0.0"]);
    assert.ok(result.data.tree["c@1.0.0"]);
    assert.deepEqual(result.data.tree["a@1.0.0"].dependencies, { c: "^1.0.0" });
  });

  it("npm_dep_tree at depth 1 returns the root alone and expands nothing", async () => {
    // The documented lower bound (root counts as level 1). Every other test uses
    // depth 2 or 3, so an off-by-one in `currentDepth < maxDepth` would only
    // show up here -- as either an empty tree or an unrequested extra level.
    mockFetchMulti({
      "/root": {
        name: "root",
        "dist-tags": { latest: "1.0.0" },
        versions: { "1.0.0": { name: "root", version: "1.0.0", dependencies: { a: "^1.0.0" } } },
      },
      "/a": {
        name: "a",
        "dist-tags": { latest: "1.0.0" },
        versions: { "1.0.0": { name: "a", version: "1.0.0", dependencies: {} } },
      },
    });
    const tool = findTool(dependencyTools, "npm_dep_tree");
    const result = (await tool.handler({ name: "root", depth: 1 })) as {
      data: { totalPackages: number; tree: Record<string, { dependencies: Record<string, string> }> };
    };
    assert.equal(result.data.totalPackages, 1);
    assert.deepEqual(Object.keys(result.data.tree), ["root@1.0.0"]);
    // The root still reports its declared deps; they are simply not walked.
    assert.deepEqual(result.data.tree["root@1.0.0"].dependencies, { a: "^1.0.0" });
  });

  it("npm_dep_tree re-expands a node first reached at the depth limit when a shallower path arrives later", async () => {
    // Graph (depth 4):
    //   root -> slow, fast
    //   slow(2) -> shared(3)      <- SLOW packument, so this path arrives second
    //   fast(2) -> mid(3)
    //   mid(3)  -> shared(4)      <- reached FIRST, at the depth limit, so its
    //                                children are recorded but never walked
    //   shared  -> leaf
    //
    // Dispatch order normally follows depth, so a deeper-first arrival requires
    // the shallower chain to run through a slower package -- which is why this
    // only bites at depth >= 4. With a plain "already seen" check the later
    // depth-3 visit short-circuits and `leaf` never appears; the depth-aware
    // memoization lets it re-expand.
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => {
      releaseSlow = r;
    });
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    const pkg = (name: string, deps: Record<string, string>) => ({
      name,
      "dist-tags": { latest: "1.0.0" },
      versions: { "1.0.0": { name, version: "1.0.0", dependencies: deps } },
    });

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/root")) return json(pkg("root", { slow: "^1.0.0", fast: "^1.0.0" }));
      if (url.endsWith("/fast")) return json(pkg("fast", { mid: "^1.0.0" }));
      if (url.endsWith("/mid")) return json(pkg("mid", { shared: "^1.0.0" }));
      if (url.endsWith("/shared")) {
        // `shared` has now been fetched via the deep path; let the shallow one run.
        releaseSlow();
        return json(pkg("shared", { leaf: "^1.0.0" }));
      }
      if (url.endsWith("/slow")) {
        await slowGate;
        return json(pkg("slow", { shared: "^1.0.0" }));
      }
      if (url.endsWith("/leaf")) return json(pkg("leaf", {}));
      return json({});
    }) as typeof fetch;

    const tool = findTool(dependencyTools, "npm_dep_tree");
    const result = (await tool.handler({ name: "root", depth: 4 })) as {
      data: { totalPackages: number; tree: Record<string, unknown> };
    };
    assert.ok(result.data.tree["shared@1.0.0"], "shared should be in the tree");
    assert.ok(
      result.data.tree["leaf@1.0.0"],
      `leaf is only reachable by re-expanding shared at the shallower depth; tree was ${Object.keys(result.data.tree).join(", ")}`,
    );
    // root, slow, fast, mid, shared, leaf
    assert.equal(result.data.totalPackages, 6);
  });

  it("npm_dep_tree deduplicates when two parents resolve to the same child version", async () => {
    // Graph: root -> a, b ; both a and b depend on shared@^1.0.0.
    // The shared packument must only be walked once even though it's reached via two paths.
    mockFetchMulti({
      "/root": {
        name: "root",
        "dist-tags": { latest: "1.0.0" },
        versions: {
          "1.0.0": {
            name: "root",
            version: "1.0.0",
            dependencies: { a: "1.0.0", b: "1.0.0" },
          },
        },
      },
      "/a": {
        name: "a",
        "dist-tags": { latest: "1.0.0" },
        versions: { "1.0.0": { name: "a", version: "1.0.0", dependencies: { shared: "^1.0.0" } } },
      },
      "/b": {
        name: "b",
        "dist-tags": { latest: "1.0.0" },
        versions: { "1.0.0": { name: "b", version: "1.0.0", dependencies: { shared: "^1.0.0" } } },
      },
      "/shared": {
        name: "shared",
        "dist-tags": { latest: "1.5.0" },
        versions: {
          "1.5.0": { name: "shared", version: "1.5.0", dependencies: {} },
        },
      },
    });

    const tool = findTool(dependencyTools, "npm_dep_tree");
    const result = (await tool.handler({ name: "root", depth: 3 })) as {
      data: { totalPackages: number; tree: Record<string, unknown> };
    };
    // root, a, b, shared (exactly one entry for shared even though two parents reference it).
    assert.equal(result.data.totalPackages, 4);
    assert.ok(result.data.tree["shared@1.5.0"]);
    // Shared resolved to 1.5.0 via ^1.0.0 range — should not also appear under a different key.
    const sharedKeys = Object.keys(result.data.tree).filter((k) => k.startsWith("shared@"));
    assert.equal(sharedKeys.length, 1);
  });

  it("npm_dep_tree records a warning and continues when a dep fetch fails", async () => {
    // Per-URL mock: /root succeeds with 200, /missing 404s. Need a custom mock because
    // mockFetchMulti applies one status to every response.
    globalThis.fetch = (async (input: string | URL | Request, _init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/root")) {
        return new Response(
          JSON.stringify({
            name: "root",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "root",
                version: "1.0.0",
                dependencies: { missing: "^1.0.0" },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    const tool = findTool(dependencyTools, "npm_dep_tree");
    const result = (await tool.handler({ name: "root", depth: 2 })) as {
      ok: boolean;
      data: {
        totalPackages: number;
        unresolvedCount?: number;
        tree: Record<string, { version: string; dependencies: Record<string, string>; failed?: true }>;
        warnings?: string[];
      };
    };
    assert.equal(result.ok, true);
    assert.ok(result.data.warnings);
    assert.equal(result.data.warnings!.length, 1);
    assert.match(result.data.warnings![0], /missing/);

    // The failed dep is in the tree as a placeholder marked `failed: true`.
    // Its `version` field holds the requested range string, not a resolved version —
    // the `failed` marker is what tells callers not to read it as a real semver.
    const failedEntries = Object.entries(result.data.tree).filter(([, v]) => v.failed === true);
    assert.equal(failedEntries.length, 1, "missing dep should be marked failed in tree");
    assert.match(failedEntries[0][0], /^missing@/);

    // totalPackages counts only resolved nodes (just the root here);
    // unresolvedCount surfaces the failure count without forcing callers to scan the tree.
    assert.equal(result.data.totalPackages, 1);
    assert.equal(result.data.unresolvedCount, 1);
  });

  it("npm_dep_tree dedupes the fetch, warning, and placeholder when two parents reference the same failed dep", async () => {
    // root -> a, b ; both a and b depend on `missing` via different ranges.
    // Without sharing the in-flight fetch and deduping the placeholder, the
    // failed packument is fetched twice (concurrent), two warnings are pushed,
    // and two tree placeholders land under different hintKeys -- inflating
    // unresolvedCount to 2 for one underlying failure.
    let missingFetches = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/missing")) {
        missingFetches++;
        return new Response("Not Found", { status: 404 });
      }
      if (url.endsWith("/root")) {
        return new Response(
          JSON.stringify({
            name: "root",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "root",
                version: "1.0.0",
                dependencies: { a: "1.0.0", b: "1.0.0" },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/a")) {
        return new Response(
          JSON.stringify({
            name: "a",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": { name: "a", version: "1.0.0", dependencies: { missing: "^1.0.0" } },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/b")) {
        return new Response(
          JSON.stringify({
            name: "b",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": { name: "b", version: "1.0.0", dependencies: { missing: "~2.0.0" } },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    const tool = findTool(dependencyTools, "npm_dep_tree");
    const result = (await tool.handler({ name: "root", depth: 3 })) as {
      ok: boolean;
      data: {
        totalPackages: number;
        unresolvedCount?: number;
        tree: Record<string, { version: string; dependencies: Record<string, string>; failed?: true }>;
        warnings?: string[];
      };
    };
    assert.equal(result.ok, true);

    // The fix: shared in-flight promise => single network round-trip.
    assert.equal(missingFetches, 1, "missing packument should be fetched exactly once");

    // Single warning, single placeholder, single unresolved count.
    assert.equal(result.data.warnings?.length, 1, "warning should be deduped");
    const failedEntries = Object.entries(result.data.tree).filter(([, v]) => v.failed === true);
    assert.equal(failedEntries.length, 1, "exactly one failed placeholder, not two");
    assert.equal(result.data.unresolvedCount, 1, "unresolvedCount must be 1, not 2");

    // Resolved nodes: root, a, b.
    assert.equal(result.data.totalPackages, 3);
  });

  it("npm_dep_tree fetches a shared successful transitive only once across concurrent parents", async () => {
    // Same parent shape as above, but `shared` resolves successfully. Without
    // promise-sharing, both parents miss the cache before the first .set and
    // both fire `registryGetAbbreviated` -- redundant work on the hot path
    // for popular transitives like react/express.
    let sharedFetches = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/shared")) {
        sharedFetches++;
        return new Response(
          JSON.stringify({
            name: "shared",
            "dist-tags": { latest: "1.5.0" },
            versions: { "1.5.0": { name: "shared", version: "1.5.0", dependencies: {} } },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/root")) {
        return new Response(
          JSON.stringify({
            name: "root",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "root",
                version: "1.0.0",
                dependencies: { a: "1.0.0", b: "1.0.0" },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/a")) {
        return new Response(
          JSON.stringify({
            name: "a",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": { name: "a", version: "1.0.0", dependencies: { shared: "^1.0.0" } },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/b")) {
        return new Response(
          JSON.stringify({
            name: "b",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": { name: "b", version: "1.0.0", dependencies: { shared: "~1.5.0" } },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    const tool = findTool(dependencyTools, "npm_dep_tree");
    const result = (await tool.handler({ name: "root", depth: 3 })) as {
      ok: boolean;
      data: { totalPackages: number; tree: Record<string, unknown> };
    };
    assert.equal(result.ok, true);
    assert.equal(sharedFetches, 1, "shared packument should be fetched exactly once across both parents");
    assert.equal(result.data.totalPackages, 4); // root, a, b, shared
  });

  it("npm_dep_tree dedupes the resolve-failure placeholder when two parents reference the same unresolvable dep", async () => {
    // root -> a, b ; both a and b depend on `weird` via different ranges that
    // neither satisfy nor fall back to latest (weird has no dist-tags.latest).
    // Without the failedPackages gate on the resolve-failure branch, both
    // parents land separate failed-true entries and unresolvedCount inflates
    // to 2 for one underlying unresolvable dep. Matches the fetch-failure
    // path's dedup pattern.
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/root")) {
        return new Response(
          JSON.stringify({
            name: "root",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "root",
                version: "1.0.0",
                dependencies: { a: "1.0.0", b: "1.0.0" },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/a")) {
        return new Response(
          JSON.stringify({
            name: "a",
            "dist-tags": { latest: "1.0.0" },
            versions: { "1.0.0": { name: "a", version: "1.0.0", dependencies: { weird: "^9.0.0" } } },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/b")) {
        return new Response(
          JSON.stringify({
            name: "b",
            "dist-tags": { latest: "1.0.0" },
            versions: { "1.0.0": { name: "b", version: "1.0.0", dependencies: { weird: "~7.5.0" } } },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/weird")) {
        return new Response(
          JSON.stringify({
            name: "weird",
            "dist-tags": {},
            versions: { "1.0.0": { name: "weird", version: "1.0.0", dependencies: {} } },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    const tool = findTool(dependencyTools, "npm_dep_tree");
    const result = (await tool.handler({ name: "root", depth: 3 })) as {
      data: {
        totalPackages: number;
        unresolvedCount?: number;
        tree: Record<string, { failed?: true }>;
      };
    };
    const failedEntries = Object.entries(result.data.tree).filter(([, v]) => v.failed === true);
    assert.equal(failedEntries.length, 1, "exactly one failed placeholder for weird, not two");
    assert.match(failedEntries[0][0], /^weird@/);
    assert.equal(result.data.unresolvedCount, 1, "unresolvedCount must be 1, not 2");
    assert.equal(result.data.totalPackages, 3, "root, a, b resolve; weird is the only unresolved");
  });

  it("npm_dep_tree marks a dep failed when no version satisfies the range AND there is no latest fallback", async () => {
    // root depends on weird@^9.0.0; weird's packument lists only 1.0.0 and has
    // no dist-tags.latest. Both range-resolution and the latest fallback miss,
    // so the dep must land as a failed-true node — not as a fake resolved entry
    // whose `version` is the range string and `dependencies` is {}.
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/root")) {
        return new Response(
          JSON.stringify({
            name: "root",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "root",
                version: "1.0.0",
                dependencies: { weird: "^9.0.0" },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/weird")) {
        return new Response(
          JSON.stringify({
            name: "weird",
            "dist-tags": {},
            versions: { "1.0.0": { name: "weird", version: "1.0.0", dependencies: {} } },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    const tool = findTool(dependencyTools, "npm_dep_tree");
    const result = (await tool.handler({ name: "root", depth: 2 })) as {
      data: {
        totalPackages: number;
        unresolvedCount?: number;
        tree: Record<string, { version: string; dependencies: Record<string, string>; failed?: true }>;
      };
    };
    const failedEntries = Object.entries(result.data.tree).filter(([, v]) => v.failed === true);
    assert.equal(failedEntries.length, 1, "weird should appear as a failed-true placeholder");
    assert.match(failedEntries[0][0], /^weird@/);
    // resolvedCount = 1 (root only); unresolvedCount = 1 (weird) so callers don't
    // have to inspect the tree to know about the failure.
    assert.equal(result.data.totalPackages, 1);
    assert.equal(result.data.unresolvedCount, 1);
  });
});

// ─── Downloads ───

describe("Download handlers", () => {
  it("npm_downloads calls GET /downloads/point/{period}/{name}", async () => {
    mockFetch(200, { downloads: 1000, start: "2026-01-01", end: "2026-01-07", package: "express" });
    const tool = findTool(downloadTools, "npm_downloads");
    await tool.handler({ name: "express" });
    assert.ok(lastRequest!.url.includes("/downloads/point/last-week/express"));
  });

  it("npm_downloads passes custom period", async () => {
    mockFetch(200, { downloads: 5000 });
    const tool = findTool(downloadTools, "npm_downloads");
    await tool.handler({ name: "express", period: "last-month" });
    assert.ok(lastRequest!.url.includes("/downloads/point/last-month/express"));
  });

  it("npm_downloads_range calls range endpoint", async () => {
    mockFetch(200, { downloads: [] });
    const tool = findTool(downloadTools, "npm_downloads_range");
    await tool.handler({ name: "express" });
    assert.ok(lastRequest!.url.includes("/downloads/range/last-month/express"));
  });

  it("npm_downloads_bulk joins package names", async () => {
    mockFetch(200, { express: { downloads: 1 }, koa: { downloads: 2 }, fastify: { downloads: 3 } });
    const tool = findTool(downloadTools, "npm_downloads_bulk");
    const result = (await tool.handler({ packages: ["express", "koa", "fastify"] })) as {
      ok: boolean;
      data: Record<string, { downloads: number }>;
    };
    assert.ok(lastRequest!.url.includes("/downloads/point/last-week/express,koa,fastify"));
    assert.equal(result.data.express.downloads, 1);
    assert.equal(result.data.fastify.downloads, 3);
  });

  it("npm_downloads_bulk normalizes the single-name response (a bare point object, not a map)", async () => {
    // Measured: /downloads/point/last-week/express answers
    // { downloads, start, end, package: "express" } — NOT { express: {...} }.
    // Without normalization the merge looked up data["express"] and produced null.
    mockFetch(200, { downloads: 193014300, start: "2026-12-24", end: "2026-12-30", package: "express" });
    const tool = findTool(downloadTools, "npm_downloads_bulk");
    const result = (await tool.handler({ packages: ["express"] })) as {
      ok: boolean;
      data: Record<string, { downloads: number } | null>;
    };
    assert.ok(lastRequest!.url.includes("/downloads/point/last-week/express"));
    assert.equal((result.data.express as { downloads: number }).downloads, 193014300);
  });

  it("npm_downloads_bulk accepts a scoped-only list (no unscoped request at all)", async () => {
    mockFetch(200, { downloads: 5, package: "@types/node" });
    const tool = findTool(downloadTools, "npm_downloads_bulk");
    const result = (await tool.handler({ packages: ["@types/node"] })) as {
      ok: boolean;
      data: Record<string, { downloads: number }>;
    };
    assert.ok(lastRequest!.url.endsWith("/downloads/point/last-week/@types%2Fnode"));
    assert.equal(requests.length, 1, "only the per-scoped-package request");
    assert.equal((result.data["@types/node"] as { downloads: number }).downloads, 5);
  });

  it("npm_downloads_bulk fetches scoped packages individually and merges them in input order", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    try {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const json = (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
        if (url.includes("/downloads/point/last-week/express,@types%2Fnode")) {
          // The bulk endpoint refuses scoped names as a mixed list; the tool
          // must never send that request.
          return json({ error: "scoped packages are not currently supported in bulk lookups" }, 400);
        }
        if (url.includes("/downloads/point/last-week/express")) return json({ express: { downloads: 10 } });
        if (url.endsWith("/downloads/point/last-week/@types%2Fnode")) {
          return json({ downloads: 20, package: "@types/node" });
        }
        return new Response("Not found", { status: 404 });
      }) as typeof fetch;

      const tool = findTool(downloadTools, "npm_downloads_bulk");
      const result = (await tool.handler({ packages: ["express", "@types/node"] })) as {
        ok: boolean;
        data: Record<string, { downloads: number } | null>;
      };
      assert.equal(result.ok, true);
      assert.equal((result.data.express as { downloads: number }).downloads, 10);
      assert.equal((result.data["@types/node"] as { downloads: number }).downloads, 20);
      assert.deepEqual(Object.keys(result.data), ["express", "@types/node"]);
    } finally {
      delete process.env.NPM_RETRY_BACKOFF_MS;
    }
  });

  it("npm_downloads_bulk maps a 404 scoped package to null and a 5xx to an error, without failing the batch", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    try {
      const urls: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        urls.push(url);
        if (url.endsWith("@types%2Fmissing")) return new Response("Not found", { status: 404 });
        return new Response("upstream down", { status: 503 });
      }) as typeof fetch;

      const tool = findTool(downloadTools, "npm_downloads_bulk");
      const result = (await tool.handler({ packages: ["@types/missing", "@types/flaky"] })) as {
        ok: boolean;
        data: Record<string, unknown>;
      };
      assert.equal(result.ok, true);
      assert.equal(result.data["@types/missing"], null, "404 is the same null the bulk endpoint gives a missing name");
      // 503 is retried by api.ts and still failed -> an error object, not null:
      // null would claim the package has no downloads record.
      const flaky = result.data["@types/flaky"] as { error?: string } | null;
      assert.ok(flaky && typeof flaky === "object" && typeof flaky.error === "string");
      assert.match(flaky.error, /HTTP 503/);
      // Only the per-scoped-package endpoint is called: no comma-joined request.
      assert.ok(urls.length > 0);
      for (const url of urls) {
        assert.match(url, /^https:\/\/api\.npmjs\.org\/downloads\/point\/last-week\/@types%2F(?:missing|flaky)$/);
      }
    } finally {
      delete process.env.NPM_RETRY_BACKOFF_MS;
    }
  });

  it("npm_downloads_bulk maps a single missing unscoped name (a 404 from the bulk URL) to null", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    try {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/downloads/point/last-week/zzz-missing")) {
          return new Response(JSON.stringify({ error: "package zzz-missing not found" }), { status: 404 });
        }
        return new Response(JSON.stringify({ downloads: 7, package: "@types/node" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;

      const tool = findTool(downloadTools, "npm_downloads_bulk");
      const result = (await tool.handler({ packages: ["zzz-missing", "@types/node"] })) as {
        ok: boolean;
        data: Record<string, unknown>;
      };
      assert.equal(result.ok, true);
      assert.equal(result.data["zzz-missing"], null);
      assert.equal((result.data["@types/node"] as { downloads: number }).downloads, 7);
    } finally {
      delete process.env.NPM_RETRY_BACKOFF_MS;
    }
  });

  it("npm_downloads_bulk marks scoped lookups that miss the 60s budget as { error }", async () => {
    // 11 scoped names: the limiter (10 in flight) queues the 11th. The first
    // fetch to complete advances Date.now by 61s (async, so all are queued
    // first); when the 11th gets its slot the deadline has passed.
    const scoped = Array.from({ length: 11 }, (_, i) => `@s/p${i}`);
    const realNow = Date.now;
    let advanced = false;
    try {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const m = /@s%2Fp(\d+)$/.exec(url);
        await new Promise((r) => setTimeout(r, 1));
        if (!advanced) {
          advanced = true;
          const base = realNow();
          Date.now = () => base + 61_000;
        }
        return new Response(JSON.stringify({ downloads: 1, package: `@s/p${m?.[1]}` }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;
      const tool = findTool(downloadTools, "npm_downloads_bulk");
      const result = (await tool.handler({ packages: scoped })) as {
        ok: boolean;
        data: Record<string, { downloads?: number; error?: string }>;
      };
      assert.equal(result.ok, true);
      const skipped = Object.values(result.data).filter((v) => /budget expired/.test(v?.error ?? ""));
      assert.equal(skipped.length, 1, "the queued 11th scoped lookup is reported, not dropped");
    } finally {
      Date.now = realNow;
    }
  });

  it("npm_downloads_bulk maps a scoped empty-body 2xx to { error } without failing the other names", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("@types%2Fempty")) {
        return new Response("", { status: 200, headers: { "content-length": "0" } });
      }
      return new Response(JSON.stringify({ downloads: 9, package: "@types/node" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    const tool = findTool(downloadTools, "npm_downloads_bulk");
    const result = (await tool.handler({ packages: ["@types/empty", "@types/node"] })) as {
      ok: boolean;
      data: Record<string, unknown>;
    };
    assert.equal(result.ok, true);
    assert.match((result.data["@types/empty"] as { error?: string }).error ?? "", /empty body/);
    assert.equal((result.data["@types/node"] as { downloads: number }).downloads, 9);
  });

  it("npm_downloads_bulk fails the whole call on a 5xx unscoped bulk request, even with scoped names present", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    try {
      let scopedFetched = false;
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("@types%2Fnode")) {
          scopedFetched = true;
          return new Response(JSON.stringify({ downloads: 1, package: "@types/node" }), { status: 200 });
        }
        return new Response("upstream down", { status: 503 });
      }) as typeof fetch;
      const tool = findTool(downloadTools, "npm_downloads_bulk");
      const result = (await tool.handler({ packages: ["express", "@types/node"] })) as {
        ok: boolean;
        status: number;
        error: string;
      };
      assert.equal(result.ok, false);
      assert.equal(result.status, 503);
      assert.match(result.error, /HTTP 503/);
      assert.equal(scopedFetched, false, "the unscoped failure returns before the scoped fan-out");
    } finally {
      delete process.env.NPM_RETRY_BACKOFF_MS;
    }
  });

  it("npm_downloads_bulk returns 502 on an empty-body unscoped 2xx", async () => {
    globalThis.fetch = (async () =>
      new Response("", { status: 200, headers: { "content-length": "0" } })) as typeof fetch;
    const tool = findTool(downloadTools, "npm_downloads_bulk");
    const result = (await tool.handler({ packages: ["express", "koa"] })) as {
      ok: boolean;
      status: number;
      error: string;
    };
    assert.equal(result.ok, false);
    assert.equal(result.status, 502);
    assert.match(result.error, /empty body/);
  });

  it("npm_downloads_bulk treats a non-object unscoped 2xx body as an unusable payload, not as null names", async () => {
    const tool = findTool(downloadTools, "npm_downloads_bulk");
    for (const body of ['"oops"', "123", "[]"]) {
      globalThis.fetch = (async () =>
        new Response(body, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as typeof fetch;
      const result = (await tool.handler({ packages: ["express", "koa"] })) as {
        ok: boolean;
        status: number;
        error: string;
      };
      assert.equal(result.ok, false, `body ${body} must not report ok`);
      assert.equal(result.status, 502);
      assert.match(result.error, /empty body/);
    }
  });

  it("npm_downloads_bulk surfaces a non-object scoped 2xx body as { error }, not the raw value", async () => {
    globalThis.fetch = (async () =>
      new Response('"oops"', { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
    const tool = findTool(downloadTools, "npm_downloads_bulk");
    const result = (await tool.handler({ packages: ["@types/node"] })) as {
      ok: boolean;
      data: Record<string, { error?: string; downloads?: number }>;
    };
    assert.equal(result.ok, true);
    const row = result.data["@types/node"];
    assert.equal(row.downloads, undefined);
    assert.match(row.error ?? "", /empty body/);
  });

  it("npm_downloads_bulk fails the call on a multi-name unscoped 404 (defensive) instead of nulling every name", async () => {
    // Measured: the endpoint answers 2+ names with 200 and a null per missing
    // name; a 404 only occurs for a single name, which is mapped to null. If a
    // 404 ever does arrive for 2+ names it names no package, so failing beats
    // nulling every name and hiding a real one behind a different missing one.
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    try {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: "package zzz-missing-2 not found" }), { status: 404 })) as typeof fetch;
      const tool = findTool(downloadTools, "npm_downloads_bulk");
      const result = (await tool.handler({ packages: ["express", "zzz-missing-2"] })) as {
        ok: boolean;
        status: number;
        error: string;
      };
      assert.equal(result.ok, false);
      assert.equal(result.status, 404);
      assert.match(result.error, /zzz-missing-2/);
    } finally {
      delete process.env.NPM_RETRY_BACKOFF_MS;
    }
  });

  it("npm_version_downloads defaults to last-week", async () => {
    mockFetch(200, {});
    const tool = findTool(downloadTools, "npm_version_downloads");
    await tool.handler({ name: "express" });
    assert.ok(lastRequest!.url.includes("/versions/express/last-week"));
  });

  it("npm_version_downloads accepts custom period", async () => {
    mockFetch(200, {});
    const tool = findTool(downloadTools, "npm_version_downloads");
    await tool.handler({ name: "express", period: "last-month" });
    assert.ok(lastRequest!.url.includes("/versions/express/last-month"));
  });
});

// ─── Security ───

describe("Security handlers", () => {
  it("npm_audit sends POST to advisories/bulk", async () => {
    mockFetch(200, {});
    const tool = findTool(securityTools, "npm_audit");
    await tool.handler({ packages: { lodash: ["4.17.20"] } });
    assert.equal(lastRequest!.method, "POST");
    assert.ok(lastRequest!.url.includes("/-/npm/v1/security/advisories/bulk"));
    assert.deepEqual(lastRequest!.body, { lodash: ["4.17.20"] });
  });

  it("npm_audit_deep sends POST to security/audits", async () => {
    mockFetch(200, {});
    const tool = findTool(securityTools, "npm_audit_deep");
    await tool.handler({ name: "myapp", dependencies: { express: "4.17.1" } });
    assert.equal(lastRequest!.method, "POST");
    assert.ok(lastRequest!.url.includes("/-/npm/v1/security/audits"));
    const body = lastRequest!.body as { requires: Record<string, string> };
    assert.deepEqual(body.requires, { express: "4.17.1" });
  });

  it("npm_signing_keys calls GET /-/npm/v1/keys", async () => {
    mockFetch(200, { keys: [] });
    const tool = findTool(securityTools, "npm_signing_keys");
    await tool.handler({});
    assert.equal(lastRequest!.url, `${REGISTRY}/-/npm/v1/keys`);
  });
});

// ─── Analysis ───

describe("Analysis handlers", () => {
  const packument = {
    name: "express",
    "dist-tags": { latest: "4.18.2" },
    versions: { "4.18.2": { version: "4.18.2", license: "MIT" } },
    time: { created: "2010-01-01", "4.18.2": "2024-01-01" },
    maintainers: [{ name: "dougwilson" }],
  };

  it("npm_compare fetches multiple packages in parallel", async () => {
    mockFetch(200, packument);
    const tool = findTool(analysisTools, "npm_compare");
    await tool.handler({ packages: ["express", "koa"] });
    // 2 packuments + 2 downloads + 1 batched audit = 5 (was N*3 before batching).
    assert.equal(requests.length, 5);
  });

  it("npm_compare batches the audit into one POST regardless of package count", async () => {
    mockFetchMulti({
      "/-/npm/v1/security/advisories/bulk": { express: [], koa: [] },
      "/downloads/point/last-week": { downloads: 1000 },
      "/express": {
        name: "express",
        "dist-tags": { latest: "4.0.0" },
        versions: { "4.0.0": { version: "4.0.0", license: "MIT" } },
        time: { created: "2020-01-01", "4.0.0": "2024-01-01" },
        maintainers: [],
      },
      "/koa": {
        name: "koa",
        "dist-tags": { latest: "2.0.0" },
        versions: { "2.0.0": { version: "2.0.0", license: "MIT" } },
        time: { created: "2018-01-01", "2.0.0": "2024-01-01" },
        maintainers: [],
      },
    });
    const tool = findTool(analysisTools, "npm_compare");
    await tool.handler({ packages: ["express", "koa"] });
    const bulkPosts = requests.filter(
      (r) => r.method === "POST" && r.url.includes("/-/npm/v1/security/advisories/bulk"),
    );
    assert.equal(bulkPosts.length, 1, "exactly one batched audit POST regardless of N");
    const body = bulkPosts[0].body as Record<string, string[]>;
    assert.deepEqual(Object.keys(body).sort(), ["express", "koa"]);
    assert.deepEqual(body.express, ["4.0.0"]);
    assert.deepEqual(body.koa, ["2.0.0"]);
  });

  it("npm_compare reports auditReliable=true on every row when the bulk audit succeeds", async () => {
    mockFetchMulti({
      "/-/npm/v1/security/advisories/bulk": { express: [], koa: [] },
      "/downloads/point/last-week": { downloads: 1000 },
      "/express": {
        name: "express",
        "dist-tags": { latest: "4.0.0" },
        versions: { "4.0.0": { version: "4.0.0", license: "MIT" } },
        time: { created: "2020-01-01", "4.0.0": "2024-01-01" },
        maintainers: [],
      },
      "/koa": {
        name: "koa",
        "dist-tags": { latest: "2.0.0" },
        versions: { "2.0.0": { version: "2.0.0", license: "MIT" } },
        time: { created: "2018-01-01", "2.0.0": "2024-01-01" },
        maintainers: [],
      },
    });
    const tool = findTool(analysisTools, "npm_compare");
    const result = (await tool.handler({ packages: ["express", "koa"] })) as {
      data: { comparison: Array<{ name: string; auditReliable?: boolean }> };
    };
    for (const row of result.data.comparison) {
      assert.equal(row.auditReliable, true, `${row.name} should have auditReliable=true after a successful audit`);
    }
  });

  it("npm_compare reports auditReliable=false and vulnerabilities=null on every row when the bulk audit 5xx's", async () => {
    // The whole motivation for the field — a transient 5xx must not silently
    // report zero vulnerabilities for every compared package. Match the
    // auditReliable signal we already surface in npm_health.
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    try {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        const headers: Record<string, string> = {};
        let body: unknown;
        if (init?.body) {
          const raw = init.body.toString();
          try {
            body = JSON.parse(raw);
          } catch {
            body = raw;
          }
        }
        lastRequest = { url, method, headers, body };
        requests.push(lastRequest);
        if (url.includes("/-/npm/v1/security/advisories/bulk")) {
          return new Response("unavailable", { status: 503 });
        }
        if (url.includes("/downloads/")) {
          return new Response(JSON.stringify({ downloads: 1000 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        const name = url.endsWith("/express") ? "express" : "koa";
        const latest = name === "express" ? "4.0.0" : "2.0.0";
        return new Response(
          JSON.stringify({
            name,
            "dist-tags": { latest },
            versions: { [latest]: { version: latest, license: "MIT" } },
            time: { created: "2020-01-01", [latest]: "2024-01-01" },
            maintainers: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;
      const tool = findTool(analysisTools, "npm_compare");
      const result = (await tool.handler({ packages: ["express", "koa"] })) as {
        data: { comparison: Array<{ name: string; auditReliable?: boolean; vulnerabilities: number | null }> };
      };
      for (const row of result.data.comparison) {
        assert.equal(row.auditReliable, false, `${row.name} should have auditReliable=false after audit 5xx`);
        assert.equal(row.vulnerabilities, null, `${row.name} vulnerabilities must be null, not 0, when audit failed`);
      }
    } finally {
      delete process.env.NPM_RETRY_BACKOFF_MS;
    }
  });

  it("npm_compare attributes per-package vulnerability counts from the bulk audit response", async () => {
    mockFetchMulti({
      "/-/npm/v1/security/advisories/bulk": {
        express: [{ severity: "high" }, { severity: "low" }],
        koa: [],
      },
      "/downloads/point/last-week": { downloads: 1000 },
      "/express": {
        name: "express",
        "dist-tags": { latest: "4.0.0" },
        versions: { "4.0.0": { version: "4.0.0", license: "MIT" } },
        time: { created: "2020-01-01", "4.0.0": "2024-01-01" },
        maintainers: [],
      },
      "/koa": {
        name: "koa",
        "dist-tags": { latest: "2.0.0" },
        versions: { "2.0.0": { version: "2.0.0", license: "MIT" } },
        time: { created: "2018-01-01", "2.0.0": "2024-01-01" },
        maintainers: [],
      },
    });
    const tool = findTool(analysisTools, "npm_compare");
    const result = (await tool.handler({ packages: ["express", "koa"] })) as {
      data: { comparison: Array<{ name: string; vulnerabilities?: number; error?: string }> };
    };
    const byName = Object.fromEntries(result.data.comparison.map((r) => [r.name, r]));
    assert.equal(byName.express.vulnerabilities, 2);
    assert.equal(byName.koa.vulnerabilities, 0);
  });

  it("npm_compare keeps auditing siblings when one package's packument fails", async () => {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const headers: Record<string, string> = {};
      let body: unknown;
      if (init?.body) {
        const raw = init.body.toString();
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
      lastRequest = { url, method, headers, body };
      requests.push(lastRequest);
      if (url.endsWith("/express")) return new Response("Not Found", { status: 404 });
      if (url.endsWith("/koa")) {
        return new Response(
          JSON.stringify({
            name: "koa",
            "dist-tags": { latest: "2.0.0" },
            versions: { "2.0.0": { version: "2.0.0", license: "MIT" } },
            time: { created: "2018-01-01", "2.0.0": "2024-01-01" },
            maintainers: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/-/npm/v1/security/advisories/bulk")) {
        return new Response(JSON.stringify({ koa: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    const tool = findTool(analysisTools, "npm_compare");
    const result = (await tool.handler({ packages: ["express", "koa"] })) as {
      data: { comparison: Array<{ name: string; error?: string; vulnerabilities?: number }> };
    };
    const bulkPosts = requests.filter(
      (r) => r.method === "POST" && r.url.includes("/-/npm/v1/security/advisories/bulk"),
    );
    assert.equal(bulkPosts.length, 1, "audit POST still fires for the surviving package");
    assert.deepEqual(Object.keys(bulkPosts[0].body as object), ["koa"]);
    const byName = Object.fromEntries(result.data.comparison.map((r) => [r.name, r]));
    assert.ok(byName.express.error, "failed package surfaces with an error entry");
    assert.equal(byName.koa.vulnerabilities, 0);
  });

  it("npm_compare translates a 404 into a 'Not found' message rather than passing it through raw", async () => {
    mockFetch(404, "Not Found");
    const tool = findTool(analysisTools, "npm_compare");
    const result = (await tool.handler({ packages: ["nonexistent-pkg-xyz", "also-nonexistent"] })) as {
      data: { comparison: Array<{ name: string; error?: string }> };
    };
    for (const row of result.data.comparison) {
      assert.ok(row.error, `${row.name} should have an error entry`);
      assert.match(row.error!, /Not found/);
    }
  });

  it("npm_compare reports weeklyDownloads: null when the downloads endpoint fails for a package", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    try {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        const headers: Record<string, string> = {};
        let body: unknown;
        if (init?.body) {
          const raw = init.body.toString();
          try {
            body = JSON.parse(raw);
          } catch {
            body = raw;
          }
        }
        lastRequest = { url, method, headers, body };
        requests.push(lastRequest);
        if (url.includes("/downloads/")) return new Response("unavailable", { status: 503 });
        if (url.includes("/-/npm/v1/security/advisories/bulk")) {
          return new Response(JSON.stringify({ express: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            name: "express",
            "dist-tags": { latest: "4.0.0" },
            versions: { "4.0.0": { version: "4.0.0", license: "MIT" } },
            time: { created: "2020-01-01", "4.0.0": "2024-01-01" },
            maintainers: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;
      const tool = findTool(analysisTools, "npm_compare");
      const result = (await tool.handler({ packages: ["express"] })) as {
        data: { comparison: Array<{ name: string; weeklyDownloads: number | null }> };
      };
      assert.equal(result.data.comparison[0].weeklyDownloads, null);
    } finally {
      delete process.env.NPM_RETRY_BACKOFF_MS;
    }
  });

  it("npm_health fetches package + downloads", async () => {
    mockFetch(200, packument);
    const tool = findTool(analysisTools, "npm_health");
    await tool.handler({ name: "express" });
    // Registry + weekly downloads + monthly downloads
    assert.ok(requests.length >= 3);
    assert.ok(requests.some((r) => r.url.includes(REGISTRY)));
    assert.ok(requests.some((r) => r.url.includes(DOWNLOADS)));
  });

  it("npm_health assessment reports VULNERABLE when the latest version has open advisories", async () => {
    // Recently-published packument (so it would otherwise be ACTIVE) + a
    // non-empty advisory list. The assessment must surface the CVEs rather
    // than masking them under the maintenance signal.
    const recent = new Date(Date.now() - 7 * 86_400_000).toISOString();
    mockFetchMulti({
      // Audit endpoint goes through registryPost to /-/npm/v1/security/advisories/bulk
      "/-/npm/v1/security/advisories/bulk": {
        express: [{ severity: "high", title: "CVE-2024-0001" }],
      },
      "/downloads/point/last-week": { downloads: 1000, package: "express" },
      "/downloads/point/last-month": { downloads: 4000, package: "express" },
      "/express": {
        name: "express",
        "dist-tags": { latest: "4.18.2" },
        versions: { "4.18.2": { version: "4.18.2", license: "MIT" } },
        time: { created: "2010-01-01", modified: recent, "4.18.2": recent },
        maintainers: [{ name: "dougwilson" }],
      },
    });
    const tool = findTool(analysisTools, "npm_health");
    const result = (await tool.handler({ name: "express" })) as {
      data: { assessment: string; signals: { vulnerabilityCount: number | null } };
    };
    assert.equal(result.data.signals.vulnerabilityCount, 1);
    assert.equal(result.data.assessment, "VULNERABLE");
  });

  it("npm_health assessment stays ACTIVE when there are zero advisories on a recent publish", async () => {
    // Sanity check that the VULNERABLE branch only fires on real findings —
    // an empty advisory array (the common case) must not regress to VULNERABLE.
    const recent = new Date(Date.now() - 7 * 86_400_000).toISOString();
    mockFetchMulti({
      "/-/npm/v1/security/advisories/bulk": { express: [] },
      "/downloads/point/last-week": { downloads: 1000, package: "express" },
      "/downloads/point/last-month": { downloads: 4000, package: "express" },
      "/express": {
        name: "express",
        "dist-tags": { latest: "4.18.2" },
        versions: { "4.18.2": { version: "4.18.2", license: "MIT" } },
        time: { created: "2010-01-01", modified: recent, "4.18.2": recent },
        maintainers: [{ name: "dougwilson" }],
      },
    });
    const tool = findTool(analysisTools, "npm_health");
    const result = (await tool.handler({ name: "express" })) as {
      data: { assessment: string; signals: { vulnerabilityCount: number | null } };
    };
    assert.equal(result.data.signals.vulnerabilityCount, 0);
    assert.equal(result.data.assessment, "ACTIVE");
  });

  it("npm_health reports auditReliable: true on a successful zero-advisory audit", async () => {
    // Distinguishes "audit returned zero advisories" from "audit failed to return".
    // Without the field, a transient 5xx silently downgrades the assessment from
    // VULNERABLE to ACTIVE/MAINTENANCE — callers couldn't tell clean from missing.
    const recent = new Date(Date.now() - 7 * 86_400_000).toISOString();
    mockFetchMulti({
      "/-/npm/v1/security/advisories/bulk": { express: [] },
      "/downloads/point/last-week": { downloads: 1000 },
      "/downloads/point/last-month": { downloads: 4000 },
      "/express": {
        name: "express",
        "dist-tags": { latest: "4.18.2" },
        versions: { "4.18.2": { version: "4.18.2", license: "MIT" } },
        time: { created: "2010-01-01", modified: recent, "4.18.2": recent },
        maintainers: [{ name: "dougwilson" }],
      },
    });
    const tool = findTool(analysisTools, "npm_health");
    const result = (await tool.handler({ name: "express" })) as {
      data: { signals: { auditReliable: boolean; vulnerabilityCount: number | null } };
    };
    assert.equal(result.data.signals.auditReliable, true);
    assert.equal(result.data.signals.vulnerabilityCount, 0);
  });

  it("npm_health assessment is AUDIT_UNKNOWN when audit 5xx's on an otherwise-fine recent package", async () => {
    // The headline assessment must not silently downgrade to ACTIVE/MAINTENANCE
    // just because audit was unreliable. Callers reading only `.assessment`
    // would otherwise see a confident "fine" verdict on unverified data.
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    try {
      const recent = new Date(Date.now() - 7 * 86_400_000).toISOString();
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        const headers: Record<string, string> = {};
        let body: unknown;
        if (init?.body) {
          const raw = init.body.toString();
          try {
            body = JSON.parse(raw);
          } catch {
            body = raw;
          }
        }
        lastRequest = { url, method, headers, body };
        requests.push(lastRequest);
        if (url.includes("/-/npm/v1/security/advisories/bulk")) {
          return new Response("unavailable", { status: 503 });
        }
        if (url.includes("/downloads/")) {
          return new Response(JSON.stringify({ downloads: 1000 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            name: "express",
            "dist-tags": { latest: "4.18.2" },
            versions: { "4.18.2": { version: "4.18.2", license: "MIT" } },
            time: { created: "2010-01-01", modified: recent, "4.18.2": recent },
            maintainers: [{ name: "dougwilson" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;
      const tool = findTool(analysisTools, "npm_health");
      const result = (await tool.handler({ name: "express" })) as {
        data: { assessment: string; signals: { auditReliable: boolean } };
      };
      assert.equal(result.data.signals.auditReliable, false);
      assert.equal(result.data.assessment, "AUDIT_UNKNOWN");
    } finally {
      delete process.env.NPM_RETRY_BACKOFF_MS;
    }
  });

  it("npm_health assessment is AUDIT_UNKNOWN when the packument has no dist-tags.latest", async () => {
    // Mirrors the assessment shape of the audit-5xx case for the "nothing to
    // audit" path. An empty package shouldn't end up as ACTIVE/MAINTENANCE.
    mockFetchMulti({
      "/downloads/point/last-week": { downloads: 0 },
      "/downloads/point/last-month": { downloads: 0 },
      "/ghost": {
        name: "ghost",
        "dist-tags": {},
        versions: {},
        time: { created: "2010-01-01" },
        maintainers: [],
      },
    });
    const tool = findTool(analysisTools, "npm_health");
    const result = (await tool.handler({ name: "ghost" })) as {
      data: { assessment: string; signals: { auditReliable: boolean } };
    };
    assert.equal(result.data.signals.auditReliable, false);
    assert.equal(result.data.assessment, "AUDIT_UNKNOWN");
  });

  it("npm_health assessment stays DEPRECATED even when audit is unreliable", async () => {
    // DEPRECATED takes priority over AUDIT_UNKNOWN — a known-bad package
    // should keep its loudest signal regardless of whether audit ran.
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    try {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        const headers: Record<string, string> = {};
        let body: unknown;
        if (init?.body) {
          const raw = init.body.toString();
          try {
            body = JSON.parse(raw);
          } catch {
            body = raw;
          }
        }
        lastRequest = { url, method, headers, body };
        requests.push(lastRequest);
        if (url.includes("/-/npm/v1/security/advisories/bulk")) {
          return new Response("unavailable", { status: 503 });
        }
        if (url.includes("/downloads/")) {
          return new Response(JSON.stringify({ downloads: 100 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            name: "deadpkg",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": { version: "1.0.0", deprecated: "use newpkg instead", license: "MIT" },
            },
            time: { created: "2020-01-01", "1.0.0": "2024-01-01" },
            maintainers: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;
      const tool = findTool(analysisTools, "npm_health");
      const result = (await tool.handler({ name: "deadpkg" })) as {
        data: { assessment: string };
      };
      assert.equal(result.data.assessment, "DEPRECATED");
    } finally {
      delete process.env.NPM_RETRY_BACKOFF_MS;
    }
  });

  it("npm_health reports auditReliable: false when the audit endpoint 5xx's", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    try {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        const headers: Record<string, string> = {};
        let body: unknown;
        if (init?.body) {
          const raw = init.body.toString();
          try {
            body = JSON.parse(raw);
          } catch {
            body = raw;
          }
        }
        lastRequest = { url, method, headers, body };
        requests.push(lastRequest);
        if (url.includes("/-/npm/v1/security/advisories/bulk")) {
          return new Response("unavailable", { status: 503 });
        }
        if (url.includes("/downloads/")) {
          return new Response(JSON.stringify({ downloads: 1000 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            name: "express",
            "dist-tags": { latest: "4.18.2" },
            versions: { "4.18.2": { version: "4.18.2", license: "MIT" } },
            time: { created: "2010-01-01", "4.18.2": "2024-01-01" },
            maintainers: [{ name: "dougwilson" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;
      const tool = findTool(analysisTools, "npm_health");
      const result = (await tool.handler({ name: "express" })) as {
        data: { signals: { auditReliable: boolean; vulnerabilityCount: number | null } };
      };
      assert.equal(result.data.signals.auditReliable, false);
      assert.equal(result.data.signals.vulnerabilityCount, null);
    } finally {
      delete process.env.NPM_RETRY_BACKOFF_MS;
    }
  });

  it("npm_health reports auditReliable: false when the packument has no dist-tags.latest to audit", async () => {
    // Empty/uninitialized package — no version to audit means the audit signal
    // is absent, not zero. The field should make that explicit.
    mockFetchMulti({
      "/downloads/point/last-week": { downloads: 0 },
      "/downloads/point/last-month": { downloads: 0 },
      "/ghost": {
        name: "ghost",
        "dist-tags": {},
        versions: {},
        time: { created: "2010-01-01" },
        maintainers: [],
      },
    });
    const tool = findTool(analysisTools, "npm_health");
    const result = (await tool.handler({ name: "ghost" })) as {
      data: { signals: { auditReliable: boolean; vulnerabilityCount: number | null } };
    };
    assert.equal(result.data.signals.auditReliable, false);
    assert.equal(result.data.signals.vulnerabilityCount, null);
  });

  it("npm_health stays well-defined when dist-tags.latest names a version absent from versions", async () => {
    // A partially-written packument: `latest` points at 1.0.0 but the version
    // doc has not landed yet. A code comment asserts every downstream read uses
    // optional chaining and is therefore safe -- that claim is load-bearing and
    // breaks the moment someone adds a non-optional read.
    mockFetchMulti({
      "/-/npm/v1/security/advisories/bulk": { halfwritten: [] },
      "/downloads/point/last-week": { downloads: 5 },
      "/downloads/point/last-month": { downloads: 20 },
      "/halfwritten": {
        name: "halfwritten",
        "dist-tags": { latest: "1.0.0" },
        versions: { "0.9.0": { version: "0.9.0", license: "MIT" } },
        time: { created: "2020-01-01", "0.9.0": "2024-01-01" },
        maintainers: [{ name: "alice" }],
      },
    });
    const tool = findTool(analysisTools, "npm_health");
    const result = (await tool.handler({ name: "halfwritten" })) as {
      ok: boolean;
      data: { latest: string; assessment: string; signals: { isDeprecated: unknown; versionCount: number } };
    };
    assert.equal(result.ok, true, "a missing version doc must not throw");
    assert.equal(result.data.latest, "1.0.0");
    // isDeprecated derives from latestVersion?.deprecated -- undefined, so false.
    assert.equal(result.data.signals.isDeprecated, false);
    // versionCount counts what actually exists, not what dist-tags claims.
    assert.equal(result.data.signals.versionCount, 1);
    assert.ok(result.data.assessment.length > 0);
  });

  it("npm_maintainers returns maintainer list", async () => {
    mockFetch(200, {
      ...packument,
      versions: { "4.18.2": { ...packument.versions["4.18.2"], _npmUser: { name: "dougwilson" } } },
    });
    const tool = findTool(analysisTools, "npm_maintainers");
    const result = (await tool.handler({ name: "express" })) as {
      data: { maintainers: { name: string }[] };
    };
    assert.ok(result.data.maintainers.length > 0);
  });

  it("npm_release_frequency analyzes release gaps", async () => {
    mockFetch(200, {
      ...packument,
      versions: { "4.18.1": { version: "4.18.1" }, "4.18.2": { version: "4.18.2" } },
      time: { created: "2010-01-01", "4.18.1": "2023-06-01", "4.18.2": "2024-01-01" },
    });
    const tool = findTool(analysisTools, "npm_release_frequency");
    const result = (await tool.handler({ name: "express" })) as {
      data: { totalVersions: number; analyzed: number };
    };
    assert.equal(result.data.totalVersions, 2);
  });
});

describe("npm_outdated", () => {
  // Minimal abbreviated packument: only what the handler reads.
  const abbrev = (name: string, latest: string, versions: Record<string, { deprecated?: string }>) => ({
    name,
    "dist-tags": { latest },
    versions: Object.fromEntries(
      Object.entries(versions).map(([ver, extra]) => [ver, { name, version: ver, ...extra }]),
    ),
  });

  /** Routes GET /{name} by the last path segment and POST /advisories/bulk by name. */
  function mockRegistry(packuments: Record<string, unknown>, advisories: (body: Record<string, string[]>) => Response) {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/npm/v1/security/advisories/bulk")) {
        return advisories(JSON.parse(String(init?.body ?? "{}")) as Record<string, string[]>);
      }
      const name = decodeURIComponent(url.split("/").pop() ?? "");
      for (const [key, data] of Object.entries(packuments)) {
        if (key === name) {
          return new Response(JSON.stringify(data), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;
  }

  it("classifies major/minor/patch/none/ahead and resolves a range to the version it allows", async () => {
    mockRegistry(
      {
        differ: abbrev("differ", "4.0.0", { "1.0.0": {}, "2.0.0": {}, "3.1.0": {}, "3.1.5": {}, "4.0.0": {} }),
        minor: abbrev("minor", "2.3.0", { "2.1.4": {}, "2.3.0": {} }),
        patch: abbrev("patch", "1.0.5", { "1.0.4": {}, "1.0.5": {} }),
        current: abbrev("current", "1.2.3", { "1.2.3": {} }),
        ahead: abbrev("ahead", "1.0.0", { "1.0.0": {}, "2.0.0": {} }),
      },
      () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    const tool = findTool(analysisTools, "npm_outdated");
    const result = (await tool.handler({
      packages: {
        differ: "1.0.0",
        minor: "2.1.4",
        patch: "1.0.4",
        current: "1.2.3",
        ahead: "2.0.0",
      },
    })) as {
      ok: boolean;
      data: {
        checked: number;
        outdatedCount: number;
        behindCounts: Record<string, number>;
        packages: Array<Record<string, unknown>>;
      };
    };
    assert.equal(result.ok, true);
    const rows = Object.fromEntries(result.data.packages.map((r) => [r.name, r]));
    assert.equal(rows.differ.behind, "major");
    assert.equal(rows.minor.behind, "minor");
    assert.equal(rows.patch.behind, "patch");
    assert.equal(rows.current.behind, "none");
    assert.equal(rows.ahead.behind, "ahead");
    assert.equal(result.data.checked, 5);
    assert.equal(result.data.outdatedCount, 3);
    assert.deepEqual(result.data.behindCounts, { major: 1, minor: 1, patch: 1 });
  });

  it("resolves a range value to the highest published version it allows", async () => {
    mockRegistry(
      { express: abbrev("express", "4.21.0", { "4.18.0": {}, "4.18.2": {}, "4.21.0": {} }) },
      () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    const tool = findTool(analysisTools, "npm_outdated");
    const result = (await tool.handler({ packages: { express: "^4.18.0" } })) as {
      data: { packages: Array<{ requested: string; installed: string; latest: string; behind: string }> };
    };
    const row = result.data.packages[0];
    assert.equal(row.requested, "^4.18.0", "the caller's input is echoed back verbatim");
    assert.equal(row.installed, "4.21.0");
    assert.equal(row.latest, "4.21.0");
    assert.equal(row.behind, "none");
  });

  it("reports latest deprecation and installed deprecation separately", async () => {
    mockRegistry(
      {
        request: abbrev("request", "2.88.2", {
          "2.81.0": { deprecated: "old" },
          "2.88.2": { deprecated: "request has been deprecated" },
        }),
      },
      () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    const tool = findTool(analysisTools, "npm_outdated");
    const result = (await tool.handler({ packages: { request: "2.81.0" } })) as {
      data: {
        packages: Array<{ latestDeprecated: string | false; installedDeprecated: string | false; behind: string }>;
      };
    };
    const row = result.data.packages[0];
    assert.equal(row.latestDeprecated, "request has been deprecated");
    assert.equal(row.installedDeprecated, "old");
    assert.equal(row.behind, "minor");
  });

  it("counts advisories with two batched POSTs (installed set, latest set) and maps a clean name to 0", async () => {
    const bodies: Record<string, string[]>[] = [];
    mockRegistry(
      {
        lodash: abbrev("lodash", "4.17.24", { "4.17.20": {}, "4.17.24": {} }),
        clean: abbrev("clean", "1.0.0", { "1.0.0": {} }),
      },
      (body) => {
        bodies.push(body);
        const out: Record<string, unknown[]> = {};
        if (body.lodash && body.lodash[0] === "4.17.20") out.lodash = [{ id: 1 }, { id: 2 }];
        if (body.lodash && body.lodash[0] === "4.17.24") out.lodash = [{ id: 3 }];
        return new Response(JSON.stringify(out), { status: 200, headers: { "Content-Type": "application/json" } });
      },
    );
    const tool = findTool(analysisTools, "npm_outdated");
    const result = (await tool.handler({ packages: { lodash: "4.17.20", clean: "1.0.0" } })) as {
      data: {
        auditReliable: boolean;
        packages: Array<{ name: string; advisories: { installed: number | null; latest: number | null } }>;
      };
    };
    assert.equal(result.data.auditReliable, true);
    assert.equal(bodies.length, 2, "installed and latest are separate POSTs");
    assert.deepEqual(bodies[0], { lodash: ["4.17.20"], clean: ["1.0.0"] });
    assert.deepEqual(bodies[1], { lodash: ["4.17.24"], clean: ["1.0.0"] });
    const rows = Object.fromEntries(result.data.packages.map((r) => [r.name, r]));
    assert.deepEqual(rows.lodash.advisories, { installed: 2, latest: 1 });
    assert.deepEqual(rows.clean.advisories, { installed: 0, latest: 0 });
  });

  it("returns a row error when no published version matches the installed version/range", async () => {
    mockRegistry(
      { express: abbrev("express", "4.21.0", { "4.18.2": {}, "4.21.0": {} }) },
      () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    const tool = findTool(analysisTools, "npm_outdated");
    const result = (await tool.handler({ packages: { express: "9.9.9" } })) as {
      ok: boolean;
      data: {
        packages: Array<{
          behind: string;
          error?: string;
          latest: string | null;
          wanted: string | null;
          advisories: { installed: number | null; latest: number | null };
        }>;
      };
    };
    assert.equal(result.ok, true);
    const row = result.data.packages[0];
    assert.equal(row.behind, "unknown");
    assert.match(row.error ?? "", /No published version matches "9\.9\.9"/);
    assert.equal(row.latest, "4.21.0", "the latest tag is still reported");
    assert.equal(row.wanted, null);
    assert.deepEqual(row.advisories, { installed: null, latest: null });
  });

  it("returns a row error when the packument has no dist-tags.latest, keeping the resolved installed version", async () => {
    mockRegistry(
      {
        nolatest: {
          name: "nolatest",
          "dist-tags": {},
          versions: {
            "1.0.0": { name: "nolatest", version: "1.0.0" },
            "1.2.0": { name: "nolatest", version: "1.2.0" },
          },
        },
      },
      () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    const tool = findTool(analysisTools, "npm_outdated");
    const result = (await tool.handler({ packages: { nolatest: "^1.0.0" } })) as {
      ok: boolean;
      data: {
        packages: Array<{ installed: string; latest: string | null; wanted?: unknown; behind: string; error?: string }>;
      };
    };
    assert.equal(result.ok, true);
    const row = result.data.packages[0];
    assert.equal(row.installed, "1.2.0");
    assert.equal(row.latest, null);
    assert.equal(row.behind, "unknown");
    assert.match(row.error ?? "", /no dist-tags\.latest/);
  });

  it("keeps the surviving side's advisory count when one of the two POSTs fails", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    try {
      mockRegistry({ lodash: abbrev("lodash", "4.17.24", { "4.17.20": {}, "4.17.24": {} }) }, (body) => {
        if (body.lodash?.[0] === "4.17.20") {
          return new Response(JSON.stringify({ lodash: [{ id: 1 }, { id: 2 }, { id: 3 }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("upstream down", { status: 503 });
      });
      const tool = findTool(analysisTools, "npm_outdated");
      const result = (await tool.handler({ packages: { lodash: "4.17.20" } })) as {
        data: {
          auditReliable: boolean;
          auditError?: string;
          packages: Array<{ advisories: { installed: number | null; latest: number | null } }>;
        };
      };
      assert.equal(result.data.auditReliable, false);
      assert.ok(result.data.auditError);
      assert.deepEqual(result.data.packages[0].advisories, { installed: 3, latest: null });
    } finally {
      delete process.env.NPM_RETRY_BACKOFF_MS;
    }
  });

  it("sends no advisory POST when every row failed, and keeps auditReliable true with null advisories", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    try {
      let posts = 0;
      mockRegistry({}, () => {
        posts++;
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      });
      const tool = findTool(analysisTools, "npm_outdated");
      const result = (await tool.handler({ packages: { "no-such-pkg-zzz": "1.0.0" } })) as {
        ok: boolean;
        data: {
          auditReliable: boolean;
          packages: Array<{ error?: string; advisories: { installed: number | null; latest: number | null } }>;
        };
      };
      assert.equal(result.ok, true);
      assert.equal(posts, 0, "nothing to audit, so no POST");
      assert.equal(result.data.auditReliable, true);
      assert.ok(result.data.packages[0].error, "the null advisories are explained by the row's own error");
      assert.deepEqual(result.data.packages[0].advisories, { installed: null, latest: null });
    } finally {
      delete process.env.NPM_RETRY_BACKOFF_MS;
    }
  });

  it("does not throw when dist-tags.latest names a version absent from versions", async () => {
    mockRegistry(
      {
        halfwritten: {
          name: "halfwritten",
          "dist-tags": { latest: "2.0.0" },
          // 2.0.0 is in the tag but not in `versions` (mid-publish packument).
          versions: { "1.0.0": { name: "halfwritten", version: "1.0.0" } },
        },
      },
      () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    const tool = findTool(analysisTools, "npm_outdated");
    const result = (await tool.handler({ packages: { halfwritten: "1.0.0" } })) as {
      ok: boolean;
      data: { packages: Array<{ behind: string; latestDeprecated: string | false; latest: string }> };
    };
    assert.equal(result.ok, true);
    const row = result.data.packages[0];
    assert.equal(row.latest, "2.0.0");
    assert.equal(row.behind, "major");
    assert.equal(row.latestDeprecated, false);
  });

  it("reads a non-array advisory value as zero advisories", async () => {
    mockRegistry(
      { lodash: abbrev("lodash", "4.17.24", { "4.17.20": {}, "4.17.24": {} }) },
      () =>
        new Response(JSON.stringify({ lodash: null }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const tool = findTool(analysisTools, "npm_outdated");
    const result = (await tool.handler({ packages: { lodash: "4.17.20" } })) as {
      data: {
        auditReliable: boolean;
        packages: Array<{ advisories: { installed: number | null; latest: number | null } }>;
      };
    };
    assert.equal(result.data.auditReliable, true);
    assert.deepEqual(result.data.packages[0].advisories, { installed: 0, latest: 0 });
  });

  it("leaves advisory counts null and reports auditReliable false when the advisory POST fails", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    try {
      mockRegistry(
        { lodash: abbrev("lodash", "4.17.24", { "4.17.20": {}, "4.17.24": {} }) },
        () => new Response("upstream down", { status: 503 }),
      );
      const tool = findTool(analysisTools, "npm_outdated");
      const result = (await tool.handler({ packages: { lodash: "4.17.20" } })) as {
        data: {
          auditReliable: boolean;
          auditError?: string;
          packages: Array<{ advisories: { installed: number | null; latest: number | null } }>;
        };
      };
      assert.equal(result.data.auditReliable, false);
      assert.ok(result.data.auditError);
      assert.deepEqual(result.data.packages[0].advisories, { installed: null, latest: null });
    } finally {
      delete process.env.NPM_RETRY_BACKOFF_MS;
    }
  });

  it("reports auditError on an empty-body advisory 2xx (translateError alone passes ok responses through)", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/npm/v1/security/advisories/bulk")) {
        return new Response("", { status: 200, headers: { "content-length": "0" } });
      }
      return new Response(JSON.stringify(abbrev("lodash", "4.17.24", { "4.17.20": {}, "4.17.24": {} })), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    const tool = findTool(analysisTools, "npm_outdated");
    const result = (await tool.handler({ packages: { lodash: "4.17.20" } })) as {
      data: {
        auditReliable: boolean;
        auditError?: string;
        packages: Array<{ advisories: { installed: number | null; latest: number | null } }>;
      };
    };
    assert.equal(result.data.auditReliable, false);
    assert.match(result.data.auditError ?? "", /empty body/);
    assert.deepEqual(result.data.packages[0].advisories, { installed: null, latest: null });
  });

  it("sends one advisory POST when TWO packages are both up to date", async () => {
    const bodies: Record<string, string[]>[] = [];
    mockRegistry(
      {
        one: abbrev("one", "1.0.0", { "1.0.0": {} }),
        two: abbrev("two", "2.0.0", { "2.0.0": {} }),
      },
      (body) => {
        bodies.push(body);
        return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } });
      },
    );
    const tool = findTool(analysisTools, "npm_outdated");
    await tool.handler({ packages: { one: "1.0.0", two: "2.0.0" } });
    assert.equal(bodies.length, 1, "identical bodies for two packages share one POST");
    assert.deepEqual(bodies[0], { one: ["1.0.0"], two: ["2.0.0"] });
  });

  it("resolves a scoped package name in npm_outdated", async () => {
    mockRegistry(
      { "@types/node": abbrev("@types/node", "26.0.0", { "20.0.0": {}, "26.0.0": {} }) },
      () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    const tool = findTool(analysisTools, "npm_outdated");
    const result = (await tool.handler({ packages: { "@types/node": "20.0.0" } })) as {
      data: { packages: Array<{ name: string; latest: string; behind: string }> };
    };
    assert.equal(result.data.packages[0].name, "@types/node");
    assert.equal(result.data.packages[0].latest, "26.0.0");
    assert.equal(result.data.packages[0].behind, "major");
  });

  it("keeps a failed package row with its error while the other rows resolve", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    try {
      mockRegistry(
        { express: abbrev("express", "4.21.0", { "4.18.2": {}, "4.21.0": {} }) },
        () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
      );
      const tool = findTool(analysisTools, "npm_outdated");
      const result = (await tool.handler({ packages: { express: "4.18.2", "no-such-pkg-zzz": "1.0.0" } })) as {
        ok: boolean;
        data: {
          packages: Array<{
            name: string;
            error?: string;
            behind: string;
            advisories: { installed: number | null; latest: number | null };
          }>;
        };
      };
      assert.equal(result.ok, true);
      const rows = Object.fromEntries(result.data.packages.map((r) => [r.name, r]));
      assert.equal(rows["no-such-pkg-zzz"].behind, "unknown");
      assert.match(rows["no-such-pkg-zzz"].error ?? "", /Not found|404/);
      assert.equal(rows.express.behind, "minor");
      // The failed row was never audited: its counts stay null, while the
      // resolved row gets a real 0 from the advisory POST.
      assert.deepEqual(rows.express.advisories, { installed: 0, latest: 0 });
      assert.deepEqual(rows["no-such-pkg-zzz"].advisories, { installed: null, latest: null });
    } finally {
      delete process.env.NPM_RETRY_BACKOFF_MS;
    }
  });

  it("sends one advisory POST when every package is up to date (installed === latest)", async () => {
    const bodies: Record<string, string[]>[] = [];
    mockRegistry({ current: abbrev("current", "1.2.3", { "1.2.3": {} }) }, (body) => {
      bodies.push(body);
      return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const tool = findTool(analysisTools, "npm_outdated");
    const result = (await tool.handler({ packages: { current: "1.2.3" } })) as {
      data: {
        auditReliable: boolean;
        packages: Array<{ advisories: { installed: number | null; latest: number | null } }>;
      };
    };
    assert.equal(bodies.length, 1, "identical bodies share one POST");
    assert.deepEqual(bodies[0], { current: ["1.2.3"] });
    assert.equal(result.data.auditReliable, true);
    assert.deepEqual(result.data.packages[0].advisories, { installed: 0, latest: 0 });
  });

  it("marks rows that never got a limiter slot before the 60s deadline as truncated", async () => {
    // 11 packages: the limiter (10 in flight) queues the 11th behind the first
    // 10. The first packument fetch to COMPLETE advances Date.now by 61s (it is
    // async — a real setTimeout — so every row is queued before any response
    // lands). When the 11th then acquires its slot, the deadline has passed.
    // If the check sat BEFORE runLimited (at queue time, before any clock
    // advance), all 11 would pass the check and nothing would be truncated.
    const packuments: Record<string, unknown> = {};
    for (let i = 0; i < 11; i++) {
      packuments[`pkg-${i}`] = abbrev(`pkg-${i}`, "1.0.0", { "1.0.0": {} });
    }
    const realNow = Date.now;
    let advanced = false;
    try {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/npm/v1/security/advisories/bulk")) {
          return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
        }
        const name = decodeURIComponent(url.split("/").pop() ?? "");
        await new Promise((r) => setTimeout(r, 1));
        if (!advanced) {
          advanced = true;
          const base = realNow();
          Date.now = () => base + 61_000;
        }
        return new Response(JSON.stringify(packuments[name]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;
      const tool = findTool(analysisTools, "npm_outdated");
      const input = Object.fromEntries(Object.keys(packuments).map((n) => [n, "1.0.0"]));
      const result = (await tool.handler({ packages: input })) as {
        data: { truncated?: boolean; packages: Array<{ name: string; error?: string }> };
      };
      assert.equal(result.data.truncated, true);
      const truncatedRows = result.data.packages.filter((r) => /time budget expired/.test(r.error ?? ""));
      assert.equal(truncatedRows.length, 1, "the queued 11th row is reported as not checked");
    } finally {
      Date.now = realNow;
    }
  });

  it("rejects an empty or whitespace-only installed version up front (400), not as a silent 'up to date'", async () => {
    let fetched = false;
    globalThis.fetch = (async () => {
      fetched = true;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const tool = findTool(analysisTools, "npm_outdated");
    for (const installed of ["", "   "]) {
      const result = (await tool.handler({ packages: { express: installed } })) as {
        ok: boolean;
        status: number;
        error: string;
      };
      assert.equal(result.ok, false, `should reject ${JSON.stringify(installed)}`);
      assert.equal(result.status, 400);
      assert.match(result.error, /Installed version for "express" is empty/);
    }
    assert.equal(fetched, false, "must not hit the registry");
  });

  it("degrades a row whose packument came back as an empty 2xx body instead of throwing", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/npm/v1/security/advisories/bulk")) {
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("", { status: 200, headers: { "content-length": "0" } });
    }) as typeof fetch;
    const tool = findTool(analysisTools, "npm_outdated");
    const result = (await tool.handler({ packages: { express: "4.18.2" } })) as {
      ok: boolean;
      data: { packages: Array<{ error?: string; behind: string }> };
    };
    assert.equal(result.ok, true);
    assert.equal(result.data.packages[0].behind, "unknown");
    assert.match(result.data.packages[0].error ?? "", /empty body/);
  });

  it("rejects an empty map and an invalid package name with 400 before any fetch", async () => {
    const tool = findTool(analysisTools, "npm_outdated");
    const empty = (await tool.handler({ packages: {} })) as { ok: boolean; status: number; error: string };
    assert.equal(empty.ok, false);
    assert.equal(empty.status, 400);
    const bad = (await tool.handler({ packages: { "bad name!": "1.0.0" } })) as {
      ok: boolean;
      status: number;
      error: string;
    };
    assert.equal(bad.ok, false);
    assert.equal(bad.status, 400);
    assert.match(bad.error, /Invalid package name/);
  });
});

// ─── Registry ───

describe("Registry handlers", () => {
  it("npm_registry_stats calls downloads API", async () => {
    mockFetch(200, { downloads: 50000000 });
    const tool = findTool(registryTools, "npm_registry_stats");
    await tool.handler({});
    assert.ok(lastRequest!.url.includes(`${DOWNLOADS}/downloads/point/last-week`));
  });

  it("npm_registry_stats passes custom period", async () => {
    mockFetch(200, { downloads: 50000000 });
    const tool = findTool(registryTools, "npm_registry_stats");
    await tool.handler({ period: "last-month" });
    assert.ok(lastRequest!.url.includes("/downloads/point/last-month"));
  });

  it("npm_recent_changes fetches the CouchDB changes feed in descending order", async () => {
    // More specific route (/_changes) must come first — mockFetchMulti matches in order.
    mockFetchMulti({
      "/_changes": {
        results: [
          { seq: 999, id: "foo", changes: [{ rev: "1-abc" }] },
          { seq: 998, id: "bar", changes: [{ rev: "2-def" }] },
        ],
      },
      "replicate.npmjs.com/": { doc_count: 3_000_000 },
    });

    const tool = findTool(registryTools, "npm_recent_changes");
    const result = (await tool.handler({})) as {
      ok: boolean;
      data: {
        registryPackageCount: number | null;
        changes: Array<{ package: string; rev: string }>;
      };
    };
    assert.equal(result.ok, true);
    assert.equal(result.data.changes.length, 2);
    assert.equal(result.data.changes[0].package, "foo");
    assert.equal(result.data.changes[0].rev, "1-abc");
    // Ensure descending order was requested explicitly (avoids update_seq arithmetic).
    assert.ok(requests.some((r) => r.url.includes(REPLICATE) && r.url.includes("descending=true")));
  });

  it("npm_recent_changes applies the limit query param", async () => {
    mockFetchMulti({
      "/_changes": { results: [] },
      "replicate.npmjs.com/": { doc_count: 3_000_000 },
    });
    const tool = findTool(registryTools, "npm_recent_changes");
    await tool.handler({ limit: 42 });
    const changesReq = requests.find((r) => r.url.includes("/_changes"));
    assert.ok(changesReq);
    assert.ok(changesReq!.url.includes("limit=42"));
  });

  it("npm_recent_changes defaults limit to 25 when unspecified", async () => {
    mockFetchMulti({
      "/_changes": { results: [] },
      "replicate.npmjs.com/": { doc_count: 3_000_000 },
    });
    const tool = findTool(registryTools, "npm_recent_changes");
    await tool.handler({});
    const changesReq = requests.find((r) => r.url.includes("/_changes"));
    assert.ok(changesReq);
    assert.ok(changesReq!.url.includes("limit=25"));
  });

  it("npm_recent_changes still returns changes when db-info fetch fails", async () => {
    // /_changes succeeds (200), but the db-info route (base /) returns 500.
    globalThis.fetch = (async (input: string | URL | Request, _init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/_changes")) {
        return new Response(
          JSON.stringify({
            results: [{ seq: 1, id: "solo", changes: [{ rev: "1-zzz" }] }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("boom", { status: 500 });
    }) as typeof fetch;

    const tool = findTool(registryTools, "npm_recent_changes");
    const result = (await tool.handler({})) as {
      ok: boolean;
      data: { registryPackageCount: number | null; changes: unknown[] };
    };
    assert.equal(result.ok, true);
    assert.equal(result.data.registryPackageCount, null);
    assert.equal(result.data.changes.length, 1);
  });

  it("npm_recent_changes surfaces translated errors when the changes feed fails", async () => {
    // Both requests 503 — the handler must short-circuit with an error from /_changes.
    mockFetch(503, "Service Unavailable");
    const tool = findTool(registryTools, "npm_recent_changes");
    const result = (await tool.handler({})) as { ok: boolean; status: number; error?: string };
    assert.equal(result.ok, false);
    assert.equal(result.status, 503);
  });
});

// ─── Auth (requires NPM_TOKEN) ───

describe("Auth handlers", () => {
  it("npm_whoami calls GET /-/whoami with Bearer token", async () => {
    mockFetch(200, { username: "testuser" });
    const tool = findTool(authTools, "npm_whoami");
    await tool.handler({});
    assert.equal(lastRequest!.url, `${REGISTRY}/-/whoami`);
    assert.equal(lastRequest!.headers.Authorization, "Bearer test-token-123");
  });

  it("npm_profile calls GET /-/npm/v1/user", async () => {
    mockFetch(200, { name: "testuser", email: "test@test.com", tfa: null });
    const tool = findTool(authTools, "npm_profile");
    await tool.handler({});
    assert.equal(lastRequest!.url, `${REGISTRY}/-/npm/v1/user`);
    assert.equal(lastRequest!.headers.Authorization, "Bearer test-token-123");
  });

  it("npm_profile transforms snake_case to camelCase", async () => {
    mockFetch(200, { name: "testuser", email_verified: true, tfa: { pending: false, mode: "auth-and-writes" } });
    const tool = findTool(authTools, "npm_profile");
    const result = (await tool.handler({})) as {
      data: { emailVerified: boolean; tfa: { enabled: boolean; mode: string; pending?: boolean } };
    };
    assert.equal(result.data.emailVerified, true);
    assert.equal(result.data.tfa.enabled, true);
    assert.equal(result.data.tfa.mode, "auth-and-writes");
    // pending omitted when false — keeps the payload tight and signals "fully enabled"
    assert.ok(!("pending" in result.data.tfa));
  });

  it("npm_profile reports tfa.enabled=false when 2FA enrollment is pending", async () => {
    // `pending: true` means setup started but is not complete — protection isn't
    // yet in force. npm_check_auth treats this as disabled; npm_profile must
    // agree (regression: earlier versions reported enabled=true on pending).
    mockFetch(200, { name: "testuser", tfa: { pending: true, mode: "auth-only" } });
    const tool = findTool(authTools, "npm_profile");
    const result = (await tool.handler({})) as {
      data: { tfa: { enabled: boolean; mode: string; pending?: boolean } };
    };
    assert.equal(result.data.tfa.enabled, false);
    assert.equal(result.data.tfa.mode, "auth-only");
    assert.equal(result.data.tfa.pending, true);
  });

  it("npm_profile reports tfa.enabled=false when no tfa object is present", async () => {
    mockFetch(200, { name: "testuser", tfa: null });
    const tool = findTool(authTools, "npm_profile");
    const result = (await tool.handler({})) as { data: { tfa: { enabled: boolean } } };
    assert.equal(result.data.tfa.enabled, false);
  });

  it("npm_verify_token reports tfa.enabled=true with mode when 2FA is active", async () => {
    // /-/whoami + /-/npm/v1/user fire in parallel; mockFetchMulti routes by path.
    mockFetchMulti({
      "/-/whoami": { username: "testuser" },
      "/-/npm/v1/user": { name: "testuser", tfa: { pending: false, mode: "auth-and-writes" } },
    });
    const tool = findTool(authTools, "npm_verify_token");
    const result = (await tool.handler({})) as {
      data: { tokenValid: boolean; tfa: { enabled: boolean; mode?: string; pending?: boolean } };
    };
    assert.equal(result.data.tokenValid, true);
    assert.equal(result.data.tfa.enabled, true);
    assert.equal(result.data.tfa.mode, "auth-and-writes");
    // pending omitted when false — matches the shape npm_profile emits.
    assert.ok(!("pending" in result.data.tfa));
  });

  it("npm_verify_token reports tfa.enabled=false when 2FA enrollment is pending", async () => {
    // Regression guard: an earlier version of this handler reported enabled=true
    // whenever the tfa object was present, disagreeing with npm_profile and
    // npm_check_auth. All three must read the same token's 2FA state the same way.
    mockFetchMulti({
      "/-/whoami": { username: "testuser" },
      "/-/npm/v1/user": { name: "testuser", tfa: { pending: true, mode: "auth-only" } },
    });
    const tool = findTool(authTools, "npm_verify_token");
    const result = (await tool.handler({})) as {
      data: { tfa: { enabled: boolean; mode?: string; pending?: boolean } };
    };
    assert.equal(result.data.tfa.enabled, false);
    assert.equal(result.data.tfa.mode, "auth-only");
    assert.equal(result.data.tfa.pending, true);
  });

  it("npm_verify_token reports tfa.enabled=false when no tfa object is present", async () => {
    mockFetchMulti({
      "/-/whoami": { username: "testuser" },
      "/-/npm/v1/user": { name: "testuser", tfa: null },
    });
    const tool = findTool(authTools, "npm_verify_token");
    const result = (await tool.handler({})) as { data: { tfa: { enabled: boolean } } };
    assert.equal(result.data.tfa.enabled, false);
  });

  it("npm_tokens calls GET /-/npm/v1/tokens", async () => {
    mockFetch(200, { total: 2, objects: [], urls: {} });
    const tool = findTool(authTools, "npm_tokens");
    await tool.handler({});
    assert.equal(lastRequest!.url, `${REGISTRY}/-/npm/v1/tokens`);
  });

  it("npm_tokens passes pagination params", async () => {
    mockFetch(200, { total: 0, objects: [], urls: {} });
    const tool = findTool(authTools, "npm_tokens");
    await tool.handler({ page: 1, perPage: 50 });
    assert.ok(lastRequest!.url.includes("page=1"));
    assert.ok(lastRequest!.url.includes("perPage=50"));
  });

  it("npm_whoami returns auth error without token", async () => {
    const saved = process.env.NPM_TOKEN;
    delete process.env.NPM_TOKEN;
    const tool = findTool(authTools, "npm_whoami");
    const result = (await tool.handler({})) as { ok: boolean; status: number };
    assert.equal(result.ok, false);
    assert.equal(result.status, 401);
    process.env.NPM_TOKEN = saved;
  });
});

// ─── Access ───

describe("Access handlers", () => {
  it("npm_collaborators calls GET /-/package/{name}/collaborators", async () => {
    mockFetch(200, { testuser: "read-write" });
    const tool = findTool(accessTools, "npm_collaborators");
    await tool.handler({ name: "express" });
    assert.ok(lastRequest!.url.includes("/-/package/express/collaborators"));
    assert.equal(lastRequest!.headers.Authorization, "Bearer test-token-123");
  });

  it("npm_package_access returns scoped package info", async () => {
    mockFetch(200, { testuser: "read-write" });
    const tool = findTool(accessTools, "npm_package_access");
    const result = (await tool.handler({ name: "@yawlabs/npmjs-mcp" })) as {
      data: { isScoped: boolean; scope: string };
    };
    assert.equal(result.data.isScoped, true);
    assert.equal(result.data.scope, "@yawlabs");
  });

  it("npm_package_access returns partial result when /access fails but /collaborators succeeds", async () => {
    // Two parallel fetches; if one succeeds and the other doesn't, the handler
    // should populate what it could read instead of erroring out entirely.
    // Real-world: tokens with mixed scopes that can see collaborators but not
    // the access settings (or vice versa).
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    try {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        const headers: Record<string, string> = {};
        if (init?.headers) {
          for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
            headers[k] = v;
          }
        }
        lastRequest = { url, method, headers, body: undefined };
        requests.push(lastRequest);
        if (url.endsWith("/access")) return new Response("forbidden", { status: 403 });
        if (url.endsWith("/collaborators")) {
          return new Response(JSON.stringify({ alice: "read-write" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }) as typeof fetch;
      const tool = findTool(accessTools, "npm_package_access");
      const result = (await tool.handler({ name: "@yawlabs/npmjs-mcp" })) as {
        ok: boolean;
        data: {
          collaborators?: Array<{ username: string; permissions: string }>;
          access?: unknown;
        };
      };
      assert.equal(result.ok, true);
      assert.ok(result.data.collaborators, "collaborators must be populated when its fetch succeeded");
      assert.equal(result.data.collaborators![0].username, "alice");
      assert.equal(result.data.access, undefined, "access must be omitted when its fetch failed");
    } finally {
      delete process.env.NPM_RETRY_BACKOFF_MS;
    }
  });
});

// ─── Organizations ───

describe("Org handlers", () => {
  it("npm_org_members calls GET /-/org/{org}/user", async () => {
    mockFetch(200, { testuser: "owner" });
    const tool = findTool(orgTools, "npm_org_members");
    await tool.handler({ org: "yawlabs" });
    assert.ok(lastRequest!.url.includes("/-/org/yawlabs/user"));
  });

  it("npm_org_packages calls GET /-/org/{org}/package", async () => {
    mockFetch(200, { "@yawlabs/npmjs-mcp": "write" });
    const tool = findTool(orgTools, "npm_org_packages");
    await tool.handler({ org: "yawlabs" });
    assert.ok(lastRequest!.url.includes("/-/org/yawlabs/package"));
  });

  it("npm_org_teams calls GET /-/org/{org}/team", async () => {
    mockFetch(200, ["developers", "owners"]);
    const tool = findTool(orgTools, "npm_org_teams");
    await tool.handler({ org: "yawlabs" });
    assert.ok(lastRequest!.url.includes("/-/org/yawlabs/team"));
  });

  it("npm_team_packages calls GET /-/team/{org}/{team}/package", async () => {
    mockFetch(200, { "@yawlabs/npmjs-mcp": "read-write" });
    const tool = findTool(orgTools, "npm_team_packages");
    await tool.handler({ org: "yawlabs", team: "developers" });
    assert.ok(lastRequest!.url.includes("/-/team/yawlabs/developers/package"));
  });

  it("npm_team_members calls GET /-/team/{org}/{team}/user and shapes response", async () => {
    mockFetch(200, { alice: "developer", bob: "developer" });
    const tool = findTool(orgTools, "npm_team_members");
    const result = (await tool.handler({ org: "yawlabs", team: "developers" })) as {
      ok: boolean;
      data: { memberCount: number; members: Array<{ username: string; role: string }> };
    };
    assert.ok(lastRequest!.url.includes("/-/team/yawlabs/developers/user"));
    assert.equal(result.ok, true);
    assert.equal(result.data.memberCount, 2);
    assert.deepEqual(result.data.members.map((m) => m.username).sort(), ["alice", "bob"]);
  });

  it("npm_team_members rejects malformed org/team before hitting the network", async () => {
    const tool = findTool(orgTools, "npm_team_members");
    const result = (await tool.handler({ org: "bad scope", team: "developers" })) as {
      ok: boolean;
      status: number;
      error: string;
    };
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.match(result.error, /scope/i);
  });

  it("npm_org_members rejects malformed org before hitting the network", async () => {
    const tool = findTool(orgTools, "npm_org_members");
    const result = (await tool.handler({ org: "bad\norg" })) as { ok: boolean; status: number; error: string };
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.match(result.error, /scope/i);
  });

  it("npm_org_packages rejects malformed org before hitting the network", async () => {
    const tool = findTool(orgTools, "npm_org_packages");
    const result = (await tool.handler({ org: "../etc/passwd" })) as { ok: boolean; status: number; error: string };
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.match(result.error, /scope/i);
  });

  it("npm_org_teams rejects malformed org before hitting the network", async () => {
    const tool = findTool(orgTools, "npm_org_teams");
    const result = (await tool.handler({ org: "" })) as { ok: boolean; status: number; error: string };
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.match(result.error, /empty/i);
  });

  it("npm_team_packages rejects malformed org before hitting the network", async () => {
    const tool = findTool(orgTools, "npm_team_packages");
    const result = (await tool.handler({ org: "bad org", team: "developers" })) as {
      ok: boolean;
      status: number;
      error: string;
    };
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.match(result.error, /scope/i);
  });

  it("npm_team_packages rejects malformed team before hitting the network", async () => {
    const tool = findTool(orgTools, "npm_team_packages");
    const result = (await tool.handler({ org: "yawlabs", team: "bad\nteam" })) as {
      ok: boolean;
      status: number;
      error: string;
    };
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.match(result.error, /team/i);
  });

  it("npm_org_members strips leading @ and accepts valid scope", async () => {
    mockFetch(200, { alice: "owner" });
    const tool = findTool(orgTools, "npm_org_members");
    const result = (await tool.handler({ org: "@yawlabs" })) as { ok: boolean; data: { memberCount: number } };
    assert.equal(result.ok, true);
    assert.ok(lastRequest!.url.includes("/-/org/yawlabs/user"));
    assert.equal(result.data.memberCount, 1);
  });
});

// ─── Provenance ───

describe("Provenance handlers", () => {
  it("npm_provenance calls GET /-/npm/v1/attestations/{name}@{version}", async () => {
    mockFetch(200, { attestations: [] });
    const tool = findTool(provenanceTools, "npm_provenance");
    await tool.handler({ name: "express", version: "4.18.2" });
    assert.ok(lastRequest!.url.includes("/-/npm/v1/attestations/express@4.18.2"));
  });

  it("npm_provenance detects SLSA provenance", async () => {
    mockFetch(200, {
      attestations: [
        { predicateType: "https://slsa.dev/provenance/v1", bundle: {} },
        { predicateType: "https://npmjs.com/attestation/publish/v1", bundle: {} },
      ],
    });
    const tool = findTool(provenanceTools, "npm_provenance");
    const result = (await tool.handler({ name: "express", version: "4.18.2" })) as {
      data: { hasProvenance: boolean; hasPublishAttestation: boolean; attestationCount: number };
    };
    assert.equal(result.data.hasProvenance, true);
    assert.equal(result.data.hasPublishAttestation, true);
    assert.equal(result.data.attestationCount, 2);
  });

  it("npm_provenance URL-encodes versions containing '+' build metadata", async () => {
    // SemVer build-metadata versions like 1.0.0-beta+exp.sha.5114f85 contain '+'
    // which URL-decoders treat as space. Without explicit encodeURIComponent on
    // the version arg, the registry sees `1.0.0-beta exp.sha.5114f85` and 404s
    // silently. This guards the encoding.
    mockFetch(200, { attestations: [] });
    const tool = findTool(provenanceTools, "npm_provenance");
    await tool.handler({ name: "express", version: "1.0.0-beta+exp.sha.5114f85" });
    assert.ok(
      lastRequest!.url.includes("1.0.0-beta%2Bexp.sha.5114f85"),
      `expected encoded '+' in URL, got: ${lastRequest!.url}`,
    );
    assert.equal(lastRequest!.url.includes("1.0.0-beta+exp.sha.5114f85"), false, "raw '+' must not appear in the URL");
  });
});

// ─── User Packages ───

describe("User packages handler", () => {
  it("npm_user_packages calls GET /-/user/org.couchdb.user:{username}/package", async () => {
    mockFetch(200, { "@yawlabs/npmjs-mcp": "write", "test-pkg": "read" });
    const tool = findTool(authTools, "npm_user_packages");
    await tool.handler({ username: "testuser" });
    assert.ok(lastRequest!.url.includes("/-/user/org.couchdb.user:testuser/package"));
    assert.equal(lastRequest!.headers.Authorization, "Bearer test-token-123");
  });

  it("npm_user_packages returns structured package list", async () => {
    mockFetch(200, { "@yawlabs/npmjs-mcp": "write", "test-pkg": "read" });
    const tool = findTool(authTools, "npm_user_packages");
    const result = (await tool.handler({ username: "testuser" })) as {
      data: { packageCount: number; packages: { name: string; access: string }[] };
    };
    assert.equal(result.data.packageCount, 2);
    assert.ok(result.data.packages.some((p) => p.name === "@yawlabs/npmjs-mcp"));
  });
});

// ─── TypeScript Types ───

describe("Types handler", () => {
  it("npm_types checks built-in types and @types package in parallel", async () => {
    mockFetchMulti({
      "/express/latest": {
        name: "express",
        version: "4.18.2",
        dist: { shasum: "abc", tarball: "t" },
      },
      "/@types%2Fexpress": {
        name: "@types/express",
        "dist-tags": { latest: "4.17.21" },
        versions: {},
      },
    });
    const tool = findTool(packageTools, "npm_types");
    const result = (await tool.handler({ name: "express" })) as {
      data: { builtinTypes: boolean; typesPackage: { name: string; latest: string } | null };
    };
    assert.equal(result.data.builtinTypes, false);
    assert.ok(result.data.typesPackage);
    assert.equal(result.data.typesPackage!.name, "@types/express");
  });

  it("npm_types install advice names both npm and oam", async () => {
    mockFetchMulti({
      "/express/latest": { name: "express", version: "4.18.2", dist: { shasum: "abc", tarball: "t" } },
      "/@types%2Fexpress": { name: "@types/express", "dist-tags": { latest: "4.17.21" }, versions: {} },
    });
    const tool = findTool(packageTools, "npm_types");
    const result = (await tool.handler({ name: "express" })) as { data: { recommendation: string } };
    assert.match(result.data.recommendation, /npm install -D @types\/express/);
    assert.match(result.data.recommendation, /oam add -D @types\/express/);
  });

  it("npm_types detects built-in types field", async () => {
    mockFetch(200, {
      name: "zod",
      version: "3.24.0",
      types: "./index.d.ts",
      dist: { shasum: "abc", tarball: "t" },
    });
    const tool = findTool(packageTools, "npm_types");
    const result = (await tool.handler({ name: "zod" })) as {
      data: { builtinTypes: boolean; typesEntry: string; recommendation: string };
    };
    assert.equal(result.data.builtinTypes, true);
    assert.equal(result.data.typesEntry, "./index.d.ts");
    assert.match(result.data.recommendation, /Built-in types included/);
  });

  it("npm_types handles scoped package @types naming", async () => {
    mockFetchMulti({
      "/@anthropic-ai%2Fsdk/latest": {
        name: "@anthropic-ai/sdk",
        version: "1.0.0",
        types: "./index.d.ts",
        dist: { shasum: "abc", tarball: "t" },
      },
      "/@types%2Fanthropic-ai__sdk": {
        name: "@types/anthropic-ai__sdk",
        "dist-tags": { latest: "1.0.0" },
      },
    });
    const tool = findTool(packageTools, "npm_types");
    const result = (await tool.handler({ name: "@anthropic-ai/sdk" })) as {
      data: { builtinTypes: boolean };
    };
    assert.equal(result.data.builtinTypes, true);
  });

  it("npm_types falls back to the legacy 'typings' field when 'types' is absent", async () => {
    // Many pre-2020 packages used `typings` instead of `types`. The v.types ||
    // v.typings expression covers both — without this, an older package would
    // mis-report "no built-in types" and we'd push users to @types/* that
    // doesn't exist.
    mockFetchMulti({
      "/oldpkg/latest": {
        name: "oldpkg",
        version: "1.0.0",
        typings: "./legacy.d.ts",
        dist: { shasum: "abc", tarball: "t" },
      },
      // @types/oldpkg: 404 — irrelevant because built-in wins anyway.
      "/@types%2Foldpkg": {},
    });
    const tool = findTool(packageTools, "npm_types");
    const result = (await tool.handler({ name: "oldpkg" })) as {
      data: { builtinTypes: boolean; typesEntry?: string };
    };
    assert.equal(result.data.builtinTypes, true);
    assert.equal(result.data.typesEntry, "./legacy.d.ts");
  });

  it("npm_types recommends nothing when neither built-in nor @types/* is available", async () => {
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    try {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        const headers: Record<string, string> = {};
        if (init?.headers) {
          for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
            headers[k] = v;
          }
        }
        lastRequest = { url, method, headers, body: undefined };
        requests.push(lastRequest);
        if (url.endsWith("/no-types-pkg/latest")) {
          return new Response(
            JSON.stringify({
              name: "no-types-pkg",
              version: "1.0.0",
              dist: { shasum: "abc", tarball: "t" },
              // No types, no typings.
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        // @types/no-types-pkg 404
        return new Response("Not Found", { status: 404 });
      }) as typeof fetch;
      const tool = findTool(packageTools, "npm_types");
      const result = (await tool.handler({ name: "no-types-pkg" })) as {
        data: { builtinTypes: boolean; typesPackage: unknown; recommendation: string; typesLookupReliable: boolean };
      };
      assert.equal(result.data.builtinTypes, false);
      assert.equal(result.data.typesPackage, null);
      assert.match(result.data.recommendation, /No TypeScript types available/);
      // A 404 is proof the @types package does not exist, so the absence is
      // trustworthy and the flat "no types available" wording is earned.
      assert.equal(result.data.typesLookupReliable, true);
    } finally {
      delete process.env.NPM_RETRY_BACKOFF_MS;
    }
  });

  it("npm_types does not claim 'no types available' when the @types lookup failed for a non-404 reason", async () => {
    // A 5xx means we could not look. Reporting a definitive absence there
    // states something the run never established.
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    try {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/flaky-pkg/latest")) {
          return new Response(
            JSON.stringify({ name: "flaky-pkg", version: "1.0.0", dist: { shasum: "abc", tarball: "t" } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        // @types/flaky-pkg -> 503, not 404.
        return new Response("unavailable", { status: 503 });
      }) as typeof fetch;

      const tool = findTool(packageTools, "npm_types");
      const result = (await tool.handler({ name: "flaky-pkg" })) as {
        data: { typesPackage: unknown; recommendation: string; typesLookupReliable: boolean };
      };
      assert.equal(result.data.typesLookupReliable, false);
      assert.equal(
        result.data.typesPackage,
        null,
        "null here means 'unknown', which typesLookupReliable disambiguates",
      );
      assert.match(result.data.recommendation, /Could not determine/);
      assert.equal(
        /No TypeScript types available/.test(result.data.recommendation),
        false,
        "must not assert an absence it could not verify",
      );
    } finally {
      delete process.env.NPM_RETRY_BACKOFF_MS;
    }
  });
});

// ─── Trusted Publishers ───

describe("Trust handler", () => {
  it("npm_trusted_publishers calls GET /-/package/{name}/trust", async () => {
    mockFetch(200, []);
    const tool = findTool(trustTools, "npm_trusted_publishers");
    await tool.handler({ name: "express" });
    assert.ok(lastRequest!.url.includes("/-/package/express/trust"));
    assert.equal(lastRequest!.headers.Authorization, "Bearer test-token-123");
  });

  it("npm_trusted_publishers parses GitHub trust config", async () => {
    mockFetch(200, [
      {
        id: "tp-1",
        type: "github",
        claims: {
          repository: "expressjs/express",
          workflow_ref: { file: "release.yml" },
          environment: "production",
        },
      },
    ]);
    const tool = findTool(trustTools, "npm_trusted_publishers");
    const result = (await tool.handler({ name: "express" })) as {
      data: {
        trustedPublisherCount: number;
        trustedPublishers: { provider: string; repository: string; workflowFile: string }[];
      };
    };
    assert.equal(result.data.trustedPublisherCount, 1);
    assert.equal(result.data.trustedPublishers[0].provider, "github");
    assert.equal(result.data.trustedPublishers[0].repository, "expressjs/express");
    assert.equal(result.data.trustedPublishers[0].workflowFile, "release.yml");
  });

  it("npm_trusted_publishers parses GitLab trust config", async () => {
    mockFetch(200, [
      {
        id: "tp-2",
        type: "gitlab",
        claims: {
          project_path: "group/project",
          ci_config_ref_uri: { file: ".gitlab-ci.yml" },
          environment: "staging",
        },
      },
    ]);
    const tool = findTool(trustTools, "npm_trusted_publishers");
    const result = (await tool.handler({ name: "example" })) as {
      data: {
        trustedPublishers: Array<{
          provider: string;
          project?: string;
          configFile?: string;
          environment?: string;
        }>;
      };
    };
    const tp = result.data.trustedPublishers[0];
    assert.equal(tp.provider, "gitlab");
    assert.equal(tp.project, "group/project");
    assert.equal(tp.configFile, ".gitlab-ci.yml");
    assert.equal(tp.environment, "staging");
  });

  it("npm_trusted_publishers parses CircleCI trust config", async () => {
    mockFetch(200, [
      {
        id: "tp-3",
        type: "circleci",
        claims: {
          project_id: "abc-123",
          context_ids: ["ctx-a", "ctx-b"],
        },
      },
    ]);
    const tool = findTool(trustTools, "npm_trusted_publishers");
    const result = (await tool.handler({ name: "example" })) as {
      data: { trustedPublishers: Array<{ provider: string; project?: string; context?: string[] }> };
    };
    const tp = result.data.trustedPublishers[0];
    assert.equal(tp.provider, "circleci");
    assert.equal(tp.project, "abc-123");
    assert.deepEqual(tp.context, ["ctx-a", "ctx-b"]);
  });
});

// ─── Workflows ───

describe("Workflow handlers", () => {
  it("npm_check_auth returns unauthenticated when no token", async () => {
    const saved = process.env.NPM_TOKEN;
    delete process.env.NPM_TOKEN;
    const tool = findTool(workflowTools, "npm_check_auth");
    const result = (await tool.handler({})) as { ok: boolean; data: { authenticated: boolean } };
    assert.equal(result.ok, true);
    assert.equal(result.data.authenticated, false);
    process.env.NPM_TOKEN = saved;
  });

  it("npm_check_auth checks whoami and profile when authenticated", async () => {
    mockFetchMulti({
      "/-/whoami": { username: "testuser" },
      "/-/npm/v1/user": { name: "testuser", tfa: null },
      "/-/npm/v1/tokens": {
        total: 1,
        objects: [{ token: "npm_***", key: "k1", readonly: false, cidr_whitelist: [], created: "", updated: "" }],
      },
    });
    const tool = findTool(workflowTools, "npm_check_auth");
    const result = (await tool.handler({})) as { data: { authenticated: boolean; username: string } };
    assert.equal(result.data.authenticated, true);
    assert.equal(result.data.username, "testuser");
  });

  it("npm_publish_preflight returns auth error without token", async () => {
    const saved = process.env.NPM_TOKEN;
    delete process.env.NPM_TOKEN;
    const tool = findTool(workflowTools, "npm_publish_preflight");
    const result = (await tool.handler({ name: "@yawlabs/test" })) as {
      data: { failCount: number; checks: { check: string; status: string }[] };
    };
    assert.ok(result.data.failCount > 0);
    assert.ok(result.data.checks.some((c) => c.check === "NPM_TOKEN configured" && c.status === "fail"));
    process.env.NPM_TOKEN = saved;
  });

  it("npm_publish_preflight surfaces a warn check when packument fetch returns non-{200,404}", async () => {
    // Token is set in the harness; whoami/profile/tokens succeed, packument 503s.
    // Zero backoff so the retry loop on the 503 doesn't slow the suite.
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    try {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/-/whoami")) {
          return new Response(JSON.stringify({ username: "alice" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/-/npm/v1/user")) {
          return new Response(JSON.stringify({ name: "alice", tfa: null }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/-/npm/v1/tokens")) {
          return new Response(JSON.stringify({ total: 0, objects: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        // Packument fetch -> 503
        return new Response("service unavailable", { status: 503 });
      }) as typeof fetch;

      const tool = findTool(workflowTools, "npm_publish_preflight");
      const result = (await tool.handler({ name: "@yawlabs/test" })) as {
        data: {
          warnCount: number;
          checks: { check: string; status: string; detail: string }[];
        };
      };
      const availabilityCheck = result.data.checks.find((c) => c.check === "Package name availability");
      assert.ok(availabilityCheck, "expected a Package name availability check entry");
      assert.equal(availabilityCheck!.status, "warn");
      assert.match(availabilityCheck!.detail, /503/);
    } finally {
      delete process.env.NPM_RETRY_BACKOFF_MS;
    }
  });

  it("npm_check_auth populates the ifPublishFails hand-off structure when 2FA is enabled", async () => {
    // Agents key off this exact shape to surface a "human, run this in your terminal"
    // action. The structure is unreachable in existing tests (all use tfa: null),
    // so a field rename would silently break the UX path.
    mockFetchMulti({
      "/-/whoami": { username: "alice" },
      "/-/npm/v1/user": { name: "alice", tfa: { mode: "auth-and-writes", pending: false } },
      "/-/npm/v1/tokens": {
        total: 1,
        objects: [{ token: "npm_***", key: "k1", readonly: false, cidr_whitelist: [], created: "", updated: "" }],
      },
    });
    const tool = findTool(workflowTools, "npm_check_auth");
    const result = (await tool.handler({})) as {
      data: {
        twoFactorAuth: string;
        canPublishHeadless: boolean | null;
        ifPublishFails?: {
          errorType: string;
          humanAction: { label: string; command: string; context: string };
          permanentFix: { label: string; url: string; instructions: string };
        };
      };
    };
    assert.equal(result.data.twoFactorAuth, "auth-and-writes");
    assert.equal(result.data.canPublishHeadless, null);
    assert.ok(result.data.ifPublishFails, "ifPublishFails should be present when 2FA is on");
    assert.equal(result.data.ifPublishFails!.errorType, "2FA_REQUIRED");
    assert.match(result.data.ifPublishFails!.humanAction.command, /npm publish/);
    assert.match(result.data.ifPublishFails!.humanAction.command, /--auth-type=web/);
    assert.ok(result.data.ifPublishFails!.permanentFix.url);
    assert.match(result.data.ifPublishFails!.permanentFix.instructions, /Granular Access Token/);
  });

  it("npm_check_auth's 2FA guidance names a bypass-enabled Granular token, never a classic or automation token", async () => {
    // Classic tokens (including Automation tokens) were revoked on 2025-12-09.
    // "automation token" was the label on every publish hand-off until then.
    mockFetchMulti({
      "/-/whoami": { username: "alice" },
      "/-/npm/v1/user": { name: "alice", tfa: { mode: "auth-and-writes", pending: false } },
      "/-/npm/v1/tokens": {
        total: 1,
        objects: [{ token: "npm_***", key: "k1", readonly: false, cidr_whitelist: [], created: "", updated: "" }],
      },
    });
    const tool = findTool(workflowTools, "npm_check_auth");
    const result = (await tool.handler({})) as {
      data: { recommendation: string; ifPublishFails: { permanentFix: { label: string; instructions: string } } };
    };
    const text = `${result.data.recommendation} ${JSON.stringify(result.data.ifPublishFails.permanentFix)}`;
    assert.match(text, /2FA bypass/);
    assert.match(text, /revoked in December 2025/);
    assert.doesNotMatch(text, /automation token|automation\/granular|Automation token/);
    assert.match(result.data.ifPublishFails.permanentFix.label, /^Set up a Granular Access Token with 2FA bypass/);
  });

  it("npm_check_auth with no token points at a Granular token and warns off npm login", async () => {
    const saved = process.env.NPM_TOKEN;
    delete process.env.NPM_TOKEN;
    try {
      const tool = findTool(workflowTools, "npm_check_auth");
      const result = (await tool.handler({})) as { data: { recommendation: string } };
      assert.match(result.data.recommendation, /Granular Access Token/);
      assert.match(result.data.recommendation, /Do not run `npm login`/);
      assert.doesNotMatch(result.data.recommendation, /Run "npm login"/);
    } finally {
      process.env.NPM_TOKEN = saved;
    }
  });

  it("npm_publish_preflight never offers `npm login` and labels the token fix as a bypass-enabled Granular token", async () => {
    // With no token: the only action is the token, and it warns off npm login.
    const saved = process.env.NPM_TOKEN;
    delete process.env.NPM_TOKEN;
    try {
      const tool = findTool(workflowTools, "npm_publish_preflight");
      const result = (await tool.handler({ name: "@yawlabs/test" })) as {
        data: { humanActions: Array<{ label: string; command?: string; context: string }> };
      };
      assert.equal(result.data.humanActions.length, 1);
      assert.match(result.data.humanActions[0].label, /^Create a Granular Access Token with 2FA bypass/);
      assert.equal(result.data.humanActions[0].command, undefined);
      assert.match(result.data.humanActions[0].context, /scoped to @yawlabs/);
      assert.match(result.data.humanActions[0].context, /Do not run `npm login`/);
    } finally {
      process.env.NPM_TOKEN = saved;
    }
    // With 2FA gating writes: the permanent fix is the bypass token, and the
    // 2FA check names it rather than "automation/granular tokens".
    mockFetchMulti({
      "/-/whoami": { username: "alice" },
      "/-/npm/v1/user": { name: "alice", tfa: { mode: "auth-and-writes", pending: false } },
      "/-/npm/v1/tokens": {
        total: 1,
        objects: [{ token: "npm_***", key: "k1", readonly: false, cidr_whitelist: [], created: "", updated: "" }],
      },
    });
    const tool = findTool(workflowTools, "npm_publish_preflight");
    const result = (await tool.handler({ name: "@yawlabs/test" })) as {
      data: {
        checks: Array<{ check: string; detail: string }>;
        humanActions: Array<{ label: string; context: string }>;
      };
    };
    const all = JSON.stringify(result.data);
    assert.doesNotMatch(all, /automation token|automation\/granular|Automation\/granular|npm login/i);
    assert.match(all, /Granular Access Token with 2FA bypass/);
    const fix = result.data.humanActions.find((a) => /permanent fix/.test(a.label));
    assert.ok(fix, "the permanent-fix action is present when 2FA gates writes");
    assert.match(fix!.context, /January 2027/);
  });

  it("npm_check_auth treats 2FA mode auth-only as non-blocking for headless publish", async () => {
    // "auth-only" challenges LOGIN, not writes. Every existing auth-only fixture
    // in this suite pairs it with pending: true, which routes to the disabled
    // path -- so the mode itself was never exercised.
    mockFetchMulti({
      "/-/whoami": { username: "alice" },
      "/-/npm/v1/user": { name: "alice", tfa: { mode: "auth-only", pending: false } },
      "/-/npm/v1/tokens": {
        total: 1,
        objects: [{ token: "npm_***", key: "k1", readonly: false, cidr_whitelist: [], created: "", updated: "" }],
      },
    });
    const tool = findTool(workflowTools, "npm_check_auth");
    const result = (await tool.handler({})) as {
      data: { twoFactorAuth: string; canPublishHeadless: boolean | null; ifPublishFails?: unknown };
    };
    assert.equal(result.data.twoFactorAuth, "auth-only");
    assert.equal(result.data.canPublishHeadless, true, "auth-only does not gate writes");
    assert.ok(!result.data.ifPublishFails, "no EOTP hand-off for a mode that never challenges a publish");
  });

  it("npm_check_auth still reports auth-and-writes as uncertain for headless publish", async () => {
    // The conservative half of the same branch -- guards against the auth-only
    // carve-out widening to every mode.
    mockFetchMulti({
      "/-/whoami": { username: "alice" },
      "/-/npm/v1/user": { name: "alice", tfa: { mode: "auth-and-writes", pending: false } },
      "/-/npm/v1/tokens": { total: 0, objects: [] },
    });
    const tool = findTool(workflowTools, "npm_check_auth");
    const result = (await tool.handler({})) as { data: { canPublishHeadless: boolean | null } };
    assert.equal(result.data.canPublishHeadless, null);
  });

  it("npm_publish_preflight does not flag auth-only 2FA as an EOTP risk", async () => {
    mockFetchMulti({
      "/-/whoami": { username: "alice" },
      "/-/npm/v1/user": { name: "alice", tfa: { mode: "auth-only", pending: false } },
      "/-/npm/v1/tokens": {
        total: 1,
        objects: [{ token: "npm_***", key: "k1", readonly: false, cidr_whitelist: [], created: "", updated: "" }],
      },
      "/@yawlabs%2Ftest": {
        name: "@yawlabs/test",
        "dist-tags": { latest: "1.0.0" },
        versions: { "1.0.0": { version: "1.0.0" } },
        maintainers: [{ name: "alice" }],
        time: { created: "2024-01-01" },
      },
    });
    const tool = findTool(workflowTools, "npm_publish_preflight");
    const result = (await tool.handler({ name: "@yawlabs/test" })) as {
      data: { summary: string; canPublishHeadless: boolean | null; humanActions?: unknown[] };
    };
    assert.equal(result.data.canPublishHeadless, true);
    assert.ok(
      !result.data.summary.startsWith("UNCERTAIN"),
      `auth-only should not produce an UNCERTAIN verdict, got: ${result.data.summary}`,
    );
    assert.ok(!result.data.humanActions, "no terminal-publish hand-off when 2FA does not gate writes");
  });

  it("npm_publish_preflight never reports 'All checks passed' when the token inventory could not be read", async () => {
    // Regression guard. The auth-only path sets canPublishHeadless = true and
    // emits an `info` (not `warn`) 2FA check, so without an explicit warn on the
    // failed token lookup the summary reached the bare all-clear having never
    // confirmed a publish-capable token exists.
    process.env.NPM_RETRY_BACKOFF_MS = "0";
    try {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const json = (body: unknown) =>
          new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
        if (url.includes("/-/whoami")) return json({ username: "alice" });
        if (url.includes("/-/npm/v1/tokens")) return new Response("unavailable", { status: 503 });
        if (url.includes("/-/npm/v1/user")) return json({ name: "alice", tfa: { mode: "auth-only", pending: false } });
        return json({
          name: "@yawlabs/test",
          "dist-tags": { latest: "1.0.0" },
          versions: { "1.0.0": { version: "1.0.0" } },
          maintainers: [{ name: "alice" }],
          time: { created: "2024-01-01" },
        });
      }) as typeof fetch;

      const tool = findTool(workflowTools, "npm_publish_preflight");
      const result = (await tool.handler({ name: "@yawlabs/test" })) as {
        data: { summary: string; checks: Array<{ check: string; status: string }> };
      };
      const tokenCheck = result.data.checks.find((c) => c.check === "Token capability");
      assert.ok(tokenCheck, "an unread token inventory must still produce a Token capability entry");
      assert.equal(tokenCheck!.status, "warn");
      assert.ok(
        !result.data.summary.includes("All checks passed"),
        `summary must not claim a clean sweep, got: ${result.data.summary}`,
      );
    } finally {
      delete process.env.NPM_RETRY_BACKOFF_MS;
    }
  });

  it("npm_publish_preflight reports maintainer access PASS when the authenticated user is a maintainer", async () => {
    // Most common real-world success case for an existing package.
    mockFetchMulti({
      "/-/whoami": { username: "alice" },
      "/-/npm/v1/user": { name: "alice", tfa: null },
      "/-/npm/v1/tokens": { total: 0, objects: [] },
      "/@yawlabs%2Ftest": {
        name: "@yawlabs/test",
        "dist-tags": { latest: "1.0.0" },
        versions: { "1.0.0": { version: "1.0.0" } },
        maintainers: [{ name: "alice" }, { name: "bob" }],
        time: { created: "2024-01-01" },
      },
    });
    const tool = findTool(workflowTools, "npm_publish_preflight");
    const result = (await tool.handler({ name: "@yawlabs/test" })) as {
      data: { checks: Array<{ check: string; status: string; detail: string }> };
    };
    const maintainerCheck = result.data.checks.find((c) => c.check === "Maintainer access");
    assert.ok(maintainerCheck, "expected a Maintainer access check entry");
    assert.equal(maintainerCheck!.status, "pass");
    assert.match(maintainerCheck!.detail, /alice/);
  });

  it("npm_publish_preflight reports maintainer access FAIL when the authenticated user is not a maintainer", async () => {
    // The other half of the existing-package case — the user has a valid token
    // but isn't on the package. A regression in the maintainers? .map ? . includes
    // chain would silently mark them as a maintainer.
    mockFetchMulti({
      "/-/whoami": { username: "outsider" },
      "/-/npm/v1/user": { name: "outsider", tfa: null },
      "/-/npm/v1/tokens": { total: 0, objects: [] },
      "/@yawlabs%2Ftest": {
        name: "@yawlabs/test",
        "dist-tags": { latest: "1.0.0" },
        versions: { "1.0.0": { version: "1.0.0" } },
        maintainers: [{ name: "alice" }, { name: "bob" }],
        time: { created: "2024-01-01" },
      },
    });
    const tool = findTool(workflowTools, "npm_publish_preflight");
    const result = (await tool.handler({ name: "@yawlabs/test" })) as {
      data: { failCount: number; checks: Array<{ check: string; status: string; detail: string }> };
    };
    const maintainerCheck = result.data.checks.find((c) => c.check === "Maintainer access");
    assert.ok(maintainerCheck);
    assert.equal(maintainerCheck!.status, "fail");
    assert.match(maintainerCheck!.detail, /alice/);
    assert.match(maintainerCheck!.detail, /bob/);
    assert.ok(result.data.failCount >= 1);
  });
});

// ─── Empty-body (2xx with no payload) handling ───

describe("Empty 2xx body degrades to an actionable 502, not a TypeError", () => {
  // api.ts returns `{ ok: true }` with no `data` for a 204, a content-length: 0
  // response, or a 2xx whose body is empty. Handlers that need the payload used
  // to read it through `res.data!`, which surfaced as a bare
  // "Cannot read properties of undefined" at the MCP boundary. Every guarded
  // call site is exercised here so the guard can't silently regress.
  function mockEmptyBody() {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      lastRequest = { url, method: init?.method ?? "GET", headers: {}, body: undefined };
      requests.push(lastRequest);
      return new Response("", { status: 200, headers: { "content-length": "0" } });
    }) as typeof fetch;
  }

  // biome-ignore lint/complexity/noBannedTypes: the same generic tool shape findTool() takes
  const CASES: Array<{ tools: readonly { name: string; handler: Function }[]; name: string; args: unknown }> = [
    { tools: packageTools, name: "npm_package", args: { name: "express" } },
    { tools: packageTools, name: "npm_version", args: { name: "express" } },
    { tools: packageTools, name: "npm_versions", args: { name: "express" } },
    { tools: packageTools, name: "npm_readme", args: { name: "express" } },
    { tools: packageTools, name: "npm_types", args: { name: "express" } },
    { tools: analysisTools, name: "npm_health", args: { name: "express" } },
    { tools: analysisTools, name: "npm_maintainers", args: { name: "express" } },
    { tools: analysisTools, name: "npm_release_frequency", args: { name: "express" } },
    { tools: dependencyTools, name: "npm_dependencies", args: { name: "express" } },
    { tools: dependencyTools, name: "npm_license_check", args: { name: "express" } },
    { tools: authTools, name: "npm_profile", args: {} },
    { tools: authTools, name: "npm_tokens", args: {} },
  ];

  for (const { tools, name, args } of CASES) {
    it(`${name} returns 502 rather than throwing on an empty 2xx body`, async () => {
      mockEmptyBody();
      const tool = findTool(tools, name);
      const result = (await tool.handler(args)) as { ok: boolean; status: number; error: string };
      assert.equal(result.ok, false, `${name} should not report success with no payload`);
      assert.equal(result.status, 502);
      assert.match(result.error, /empty body/);
    });
  }

  it("npm_compare degrades the affected row instead of failing the whole comparison", async () => {
    // The 13th call site is row-scoped: one package returning an empty body must
    // not take down the sibling rows.
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      lastRequest = { url, method: init?.method ?? "GET", headers: {}, body: undefined };
      requests.push(lastRequest);
      if (url.endsWith("/express")) {
        return new Response("", { status: 200, headers: { "content-length": "0" } });
      }
      if (url.includes("/downloads/")) {
        return new Response(JSON.stringify({ downloads: 10 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/-/npm/v1/security/advisories/bulk")) {
        return new Response(JSON.stringify({ koa: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          name: "koa",
          "dist-tags": { latest: "2.0.0" },
          versions: { "2.0.0": { version: "2.0.0", license: "MIT" } },
          time: { created: "2018-01-01", "2.0.0": "2024-01-01" },
          maintainers: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const tool = findTool(analysisTools, "npm_compare");
    const result = (await tool.handler({ packages: ["express", "koa"] })) as {
      ok: boolean;
      data: { comparison: Array<{ name: string; error?: string; latest?: string }> };
    };
    assert.equal(result.ok, true);
    const byName = Object.fromEntries(result.data.comparison.map((r) => [r.name, r]));
    assert.match(byName.express.error ?? "", /empty body/);
    assert.equal(byName.koa.latest, "2.0.0", "the sibling row must still resolve");
  });
});

// ─── Error handling ───

describe("Error handling", () => {
  it("returns error response on 404", async () => {
    mockFetch(404, "Not found");
    const tool = findTool(packageTools, "npm_package");
    const result = (await tool.handler({ name: "nonexistent-pkg-xyz" })) as { ok: boolean; status: number };
    assert.equal(result.ok, false);
    assert.equal(result.status, 404);
  });

  it("returns error response on 500", async () => {
    mockFetch(500, "Internal Server Error");
    const tool = findTool(searchTools, "npm_search");
    const result = (await tool.handler({ query: "test" })) as { ok: boolean; status: number };
    assert.equal(result.ok, false);
    assert.equal(result.status, 500);
  });

  it("handles network errors gracefully", async () => {
    globalThis.fetch = (() => Promise.reject(new Error("ECONNREFUSED"))) as typeof fetch;
    const tool = findTool(packageTools, "npm_package");
    const result = (await tool.handler({ name: "express" })) as { ok: boolean; status: number; error: string };
    assert.equal(result.ok, false);
    assert.equal(result.status, 0);
    assert.ok(result.error.includes("ECONNREFUSED"));
  });
});
