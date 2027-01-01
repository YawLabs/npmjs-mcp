import { z } from "zod";
import { createLimiter, downloadsGet, encPkg, validatePackageName, validatePeriod } from "../api.js";
import { emptyBodyError, translateError } from "../errors.js";

/** Wall-clock ceiling for the scoped-package fallback fan-out (see npm_downloads_bulk). */
const FANOUT_BUDGET_MS = 60_000;

interface DownloadPoint {
  downloads: number;
  start: string;
  end: string;
  package: string;
}

export const downloadTools = [
  {
    name: "npm_downloads",
    description:
      "Get total download count for a package over a period (last-day, last-week, last-month, last-year, or a custom date range like 2025-01-01:2025-12-31).",
    annotations: {
      title: "Get download count",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      name: z.string().describe("Package name"),
      period: z
        .string()
        .optional()
        .describe(
          "Period: 'last-day', 'last-week', 'last-month', 'last-year', or 'YYYY-MM-DD:YYYY-MM-DD' (default: 'last-week')",
        ),
    }),
    handler: async (input: { name: string; period?: string }) => {
      const period = input.period ?? "last-week";
      // The period is interpolated into the request PATH, so validate it here --
      // an unchecked value can re-point the call at an unrelated endpoint.
      const periodErr = validatePeriod(period);
      if (periodErr) return { ok: false, status: 400, error: periodErr };

      const res = await downloadsGet(`/downloads/point/${period}/${encPkg(input.name)}`);
      return res.ok ? res : translateError(res, { pkg: input.name, op: `downloads ${period}` });
    },
  },
  {
    name: "npm_downloads_range",
    description: "Get daily download counts for a package over a period. Returns per-day breakdown.",
    annotations: {
      title: "Get daily downloads",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      name: z.string().describe("Package name"),
      period: z
        .string()
        .optional()
        .describe("Period: 'last-week', 'last-month', 'last-year', or 'YYYY-MM-DD:YYYY-MM-DD' (default: 'last-month')"),
    }),
    handler: async (input: { name: string; period?: string }) => {
      const period = input.period ?? "last-month";
      const periodErr = validatePeriod(period);
      if (periodErr) return { ok: false, status: 400, error: periodErr };

      const res = await downloadsGet(`/downloads/range/${period}/${encPkg(input.name)}`);
      return res.ok ? res : translateError(res, { pkg: input.name, op: `downloads_range ${period}` });
    },
  },
  {
    name: "npm_downloads_bulk",
    description:
      "Compare download counts for multiple packages over a period. Up to 128 packages. " +
      "Unscoped names go through the downloads bulk endpoint. Scoped packages (@scope/name) are not accepted by that endpoint, so each one is fetched individually (10 in flight, 60s budget). " +
      "Returns an object keyed by package name in input order: a download point, null for a package that does not exist, or { error } for a scoped package that could not be fetched or was skipped after the 60s budget ran out. " +
      "A failed unscoped bulk request fails the whole call (except a single name's 404, which maps to null).",
    annotations: {
      title: "Bulk download comparison",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      packages: z.array(z.string()).min(1).max(128).describe("Array of package names to compare (unscoped or scoped)"),
      period: z.string().optional().describe("Period (default: 'last-week')"),
    }),
    handler: async (input: { packages: string[]; period?: string }) => {
      const period = input.period ?? "last-week";
      const periodErr = validatePeriod(period);
      if (periodErr) return { ok: false, status: 400, error: periodErr };

      // Validate all names before any network call so a malformed name returns
      // a clean 400 rather than an uncaught throw from encPkg.
      for (const pkg of input.packages) {
        const nameErr = validatePackageName(pkg);
        if (nameErr) return { ok: false, status: 400, error: nameErr };
      }

      const unscoped = input.packages.filter((p) => !p.startsWith("@"));
      const scoped = input.packages.filter((p) => p.startsWith("@"));

      // Unscoped names: one request, as before. Measured response shapes:
      // 2+ names -> a name-keyed map with null for each missing name;
      // exactly one name -> a bare DownloadPoint object named by its `package`
      // field; one missing name -> HTTP 404. Normalize to a name-keyed map so
      // the merge below works for any count, and map that 404 to null for the
      // single name. If a 404 ever arrives for 2+ names, fail the call rather
      // than nulling every name — the endpoint's 404 names no package, so
      // there is no safe per-name answer.
      const bulkData = new Map<string, unknown>();
      if (unscoped.length > 0) {
        const names = unscoped.map((p) => encPkg(p)).join(",");
        const res = await downloadsGet<unknown>(`/downloads/point/${period}/${names}`);
        if (!res.ok) {
          if (res.status === 404 && unscoped.length === 1) {
            bulkData.set(unscoped[0], null);
          } else {
            return translateError(res, { op: `downloads_bulk ${period}` });
          }
        } else if (!res.data || typeof res.data !== "object" || Array.isArray(res.data)) {
          // No body, or a JSON body that is not a point object / name-keyed
          // map (a string, a number, an array). Treating it as an empty map
          // would report every name as "does not exist" with ok: true.
          return emptyBodyError({ op: `downloads_bulk ${period}` });
        } else {
          const data = res.data as Record<string, unknown>;
          if (typeof data.package === "string" && typeof data.downloads === "number") {
            bulkData.set(data.package, data);
          } else {
            for (const name of unscoped) bulkData.set(name, data[name] ?? null);
          }
        }
      }

      // Scoped names: the bulk endpoint refuses them ("scoped packages are not
      // currently supported in bulk lookups", HTTP 400 measured), while the
      // single-package endpoint answers them. Fetch each one, bounded.
      const runLimited = createLimiter(10);
      const deadline = Date.now() + FANOUT_BUDGET_MS;
      const scopedData = new Map<string, unknown>();
      await Promise.all(
        scoped.map(async (name) => {
          // Deadline checked inside the limiter slot, so it reflects when this
          // task actually starts rather than when it was queued.
          await runLimited(() => {
            if (Date.now() > deadline) {
              scopedData.set(name, { error: `not checked: ${FANOUT_BUDGET_MS / 1000}s budget expired` });
              return Promise.resolve();
            }
            return downloadsGet<DownloadPoint>(`/downloads/point/${period}/${encPkg(name)}`).then((res) => {
              if (res.ok) {
                // A point object carries numeric `downloads`; anything else
                // (absent body or a non-object 2xx) is an unusable payload,
                // not a value to hand back verbatim.
                const point = res.data as Partial<DownloadPoint> | undefined;
                scopedData.set(
                  name,
                  point && typeof point === "object" && typeof point.downloads === "number"
                    ? point
                    : { error: emptyBodyError({ pkg: name, op: `downloads ${period}` }).error },
                );
                return;
              }
              // 404 means the package has no downloads record — the same null
              // the bulk endpoint gives a missing unscoped name. Any other
              // status is a failure we could not resolve, surfaced as
              // { error }, not null.
              if (res.status === 404) {
                scopedData.set(name, null);
                return;
              }
              scopedData.set(name, { error: translateError(res, { pkg: name, op: `downloads ${period}` }).error });
            });
          });
        }),
      );

      // Keep the caller's order for the merged result.
      const merged: Record<string, unknown> = {};
      for (const name of input.packages) {
        merged[name] = name.startsWith("@") ? scopedData.get(name) : (bulkData.get(name) ?? null);
      }
      return { ok: true, status: 200, data: merged };
    },
  },
  {
    name: "npm_version_downloads",
    description: "Get download counts broken down by version for the last week. Shows version adoption.",
    annotations: {
      title: "Per-version downloads",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      name: z.string().describe("Package name"),
      period: z.string().optional().describe("Period: 'last-day', 'last-week', 'last-month' (default: 'last-week')"),
    }),
    handler: async (input: { name: string; period?: string }) => {
      const period = input.period ?? "last-week";
      const periodErr = validatePeriod(period);
      if (periodErr) return { ok: false, status: 400, error: periodErr };

      const res = await downloadsGet(`/versions/${encPkg(input.name)}/${period}`);
      return res.ok ? res : translateError(res, { pkg: input.name, op: `version_downloads ${period}` });
    },
  },
] as const;
