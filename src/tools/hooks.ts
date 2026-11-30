/**
 * Registry webhook tools — add/list/get/update/delete hooks via /-/npm/v1/hooks.
 *
 * Hook targets are detected by name shape:
 *   - "@scope/pkg" or "pkg"  → type: package
 *   - "@scope"               → type: scope
 *   - "~user"                → type: owner (name stripped of leading ~)
 *
 * Response data is sanitized to strip any `secret` fields the registry might echo back,
 * so the HMAC secret never flows into tool output (and from there into agent transcripts).
 */

import { z } from "zod";
import {
  registryDeleteAuth,
  registryGetAuth,
  registryPostAuth,
  registryPutAuth,
  requireAuth,
  validatePackageName,
  validateScope,
  validateUsername,
} from "../api.js";
import { translateError } from "../errors.js";

function classifyHookTarget(target: string): { type: "package" | "scope" | "owner"; name: string } {
  if (target.startsWith("~")) return { type: "owner", name: target.slice(1) };
  if (/^@[^/]+$/.test(target)) return { type: "scope", name: target };
  return { type: "package", name: target };
}

/**
 * Validate a hook target after classification. Returns an error message if the
 * underlying identifier is malformed (e.g. `~@scope/pkg` parses as an owner
 * target with name `@scope/pkg`, which is not a valid npm username), null if safe.
 * Catches the bug class where classification succeeds but the payload would be
 * silently rejected by the registry with an opaque error.
 *
 * Bare sigils ('~', '@') are intercepted up front -- the post-classification
 * validators produce technically-correct but awkward composite messages
 * (`Invalid hook target '~': Username is empty`) for these; the explicit
 * branches name what is actually missing.
 */
function validateHookTarget(target: string): string | null {
  if (typeof target !== "string" || target.length === 0) {
    return "Hook target is empty.";
  }
  if (target === "~") {
    return "Hook target '~' is missing the username (use '~your-username').";
  }
  if (target === "@") {
    return "Hook target '@' is missing the scope (use '@scope' or '@scope/pkg').";
  }
  const { type, name } = classifyHookTarget(target);
  if (type === "owner") return validateUsername(name);
  if (type === "scope") return validateScope(name);
  return validatePackageName(name);
}

// HMAC signatures protect payload integrity, not confidentiality. An http:// endpoint
// would still leak package event metadata (publish times, version numbers, maintainer
// names) over the wire, so reject non-HTTPS endpoints up front.
const httpsEndpoint = z
  .string()
  .url()
  .refine((u) => u.startsWith("https://"), { message: "Endpoint must use https://" });

/** Recursively remove any `secret` fields so HMAC secrets never appear in tool output. */
function stripSecrets<T>(data: T): T {
  if (Array.isArray(data)) {
    return data.map((item) => stripSecrets(item)) as unknown as T;
  }
  if (data !== null && typeof data === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data)) {
      if (k === "secret") continue;
      out[k] = stripSecrets(v);
    }
    return out as T;
  }
  return data;
}

/**
 * registry.npmjs.org sunset the hooks API on 2024-07-16 and answers every
 * /-/npm/v1/hooks call with 410 Gone ("Registry webhooks are no longer
 * supported", re-checked 2026-11-29). The tools stay for an NPM_REGISTRY that
 * still implements it; each description says so, so an agent does not reach
 * for them against the public registry.
 */
const HOOKS_SUNSET_NOTE =
  " Note: registry.npmjs.org retired the hooks API in July 2024 and answers 410 Gone; this works only against an NPM_REGISTRY that still implements /-/npm/v1/hooks.";

export const hookTools = [
  {
    name: "npm_hook_add",
    description:
      "Create a registry webhook. Target is 'pkg' or '@scope/pkg' for a package, '@scope' for a scope, " +
      "or '~user' for a user's packages. Endpoint is the HTTPS URL to POST events to; " +
      "secret is used to HMAC-sign payloads. The secret is never echoed back in tool responses." +
      HOOKS_SUNSET_NOTE,
    annotations: {
      // Additive: registers a new hook, modifies no existing one.
      title: "Add webhook",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: z.object({
      target: z.string().describe("Hook target: 'pkg', '@scope/pkg', '@scope', or '~user'"),
      endpoint: httpsEndpoint.describe("HTTPS URL that will receive POST events"),
      secret: z.string().describe("Secret used to HMAC-sign webhook payloads"),
    }),
    handler: async (input: { target: string; endpoint: string; secret: string }) => {
      const authErr = requireAuth();
      if (authErr) return authErr;

      const targetErr = validateHookTarget(input.target);
      if (targetErr) {
        return {
          ok: false,
          status: 400,
          error: `Invalid hook target '${input.target}': ${targetErr}`,
        };
      }

      const { type, name } = classifyHookTarget(input.target);
      const res = await registryPostAuth("/-/npm/v1/hooks/hook", {
        type,
        name,
        endpoint: input.endpoint,
        secret: input.secret,
      });
      if (!res.ok) return translateError(res, { op: `hook_add ${input.target}`, call: "hook-post" });

      return { ok: true, status: 200, data: stripSecrets(res.data) };
    },
  },

  {
    name: "npm_hook_list",
    description: `List webhooks. Optionally filter by package name. Secrets are redacted from responses.${HOOKS_SUNSET_NOTE}`,
    annotations: {
      title: "List webhooks",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      package: z.string().optional().describe("Filter by package name"),
      limit: z.number().int().optional().describe("Max results"),
      offset: z.number().int().optional().describe("Pagination offset"),
    }),
    handler: async (input: { package?: string; limit?: number; offset?: number }) => {
      const authErr = requireAuth();
      if (authErr) return authErr;

      const qs = new URLSearchParams();
      if (input.package) {
        const pkgErr = validatePackageName(input.package);
        if (pkgErr) {
          return {
            ok: false,
            status: 400,
            error: `Invalid package filter '${input.package}': ${pkgErr}`,
          };
        }
        qs.set("package", input.package);
      }
      if (input.limit !== undefined) qs.set("limit", String(input.limit));
      if (input.offset !== undefined) qs.set("offset", String(input.offset));
      const q = qs.toString();

      const res = await registryGetAuth(`/-/npm/v1/hooks${q ? `?${q}` : ""}`);
      if (!res.ok) return translateError(res, { op: "hook_list" });

      return { ok: true, status: 200, data: stripSecrets(res.data) };
    },
  },

  {
    name: "npm_hook_get",
    description: `Get a single webhook by its ID. The stored secret is redacted from the response.${HOOKS_SUNSET_NOTE}`,
    annotations: {
      title: "Get webhook",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      id: z.string().describe("Hook ID (UUID from npm_hook_list)"),
    }),
    handler: async (input: { id: string }) => {
      const authErr = requireAuth();
      if (authErr) return authErr;

      const res = await registryGetAuth(`/-/npm/v1/hooks/hook/${encodeURIComponent(input.id)}`);
      if (!res.ok) return translateError(res, { op: `hook_get ${input.id}` });

      return { ok: true, status: 200, data: stripSecrets(res.data) };
    },
  },

  {
    name: "npm_hook_update",
    description:
      "Replace a webhook's endpoint AND signing secret. Both are required: the registry PUT overwrites the " +
      "hook config, so this call always rotates the secret to whatever you pass — supply the current secret " +
      "if you only mean to change the endpoint. The returned hook object has the secret redacted." +
      HOOKS_SUNSET_NOTE,
    annotations: {
      title: "Update webhook",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      id: z.string().describe("Hook ID"),
      endpoint: httpsEndpoint.describe("HTTPS URL for the hook (required — the PUT replaces the whole config)"),
      secret: z
        .string()
        .describe(
          "Signing secret to store. Always written; pass the existing secret to leave it effectively unchanged.",
        ),
    }),
    handler: async (input: { id: string; endpoint: string; secret: string }) => {
      const authErr = requireAuth();
      if (authErr) return authErr;

      const res = await registryPutAuth(`/-/npm/v1/hooks/hook/${encodeURIComponent(input.id)}`, {
        endpoint: input.endpoint,
        secret: input.secret,
      });
      if (!res.ok) return translateError(res, { op: `hook_update ${input.id}`, call: "hook-put" });

      return { ok: true, status: 200, data: stripSecrets(res.data) };
    },
  },

  {
    name: "npm_hook_remove",
    description: `Delete a webhook by ID.${HOOKS_SUNSET_NOTE}`,
    annotations: {
      title: "Remove webhook",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      id: z.string().describe("Hook ID"),
    }),
    handler: async (input: { id: string }) => {
      const authErr = requireAuth();
      if (authErr) return authErr;

      const res = await registryDeleteAuth(`/-/npm/v1/hooks/hook/${encodeURIComponent(input.id)}`);
      if (!res.ok) return translateError(res, { op: `hook_remove ${input.id}`, call: "hook-delete" });

      return { ok: true, status: 200, data: { id: input.id, removed: true } };
    },
  },
] as const;
