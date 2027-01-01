import { z } from "zod";
import {
  type ApiResponse,
  createLimiter,
  downloadsGet,
  encPkg,
  maxSatisfying,
  registryGet,
  registryGetAbbreviated,
  registryPost,
  validatePackageName,
  versionLag,
} from "../api.js";
import { emptyBodyError, translateError } from "../errors.js";
import type { AbbreviatedPackument, Packument } from "../types.js";

interface DownloadPoint {
  downloads: number;
  start: string;
  end: string;
  package: string;
}

/**
 * Wall-clock ceiling for npm_outdated's per-package fan-out. Same rationale as
 * dependencies.ts: a wide set on a slow registry returns what it found, flagged
 * `truncated`, instead of a call that never answers.
 */
const FANOUT_BUDGET_MS = 60_000;

export const analysisTools = [
  {
    name: "npm_compare",
    description:
      "Compare 2-5 packages side-by-side — downloads, version, license, maintainers, size, last publish, and security status. Great for 'should I use X or Y?' decisions.",
    annotations: {
      title: "Compare packages",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      packages: z.array(z.string()).min(2).max(5).describe("Package names to compare"),
    }),
    handler: async (input: { packages: string[] }) => {
      // Validate all names before the fan-out so a malformed name returns a
      // clean 400 rather than an uncaught throw from encPkg inside Promise.all.
      for (const pkg of input.packages) {
        const nameErr = validatePackageName(pkg);
        if (nameErr) return { ok: false, status: 400, error: nameErr };
      }

      // Step 1: fetch packument + downloads per package in parallel.
      const partials = await Promise.all(
        input.packages.map(async (name) => {
          const [pkgRes, dlRes] = await Promise.all([
            registryGet<Packument>(`/${encPkg(name)}`),
            downloadsGet<DownloadPoint>(`/downloads/point/last-week/${encPkg(name)}`),
          ]);
          return { name, pkgRes, dlRes };
        }),
      );

      // Step 2: one batched audit POST for every resolvable package — replaces
      // N per-package POSTs to the same endpoint. The advisory map is keyed by
      // name, so the registry returns per-package advisory lists in one round-trip.
      // `auditSucceeded` distinguishes "bulk POST returned data" from "POST failed",
      // so per-package rows can report auditReliable accurately rather than silently
      // reporting zero vulnerabilities on a 5xx.
      const auditMap: Record<string, string[]> = {};
      for (const { name, pkgRes } of partials) {
        if (!pkgRes.ok || !pkgRes.data) continue;
        const latest = pkgRes.data["dist-tags"]?.latest;
        if (latest) auditMap[name] = [latest];
      }
      let auditData: Record<string, unknown[]> = {};
      let auditSucceeded = false;
      if (Object.keys(auditMap).length > 0) {
        const auditRes = await registryPost<Record<string, unknown[]>>("/-/npm/v1/security/advisories/bulk", auditMap);
        if (auditRes.ok && auditRes.data) {
          auditData = auditRes.data;
          auditSucceeded = true;
        }
      }

      // Step 3: assemble per-package rows. Per-package failures route through
      // translateError so the error shape matches the rest of the codebase
      // (raw passthrough used to diverge from npm_health).
      //
      // `auditReliable` is load-bearing below: when false, `vulnerabilities`
      // is `null`, not `0` -- a transient 5xx on the bulk audit endpoint
      // must not silently report "clean" for every row. Consumers that only
      // check `vulnerabilities > 0` get the right answer; the `auditReliable`
      // field is the escape hatch for callers that need to distinguish
      // "clean" from "not audited". Pinned by handlers.test.ts case
      // "npm_compare reports auditReliable=false and vulnerabilities=null on
      // every row when the bulk audit 5xx's".
      const results = partials.map(({ name, pkgRes, dlRes }) => {
        if (!pkgRes.ok) {
          const translated = translateError(pkgRes, { pkg: name, op: "compare" });
          return { name, error: translated.error };
        }
        // A 2xx with no body would otherwise throw here and take down the whole
        // comparison; degrade this row to an error entry like a failed fetch.
        if (!pkgRes.data) {
          return { name, error: emptyBodyError({ pkg: name, op: "compare" }).error };
        }

        const pkg = pkgRes.data;
        const latest = pkg["dist-tags"]?.latest;
        const latestVersion = latest ? pkg.versions?.[latest] : undefined;
        const versionKeys = Object.keys(pkg.versions ?? {});
        const time = pkg.time ?? {};
        // `auditReliable` is true iff the bulk POST returned for this package's
        // latest version. When false, `vulnerabilities` is null rather than 0 —
        // a 5xx on the bulk endpoint must not silently report "clean" for every
        // row. Packages without a `latest` (so they were never in auditMap) also
        // get auditReliable=false; nothing to audit.
        const wasAudited = auditSucceeded && name in auditMap;
        const advisories = auditData[name];
        const vulnerabilities = wasAudited ? (Array.isArray(advisories) ? advisories.length : 0) : null;

        return {
          name,
          description: pkg.description,
          latest,
          license: pkg.license ?? latestVersion?.license,
          maintainers: pkg.maintainers?.map((m) => m.name),
          // Guard on data presence, not just .ok: a 2xx with an empty body yields
          // ok:true with no data (api.ts), and dlRes.data!.downloads would throw
          // and crash the whole compare. Degrade to null instead.
          weeklyDownloads: dlRes.ok && dlRes.data ? dlRes.data.downloads : null,
          // versionCount includes ALL published versions (stable + pre-releases).
          versionCount: versionKeys.length,
          created: time.created,
          lastPublish: latest ? time[latest] : undefined,
          // `deprecated` is false when not deprecated, or the message string when deprecated.
          deprecated: latestVersion?.deprecated ?? false,
          hasReadme: !!(pkg.readme && pkg.readme.length > 0),
          repository: pkg.repository,
          homepage: pkg.homepage,
          vulnerabilities,
          auditReliable: wasAudited,
        };
      });

      return { ok: true, status: 200, data: { comparison: results } } as ApiResponse;
    },
  },
  {
    name: "npm_health",
    description:
      "Assess the health of a package — maintenance activity, download trend, security status, deprecation, and documentation quality.",
    annotations: {
      title: "Package health check",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      name: z.string().describe("Package name"),
    }),
    handler: async (input: { name: string }) => {
      const [pkgRes, dlWeekRes, dlMonthRes] = await Promise.all([
        registryGet<Packument>(`/${encPkg(input.name)}`),
        downloadsGet<DownloadPoint>(`/downloads/point/last-week/${encPkg(input.name)}`),
        downloadsGet<DownloadPoint>(`/downloads/point/last-month/${encPkg(input.name)}`),
      ]);

      if (!pkgRes.ok) return translateError(pkgRes, { pkg: input.name, op: "health" });
      if (!pkgRes.data) return emptyBodyError({ pkg: input.name, op: "health" });

      const pkg = pkgRes.data;
      const latest = pkg["dist-tags"]?.latest;
      // `latestVersion` may be undefined when `latest` exists in dist-tags but
      // the corresponding entry is absent from `versions` (partially-written
      // packument). All downstream reads use optional chaining, so this is
      // safe: daysSinceLastPublish derives from versionKeys (not from latest
      // directly), and isDeprecated/license use `latestVersion?.field`.
      const latestVersion = latest ? pkg.versions?.[latest] : undefined;
      const versionKeys = Object.keys(pkg.versions ?? {});

      // Security check — audit the latest version. `auditReliable` distinguishes
      // "audit returned zero advisories" from "audit failed to return". Without
      // it, a transient 5xx silently downgrades the assessment from VULNERABLE
      // to ACTIVE/MAINTENANCE — callers couldn't tell a clean run from a missing run.
      let vulnerabilityCount: number | null = null;
      let auditReliable = true;
      if (latest) {
        const auditRes = await registryPost<Record<string, unknown[]>>("/-/npm/v1/security/advisories/bulk", {
          [input.name]: [latest],
        });
        if (auditRes.ok) {
          const advisories = auditRes.data?.[input.name];
          vulnerabilityCount = Array.isArray(advisories) ? advisories.length : 0;
        } else {
          auditReliable = false;
        }
      } else {
        // No `latest` to audit. Not an audit failure per se — just nothing to check.
        auditReliable = false;
      }

      // Calculate release cadence from the time object
      const publishDates = versionKeys
        .map((v) => pkg.time?.[v])
        .filter(Boolean)
        .map((d) => new Date(d).getTime())
        .sort((a, b) => b - a);

      const now = Date.now();
      const daysSinceLastPublish = publishDates.length > 0 ? Math.floor((now - publishDates[0]) / 86_400_000) : null;

      // Avg days between releases (last 10)
      const recentPublishes = publishDates.slice(0, 10);
      let avgDaysBetweenReleases: number | null = null;
      if (recentPublishes.length >= 2) {
        const gaps = [];
        for (let i = 0; i < recentPublishes.length - 1; i++) {
          gaps.push((recentPublishes[i] - recentPublishes[i + 1]) / 86_400_000);
        }
        avgDaysBetweenReleases = Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length);
      }

      // Thresholds for the assessment verdict (days since last publish).
      // STALE_DAYS: no publish in this window -> "STALE".
      // ACTIVE_DAYS: published within this window -> "ACTIVE".
      const STALE_DAYS = 365;
      const ACTIVE_DAYS = 90;

      // Score components
      const hasLicense = !!(pkg.license ?? latestVersion?.license);
      const hasReadme = !!(pkg.readme && pkg.readme.length > 0);
      const hasRepo = !!pkg.repository;
      const hasHomepage = !!pkg.homepage;
      const isDeprecated = !!latestVersion?.deprecated;
      // `deprecatedMessage` is the message string when deprecated, false when not.
      // Kept separate from the boolean `isDeprecated` so the assessment logic
      // stays a clean boolean gate while consumers can read the actual message.
      const deprecatedMessage: string | false = latestVersion?.deprecated ?? false;
      const isStale = daysSinceLastPublish !== null && daysSinceLastPublish > STALE_DAYS;

      return {
        ok: true,
        status: 200,
        data: {
          name: pkg.name,
          latest,
          signals: {
            // Guard on data presence, not just .ok: an empty-body 2xx yields
            // ok:true with no data (api.ts); degrade to null rather than throw.
            weeklyDownloads: dlWeekRes.ok && dlWeekRes.data ? dlWeekRes.data.downloads : null,
            monthlyDownloads: dlMonthRes.ok && dlMonthRes.data ? dlMonthRes.data.downloads : null,
            maintainerCount: pkg.maintainers?.length ?? 0,
            // versionCount includes ALL published versions (stable + pre-releases).
            versionCount: versionKeys.length,
            daysSinceLastPublish,
            avgDaysBetweenReleases,
            vulnerabilityCount,
            auditReliable,
            hasLicense,
            hasReadme,
            hasRepo,
            hasHomepage,
            // `isDeprecated` is false when not deprecated, or the message string when deprecated.
            isDeprecated: deprecatedMessage,
            isStale,
          },
          // Holistic single-string verdict layered priority-first: a deprecated
          // package supersedes everything (don't use it), a vulnerable package
          // supersedes maintenance signals (active development doesn't undo a
          // CVE), then AUDIT_UNKNOWN when we couldn't verify vuln status (a 5xx
          // on the audit endpoint or a packument with no `latest` to audit) --
          // better to flag the unknown than confidently report ACTIVE on
          // unverified data. Then staleness, recency, and the catch-all.
          assessment: isDeprecated
            ? "DEPRECATED"
            : vulnerabilityCount !== null && vulnerabilityCount > 0
              ? "VULNERABLE"
              : !auditReliable
                ? "AUDIT_UNKNOWN"
                : isStale
                  ? "STALE"
                  : daysSinceLastPublish !== null && daysSinceLastPublish < ACTIVE_DAYS
                    ? "ACTIVE"
                    : "MAINTENANCE",
        },
      } as ApiResponse;
    },
  },
  {
    name: "npm_maintainers",
    description: "Get current maintainers and their publish history for a package.",
    annotations: {
      title: "Package maintainers",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      name: z.string().describe("Package name"),
    }),
    handler: async (input: { name: string }) => {
      const res = await registryGet<Packument>(`/${encPkg(input.name)}`);
      if (!res.ok) return translateError(res, { pkg: input.name, op: "maintainers" });
      if (!res.data) return emptyBodyError({ pkg: input.name, op: "maintainers" });

      const pkg = res.data;

      // Build per-maintainer publish counts
      const publishCounts: Record<string, number> = {};
      for (const ver of Object.values(pkg.versions ?? {})) {
        const publisher = ver._npmUser?.name;
        if (publisher) {
          publishCounts[publisher] = (publishCounts[publisher] ?? 0) + 1;
        }
      }

      return {
        ok: true,
        status: 200,
        data: {
          name: pkg.name,
          maintainers: pkg.maintainers,
          publishHistory: Object.entries(publishCounts)
            .map(([name, count]) => ({ name, versionsPublished: count }))
            .sort((a, b) => b.versionsPublished - a.versionsPublished),
        },
      } as ApiResponse;
    },
  },
  {
    name: "npm_release_frequency",
    description:
      "Analyze the release cadence of a package — publish timeline, gaps, and whether the project is actively maintained.",
    annotations: {
      title: "Release frequency",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      name: z.string().describe("Package name"),
      limit: z.number().min(1).max(100).optional().describe("Number of recent releases to analyze (default 20)"),
    }),
    handler: async (input: { name: string; limit?: number }) => {
      const res = await registryGet<Packument>(`/${encPkg(input.name)}`);
      if (!res.ok) return translateError(res, { pkg: input.name, op: "release_frequency" });
      if (!res.data) return emptyBodyError({ pkg: input.name, op: "release_frequency" });

      const pkg = res.data;
      const limit = input.limit ?? 20;

      const releases = Object.keys(pkg.versions ?? {})
        .map((v) => ({ version: v, date: pkg.time?.[v] }))
        .filter((r) => r.date)
        .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
        .slice(0, limit);

      // Calculate gaps
      const gaps: Array<{ from: string; to: string; days: number }> = [];
      for (let i = 0; i < releases.length - 1; i++) {
        const days = Math.round(
          (new Date(releases[i].date).getTime() - new Date(releases[i + 1].date).getTime()) / 86_400_000,
        );
        gaps.push({ from: releases[i + 1].version, to: releases[i].version, days });
      }

      const avgGap = gaps.length > 0 ? Math.round(gaps.reduce((a, b) => a + b.days, 0) / gaps.length) : null;
      const maxGap = gaps.length > 0 ? gaps.reduce((a, b) => (a.days > b.days ? a : b)) : null;

      return {
        ok: true,
        status: 200,
        data: {
          name: pkg.name,
          // totalVersions includes ALL published versions (stable + pre-releases).
          totalVersions: Object.keys(pkg.versions ?? {}).length,
          analyzed: releases.length,
          created: pkg.time?.created,
          lastPublish: releases[0]?.date,
          avgDaysBetweenReleases: avgGap,
          longestGap: maxGap,
          recentReleases: releases,
        },
      } as ApiResponse;
    },
  },
  {
    name: "npm_outdated",
    description:
      "Compare installed package versions against the registry — how far behind `latest` each one is (major/minor/patch, compared on the numeric triple only, so a prerelease suffix is ignored), the newest version a caret range from the installed version allows (`wanted`), deprecation, and whether the installed or latest version has open advisories. " +
      "The caller supplies the installed versions (from package.json / the lockfile); the server never reads files. " +
      "Each row echoes the caller's input as `requested` and compares `installed` (the resolved exact version when the input was a range). " +
      "A row with `error` has `behind: 'unknown'`, null `wanted` and null `advisories` (it was never audited). " +
      "Issues one abbreviated packument fetch per package (10 in flight) plus up to two batched advisory POSTs (one when every installed version equals latest), capped at 60s: a row queued past the cap comes back with `error: 'not checked (time budget expired)'` and the result carries `truncated: true`.",
    annotations: {
      title: "Check outdated packages",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      packages: z
        .record(z.string(), z.string())
        .describe(
          'Installed versions to compare, as { "package": "version" }, e.g. { "lodash": "4.17.20", "express": "4.18.2" }. An exact version is compared as-is; a range (e.g. "^4.17.0") resolves to the highest published version it allows.',
        ),
    }),
    handler: async (input: { packages: Record<string, string> }) => {
      const entries = Object.entries(input.packages);
      if (entries.length === 0) {
        return { ok: false, status: 400, error: "packages must contain at least one package name." };
      }
      // Validate every name up front so a malformed one returns a clean 400
      // instead of an uncaught throw from encPkg inside the fan-out. An empty
      // or whitespace-only installed version is rejected here too: left alone
      // it would reach maxSatisfying as "" and resolve to the highest
      // published version, reporting a package as up to date on no information.
      for (const [name, installed] of entries) {
        const nameErr = validatePackageName(name);
        if (nameErr) return { ok: false, status: 400, error: nameErr };
        if (installed.trim() === "") {
          return {
            ok: false,
            status: 400,
            error: `Installed version for "${name}" is empty. Pass an exact version or a range (e.g. "4.18.2", "^4.18.0").`,
          };
        }
      }

      const runLimited = createLimiter(10);
      const deadline = Date.now() + FANOUT_BUDGET_MS;
      let truncated = false;

      type Row = {
        name: string;
        /** The caller's input verbatim — echoes a range like "^4.18.0" back. */
        requested: string;
        /** The version compared: `requested` resolved to an exact published version when it was a range. */
        installed: string;
        latest: string | null;
        wanted: string | null;
        behind: "major" | "minor" | "patch" | "none" | "ahead" | "unknown";
        latestDeprecated: string | false;
        installedDeprecated: string | false;
        advisories: { installed: number | null; latest: number | null };
        error?: string;
      };

      const rowWithError = (
        name: string,
        requested: string,
        error: string,
        latest: string | null = null,
        installed: string = requested,
      ): Row => ({
        name,
        requested,
        installed,
        latest,
        wanted: null,
        behind: "unknown",
        latestDeprecated: false,
        installedDeprecated: false,
        advisories: { installed: null, latest: null },
        error,
      });

      const rows: Row[] = await Promise.all(
        entries.map(async ([name, installed]): Promise<Row> => {
          // The deadline is checked INSIDE the limiter slot, after the task
          // has actually started. Checking it before `runLimited` tested the
          // start time of every row (all the same millisecond), so the 60s
          // budget could never fire. Queued work that never gets a slot before
          // the deadline is marked truncated rather than run.
          return runLimited(async (): Promise<Row> => {
            if (Date.now() > deadline) {
              truncated = true;
              return rowWithError(name, installed, "not checked (time budget expired)");
            }
            const res = await registryGetAbbreviated<AbbreviatedPackument>(`/${encPkg(name)}`);
            if (!res.ok) {
              return rowWithError(
                name,
                installed,
                translateError(res, { pkg: name, op: "outdated" }).error ?? "fetch failed",
              );
            }
            const pkg = res.data;
            if (!pkg) {
              return rowWithError(name, installed, emptyBodyError({ pkg: name, op: "outdated" }).error);
            }
            const latest = pkg["dist-tags"]?.latest ?? null;
            const available = Object.keys(pkg.versions ?? {});
            // `requestedTrimmed` is normally an exact version; a range (as in
            // package.json) resolves to the highest published version it allows,
            // the same resolution npm dep trees use for a dependency entry.
            const requestedTrimmed = installed.trim();
            const exact = available.includes(requestedTrimmed);
            const resolvedInstalled = exact ? requestedTrimmed : (maxSatisfying(available, requestedTrimmed) ?? null);
            if (resolvedInstalled === null) {
              return rowWithError(name, installed, `No published version matches "${installed}".`, latest);
            }
            if (latest === null) {
              return rowWithError(
                name,
                installed,
                "Registry returned no dist-tags.latest for this package.",
                null,
                resolvedInstalled,
              );
            }
            // `wanted` is the newest version a caret range from the installed
            // version allows. A prerelease installed version keeps its own
            // triple: ^1.2.3-beta.1 is >=1.2.3-beta.1 <2.0.0, and the range
            // parser treats prereleases at the same triple as eligible.
            const wanted = maxSatisfying(available, `^${resolvedInstalled}`);
            return {
              name,
              requested: installed,
              installed: resolvedInstalled,
              latest,
              wanted,
              behind: versionLag(resolvedInstalled, latest) ?? "unknown",
              latestDeprecated: pkg.versions[latest]?.deprecated ?? false,
              installedDeprecated: pkg.versions[resolvedInstalled]?.deprecated ?? false,
              advisories: { installed: null, latest: null },
            };
          });
        }),
      );

      // Advisory counts, one batched POST for installed versions and one for
      // latest versions. The bulk endpoint returns the UNION of advisories
      // across the versions sent for a name (measured on lodash: 4.17.20 alone
      // -> 4, 4.17.21 alone -> 2, both -> 4), so installed and latest cannot
      // share a request without over-reporting one of them. When the two
      // bodies are identical (every package up to date) one POST is sent and
      // its counts serve both fields. A name absent from the response has zero
      // advisories; a failed POST leaves the counts null with auditReliable
      // false. A row carrying `error` was never audited, so its counts stay null.
      const installedBody: Record<string, string[]> = {};
      const latestBody: Record<string, string[]> = {};
      for (const row of rows) {
        if (row.error) continue;
        installedBody[row.name] = [row.installed];
        latestBody[row.name] = [row.latest ?? row.installed];
      }
      const installedNames = Object.keys(installedBody);
      const latestNames = Object.keys(latestBody);
      const sameBody =
        installedNames.length === latestNames.length &&
        installedNames.every((name) => latestBody[name]?.[0] === installedBody[name][0]);

      const audit = async (
        body: Record<string, string[]>,
      ): Promise<{ reliable: boolean; counts: Map<string, number>; error?: string }> => {
        const res = await registryPost<Record<string, unknown[]>>("/-/npm/v1/security/advisories/bulk", body);
        if (!res.ok) {
          return {
            reliable: false,
            counts: new Map(),
            error: translateError(res, { op: "outdated advisories" }).error,
          };
        }
        if (!res.data) {
          // A 2xx with no body: translateError passes an ok response through
          // unchanged, so its error would be undefined. Match the rest of the
          // codebase and report the empty body.
          return {
            reliable: false,
            counts: new Map(),
            error: emptyBodyError({ op: "outdated advisories" }).error,
          };
        }
        const counts = new Map<string, number>();
        for (const name of Object.keys(body)) {
          const list = res.data[name];
          counts.set(name, Array.isArray(list) ? list.length : 0);
        }
        return { reliable: true, counts };
      };

      let installedAudit: { reliable: boolean; counts: Map<string, number>; error?: string } = {
        reliable: true,
        counts: new Map(),
      };
      let latestAudit = installedAudit;
      if (installedNames.length > 0) {
        // Installed and latest are independent requests; run them together
        // when the bodies differ. When identical (every package up to date),
        // one request serves both.
        if (sameBody) {
          installedAudit = await audit(installedBody);
          latestAudit = installedAudit;
        } else {
          [installedAudit, latestAudit] = await Promise.all([audit(installedBody), audit(latestBody)]);
        }
      }
      for (const row of rows) {
        if (row.error) continue;
        row.advisories = {
          installed: installedAudit.reliable ? (installedAudit.counts.get(row.name) ?? 0) : null,
          latest: latestAudit.reliable ? (latestAudit.counts.get(row.name) ?? 0) : null,
        };
      }

      const behind = (kind: Row["behind"]) => rows.filter((r) => r.behind === kind).length;
      return {
        ok: true,
        status: 200,
        data: {
          checked: rows.length,
          outdatedCount: behind("major") + behind("minor") + behind("patch"),
          behindCounts: { major: behind("major"), minor: behind("minor"), patch: behind("patch") },
          auditReliable: installedAudit.reliable && latestAudit.reliable,
          ...(installedAudit.error || latestAudit.error
            ? { auditError: installedAudit.error ?? latestAudit.error }
            : {}),
          ...(truncated ? { truncated: true } : {}),
          packages: rows,
        },
      } as ApiResponse;
    },
  },
] as const;
