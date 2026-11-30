import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { CALL_HINTS, REGISTRY_CALLS, type RegistryCall } from "../errors.js";
import { hookTools } from "./hooks.js";

interface CapturedRequest {
  url: string;
  method: string;
  body: unknown;
}

let lastRequest: CapturedRequest | undefined;
const originalFetch = globalThis.fetch;

function mockFetch(status = 200, responseData: unknown = {}) {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    let body: unknown;
    if (init?.body) {
      const raw = init.body.toString();
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    }
    lastRequest = { url, method, body };
    return new Response(JSON.stringify(responseData), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}

// biome-ignore lint/complexity/noBannedTypes: test helper
function findTool(name: string): { handler: Function } {
  const tool = hookTools.find((t) => t.name === name);
  if (!tool) throw new Error(`Tool ${name} not found`);
  return tool;
}

before(() => {
  process.env.NPM_TOKEN = "test-token-hooks";
});

after(() => {
  globalThis.fetch = originalFetch;
  delete process.env.NPM_TOKEN;
});

beforeEach(() => {
  lastRequest = undefined;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("hook tool descriptions", () => {
  it("every hook tool says registry.npmjs.org answers 410 Gone", () => {
    // registry.npmjs.org sunset /-/npm/v1/hooks on 2024-07-16; re-checked
    // 2026-11-29, it answers 410 "Registry webhooks are no longer supported".
    assert.equal(hookTools.length, 5);
    for (const tool of hookTools) {
      assert.match(
        tool.description,
        /registry\.npmjs\.org retired the hooks API in July 2024 and answers 410 Gone/,
        tool.name,
      );
      assert.match(tool.description, /NPM_REGISTRY that still implements \/-\/npm\/v1\/hooks/, tool.name);
    }
  });
});

describe("hook endpoint schema", () => {
  it("npm_hook_add rejects http:// endpoints at the schema layer", () => {
    const tool = hookTools.find((t) => t.name === "npm_hook_add");
    if (!tool) throw new Error("npm_hook_add not found");
    const result = tool.inputSchema.safeParse({
      target: "@yawlabs/pkg",
      endpoint: "http://example.com/h",
      secret: "s",
    });
    assert.equal(result.success, false);
  });

  it("npm_hook_add accepts https:// endpoints", () => {
    const tool = hookTools.find((t) => t.name === "npm_hook_add");
    if (!tool) throw new Error("npm_hook_add not found");
    const result = tool.inputSchema.safeParse({
      target: "@yawlabs/pkg",
      endpoint: "https://example.com/h",
      secret: "s",
    });
    assert.equal(result.success, true);
  });

  it("npm_hook_update rejects http:// endpoints", () => {
    const tool = hookTools.find((t) => t.name === "npm_hook_update");
    if (!tool) throw new Error("npm_hook_update not found");
    const result = tool.inputSchema.safeParse({
      id: "h1",
      endpoint: "http://example.com/h",
      secret: "s",
    });
    assert.equal(result.success, false);
  });
});

describe("npm_hook_add", () => {
  it("classifies @scope/pkg as package type", async () => {
    mockFetch(200, { id: "h1" });
    const tool = findTool("npm_hook_add");
    await tool.handler({
      target: "@yawlabs/pkg",
      endpoint: "https://example.com/h",
      secret: "s",
    });
    assert.equal(lastRequest!.method, "POST");
    assert.match(lastRequest!.url, /\/-\/npm\/v1\/hooks\/hook$/);
    assert.deepEqual(lastRequest!.body, {
      type: "package",
      name: "@yawlabs/pkg",
      endpoint: "https://example.com/h",
      secret: "s",
    });
  });

  it("classifies an unscoped bare name as package type", async () => {
    // The default branch — covers the most common real-world hook target.
    mockFetch(200, { id: "h-bare" });
    const tool = findTool("npm_hook_add");
    await tool.handler({ target: "express", endpoint: "https://example.com/h", secret: "s" });
    const body = lastRequest!.body as { type: string; name: string };
    assert.equal(body.type, "package");
    assert.equal(body.name, "express");
  });

  it("classifies @scope (no slash) as scope type", async () => {
    mockFetch(200, { id: "h2" });
    const tool = findTool("npm_hook_add");
    await tool.handler({ target: "@yawlabs", endpoint: "https://example.com/h", secret: "s" });
    const body = lastRequest!.body as { type: string; name: string };
    assert.equal(body.type, "scope");
    assert.equal(body.name, "@yawlabs");
  });

  it("classifies ~user as owner type and strips tilde", async () => {
    mockFetch(200, { id: "h3" });
    const tool = findTool("npm_hook_add");
    await tool.handler({ target: "~jeff", endpoint: "https://example.com/h", secret: "s" });
    const body = lastRequest!.body as { type: string; name: string };
    assert.equal(body.type, "owner");
    assert.equal(body.name, "jeff");
  });

  it("rejects ~<scoped> targets — '@scope/pkg' is not a valid username", async () => {
    // Without target validation `~@scope/pkg` would classify as owner with
    // name '@scope/pkg' and silently POST a payload the registry rejects with
    // an opaque error. Reject upfront with an actionable message.
    const tool = findTool("npm_hook_add");
    const result = (await tool.handler({
      target: "~@scope/pkg",
      endpoint: "https://example.com/h",
      secret: "s",
    })) as { ok: boolean; status: number; error: string };
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.match(result.error, /Invalid hook target/);
    // Must not have hit the network
    assert.equal(lastRequest, undefined);
  });

  it("names the missing username for a bare '~' target", async () => {
    // This branch exists only to beat the composite message the
    // post-classification validator would emit ("Invalid hook target '~':
    // Username is empty"). Untested, the better error can regress for free.
    const tool = findTool("npm_hook_add");
    const result = (await tool.handler({
      target: "~",
      endpoint: "https://example.com/h",
      secret: "s",
    })) as { ok: boolean; status: number; error: string };
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.match(result.error, /missing the username/);
    assert.match(result.error, /~your-username/);
    assert.equal(lastRequest, undefined);
  });

  it("names the missing scope for a bare '@' target", async () => {
    const tool = findTool("npm_hook_add");
    const result = (await tool.handler({
      target: "@",
      endpoint: "https://example.com/h",
      secret: "s",
    })) as { ok: boolean; status: number; error: string };
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.match(result.error, /missing the scope/);
    assert.equal(lastRequest, undefined);
  });

  it("rejects malformed scope targets (e.g. '@.bad')", async () => {
    const tool = findTool("npm_hook_add");
    const result = (await tool.handler({
      target: "@.bad",
      endpoint: "https://example.com/h",
      secret: "s",
    })) as { ok: boolean; status: number };
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.equal(lastRequest, undefined);
  });

  it("rejects malformed package targets (CRLF in the name)", async () => {
    const tool = findTool("npm_hook_add");
    const result = (await tool.handler({
      target: "bad\nname",
      endpoint: "https://example.com/h",
      secret: "s",
    })) as { ok: boolean; status: number };
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.equal(lastRequest, undefined);
  });
});

describe("npm_hook_list", () => {
  it("GETs /-/npm/v1/hooks with optional package filter", async () => {
    mockFetch(200, { objects: [] });
    const tool = findTool("npm_hook_list");
    await tool.handler({ package: "@yawlabs/pkg", limit: 10 });
    assert.equal(lastRequest!.method, "GET");
    assert.match(lastRequest!.url, /\/-\/npm\/v1\/hooks\?package=/);
    assert.match(lastRequest!.url, /limit=10/);
  });

  it("omits query string when no filters passed", async () => {
    mockFetch(200, { objects: [] });
    const tool = findTool("npm_hook_list");
    await tool.handler({});
    assert.ok(!lastRequest!.url.includes("?"));
  });
});

describe("npm_hook_get / update / remove", () => {
  it("get: GETs /-/npm/v1/hooks/hook/<id>", async () => {
    mockFetch(200, { id: "h1" });
    const tool = findTool("npm_hook_get");
    await tool.handler({ id: "h1" });
    assert.equal(lastRequest!.method, "GET");
    assert.match(lastRequest!.url, /\/hooks\/hook\/h1$/);
  });

  it("update: PUTs /-/npm/v1/hooks/hook/<id> with endpoint+secret", async () => {
    mockFetch(200, { id: "h1" });
    const tool = findTool("npm_hook_update");
    await tool.handler({ id: "h1", endpoint: "https://new.example.com/h", secret: "new-s" });
    assert.equal(lastRequest!.method, "PUT");
    assert.deepEqual(lastRequest!.body, { endpoint: "https://new.example.com/h", secret: "new-s" });
  });

  it("remove: DELETEs /-/npm/v1/hooks/hook/<id>", async () => {
    mockFetch(200, {});
    const tool = findTool("npm_hook_remove");
    await tool.handler({ id: "h1" });
    assert.equal(lastRequest!.method, "DELETE");
    assert.match(lastRequest!.url, /\/hooks\/hook\/h1$/);
  });
});

// One row per hook write: the 422 must carry that call's own CALL_HINTS row,
// so a call site omitting or swapping `call` fails here. `npm hook` was removed
// in npm 11, so no hook row names a CLI command.
describe("per-call wording, hook writes", () => {
  const rows: Array<{ tool: string; call: RegistryCall; input: Record<string, unknown> }> = [
    {
      tool: "npm_hook_add",
      call: "hook-post",
      input: { target: "@yawlabs/pkg", endpoint: "https://example.com/h", secret: "s" },
    },
    { tool: "npm_hook_update", call: "hook-put", input: { id: "h1", endpoint: "https://example.com/h", secret: "s" } },
    { tool: "npm_hook_remove", call: "hook-delete", input: { id: "h1" } },
  ];
  for (const row of rows) {
    it(`${row.tool} carries the ${row.call} row on 422`, async () => {
      mockFetch(422, { error: "Unprocessable" });
      const tool = findTool(row.tool);
      const result = (await tool.handler(row.input)) as { ok: boolean; status: number; error: string };
      assert.equal(result.ok, false);
      assert.equal(result.status, 422);
      assert.ok(
        result.error.includes(CALL_HINTS[row.call].check),
        `${row.tool}: not its own row:
${result.error}`,
      );
      assert.doesNotMatch(result.error, /CLI equivalent|npm hook /, row.tool);
    });
  }

  it("every hook write tool has a row, and every hook RegistryCall is exercised", () => {
    const writeHooks = hookTools
      .filter((t) => !(t as unknown as { annotations: { readOnlyHint: boolean } }).annotations.readOnlyHint)
      .map((t) => t.name)
      .sort();
    assert.deepEqual(rows.map((r) => r.tool).sort(), writeHooks);
    const hookCalls = REGISTRY_CALLS.filter((c) => c.startsWith("hook-")).sort();
    assert.deepEqual(rows.map((r) => r.call).sort(), hookCalls);
  });
});

describe("hook response sanitization", () => {
  it("strips `secret` from hook_add response data (scalar)", async () => {
    mockFetch(200, { id: "h1", secret: "sup3r-s3cr3t", endpoint: "https://example.com/h" });
    const tool = findTool("npm_hook_add");
    const result = (await tool.handler({
      target: "@yawlabs/pkg",
      endpoint: "https://example.com/h",
      secret: "sup3r-s3cr3t",
    })) as { ok: boolean; data: Record<string, unknown> };
    assert.equal(result.ok, true);
    assert.ok(!("secret" in result.data));
    assert.equal(result.data.id, "h1");
    assert.equal(result.data.endpoint, "https://example.com/h");
  });

  it("strips `secret` from nested objects and arrays in hook_list", async () => {
    mockFetch(200, {
      objects: [
        { id: "h1", secret: "aaa", endpoint: "https://a" },
        { id: "h2", secret: "bbb", endpoint: "https://b", nested: { secret: "ccc", keep: "this" } },
      ],
      total: 2,
    });
    const tool = findTool("npm_hook_list");
    const result = (await tool.handler({})) as {
      ok: boolean;
      data: { objects: Array<Record<string, unknown>>; total: number };
    };
    assert.equal(result.ok, true);
    assert.equal(result.data.total, 2);
    for (const obj of result.data.objects) {
      assert.ok(!("secret" in obj), `secret should be stripped from ${JSON.stringify(obj)}`);
    }
    const nested = result.data.objects[1].nested as Record<string, unknown>;
    assert.ok(!("secret" in nested));
    assert.equal(nested.keep, "this");
  });
});
