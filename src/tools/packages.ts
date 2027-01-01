import { z } from "zod";
import { encPkg, registryGet, validatePackageName } from "../api.js";
import { emptyBodyError, translateError } from "../errors.js";
import type { Packument, VersionDoc } from "../types.js";

/** The lifecycle phases npm (and oam) run at install time. `prepare` is not one of them. */
const INSTALL_PHASES = ["preinstall", "install", "postinstall"] as const;

/**
 * Install-time script commands that mean the package builds or loads a native
 * addon. Matched against the three install-phase script values only, so a repo's
 * `build` / `test` script mentioning node-gyp does not count.
 */
const NATIVE_BUILD = /\b(node-gyp|prebuild-install|node-pre-gyp|node-gyp-build|cmake-js|prebuildify)\b/;

/** Bin command names a package exposes; a string `bin` is named after the unscoped package name. */
function binNames(name: string, bin: VersionDoc["bin"]): string[] {
  if (!bin) return [];
  if (typeof bin === "string") return [name.replace(/^@[^/]+\//, "")];
  return Object.keys(bin);
}

/** Caveats for running the package on oam, derived only from registry metadata. */
function oamNotes(name: string, v: VersionDoc, installScripts: string[]): string[] {
  const notes: string[] = [];
  if (installScripts.length > 0) {
    notes.push(
      `Declares ${installScripts.join(", ")} — oam install skips lifecycle scripts unless the package is trusted ` +
        `(oam trust add ${name}) or allowed for one run (--allow-scripts=${name}).`,
    );
  }
  const native = v.gypfile === true || installScripts.some((phase) => NATIVE_BUILD.test(v.scripts?.[phase] ?? ""));
  if (native) {
    notes.push(
      "Native addon — oam's N-API loading is off by default and alpha (set OAM_ENABLE_NATIVE_ADDONS=1 to enable).",
    );
  }
  return notes;
}

export const packageTools = [
  {
    name: "npm_package",
    description:
      "Get package metadata — description, dist-tags, latest version, maintainers, license, repository, keywords. Does not include per-version details (use npm_version for that).",
    annotations: {
      title: "Get package info",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      name: z.string().describe("Package name (e.g. 'express' or '@anthropic-ai/sdk')"),
    }),
    handler: async (input: { name: string }) => {
      const res = await registryGet<Packument>(`/${encPkg(input.name)}`);
      if (!res.ok) return translateError(res, { pkg: input.name, op: "package" });
      if (!res.data) return emptyBodyError({ pkg: input.name, op: "package" });

      const pkg = res.data;
      const latest = pkg["dist-tags"]?.latest;
      const latestVersion = latest ? pkg.versions[latest] : undefined;
      // `time` is absent on some proxy registries' packuments; the created/modified
      // fields degrade to undefined rather than throwing on property access.
      const time = pkg.time ?? {};

      return {
        ok: true,
        status: 200,
        data: {
          name: pkg.name,
          description: pkg.description,
          distTags: pkg["dist-tags"],
          latest: latest,
          license: pkg.license ?? latestVersion?.license,
          author: pkg.author,
          maintainers: pkg.maintainers,
          homepage: pkg.homepage ?? latestVersion?.homepage,
          repository: pkg.repository ?? latestVersion?.repository,
          bugs: pkg.bugs ?? latestVersion?.bugs,
          keywords: pkg.keywords ?? latestVersion?.keywords,
          engines: latestVersion?.engines,
          created: time.created,
          modified: time.modified,
          versionCount: Object.keys(pkg.versions ?? {}).length,
        },
      };
    },
  },
  {
    name: "npm_version",
    description:
      "Get detailed metadata for a specific version — dependencies, dist info, file count, size, deprecation status, " +
      "bin commands, module type, install-phase scripts, gypfile, and oam runtime notes (skipped lifecycle scripts, native addon).",
    annotations: {
      title: "Get version details",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      name: z.string().describe("Package name"),
      version: z.string().optional().describe("Semver version or dist-tag (default: 'latest')"),
    }),
    handler: async (input: { name: string; version?: string }) => {
      const ver = input.version ?? "latest";
      const res = await registryGet<VersionDoc>(`/${encPkg(input.name)}/${ver}`);
      if (!res.ok) return translateError(res, { pkg: input.name, op: `version ${ver}` });
      if (!res.data) return emptyBodyError({ pkg: input.name, op: `version ${ver}` });

      const v = res.data;
      const scripts = v.scripts ?? {};
      const installScripts = INSTALL_PHASES.filter((phase) => typeof scripts[phase] === "string");
      return {
        ok: true,
        status: 200,
        data: {
          name: v.name,
          version: v.version,
          description: v.description,
          license: v.license,
          author: v.author,
          maintainers: v.maintainers,
          homepage: v.homepage,
          repository: v.repository,
          bugs: v.bugs,
          keywords: v.keywords,
          engines: v.engines,
          type: v.type,
          bin: binNames(v.name, v.bin),
          gypfile: v.gypfile,
          installScripts,
          oamNotes: oamNotes(v.name, v, installScripts),
          dependencies: v.dependencies ?? {},
          devDependencies: v.devDependencies ?? {},
          peerDependencies: v.peerDependencies ?? {},
          optionalDependencies: v.optionalDependencies ?? {},
          deprecated: v.deprecated ?? false,
          // `dist` is required by the type but optional in practice on some
          // proxy registries -- read it defensively rather than throwing.
          dist: {
            shasum: v.dist?.shasum,
            integrity: v.dist?.integrity,
            tarball: v.dist?.tarball,
            fileCount: v.dist?.fileCount,
            unpackedSize: v.dist?.unpackedSize,
          },
          publisher: v._npmUser?.name,
        },
      };
    },
  },
  {
    name: "npm_versions",
    description:
      "List published versions of a package with their publish dates, ordered newest first. Returns up to `limit` versions (default 50). Set limit=0 to return all.",
    annotations: {
      title: "List versions",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      name: z.string().describe("Package name"),
      limit: z.number().min(0).optional().describe("Max versions to return, newest first (default 50, 0 = all)"),
    }),
    handler: async (input: { name: string; limit?: number }) => {
      const res = await registryGet<Packument>(`/${encPkg(input.name)}`);
      if (!res.ok) return translateError(res, { pkg: input.name, op: "versions" });
      if (!res.data) return emptyBodyError({ pkg: input.name, op: "versions" });

      const pkg = res.data;
      const limit = input.limit ?? 50;
      const totalPublished = Object.keys(pkg.versions ?? {}).length;
      // Filter out versions missing a publish time before sorting -- a NaN date
      // produces undefined ordering in `.sort`. Mirrors the defensive pattern
      // already used in analysis.ts npm_release_frequency. `total` still reports
      // the raw published-version count so the field meaning doesn't shift.
      const dated = Object.keys(pkg.versions ?? {})
        .map((v) => ({
          version: v,
          date: pkg.time?.[v],
          deprecated: pkg.versions[v].deprecated,
          npmUser: pkg.versions[v]._npmUser?.name,
        }))
        .filter((r) => r.date)
        .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

      const versions = limit > 0 ? dated.slice(0, limit) : dated;

      return {
        ok: true,
        status: 200,
        data: {
          name: pkg.name,
          distTags: pkg["dist-tags"],
          total: totalPublished,
          showing: versions.length,
          versions,
        },
      };
    },
  },
  {
    name: "npm_readme",
    description: "Get the README content of a package.",
    annotations: {
      title: "Get package README",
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
      if (!res.ok) return translateError(res, { pkg: input.name, op: "readme" });
      if (!res.data) return emptyBodyError({ pkg: input.name, op: "readme" });

      const readme = res.data.readme;
      if (!readme) {
        return { ok: true, status: 200, data: { name: input.name, readme: "(no readme available)" } };
      }

      return { ok: true, status: 200, data: { name: input.name, readme } };
    },
  },
  {
    name: "npm_dist_tags",
    description: "Get dist-tags for a package (latest, next, beta, etc).",
    annotations: {
      title: "Get dist-tags",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      name: z.string().describe("Package name"),
    }),
    handler: async (input: { name: string }) => {
      const res = await registryGet<Record<string, string>>(`/-/package/${encPkg(input.name)}/dist-tags`);
      return res.ok ? res : translateError(res, { pkg: input.name, op: "dist_tags" });
    },
  },
  {
    name: "npm_types",
    description:
      "Check TypeScript type support for a package — whether it ships built-in types (types/typings field) or has a DefinitelyTyped companion (@types/* package).",
    annotations: {
      title: "Check TypeScript types",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: z.object({
      name: z.string().describe("Package name (e.g. 'express' or '@anthropic-ai/sdk')"),
      version: z.string().optional().describe("Semver version or dist-tag (default: 'latest')"),
    }),
    handler: async (input: { name: string; version?: string }) => {
      // Validate up front so a malformed source name returns a clean 400
      // instead of throwing later in encPkg (where it surfaces as an
      // uncaught exception in the parallel-fetch block).
      const nameErr = validatePackageName(input.name);
      if (nameErr) return { ok: false, status: 400, error: nameErr };

      const ver = input.version ?? "latest";

      // Derive the @types package name:
      // "express" -> "@types/express"
      // "@scope/name" -> "@types/scope__name"
      let typesPackage: string;
      if (input.name.startsWith("@")) {
        const withoutAt = input.name.slice(1); // "scope/name"
        typesPackage = `@types/${withoutAt.replace("/", "__")}`;
      } else {
        typesPackage = `@types/${input.name}`;
      }

      // Check built-in types and @types/* in parallel
      const [versionRes, typesRes] = await Promise.all([
        registryGet<VersionDoc>(`/${encPkg(input.name)}/${ver}`),
        registryGet<Packument>(`/${encPkg(typesPackage)}`),
      ]);

      if (!versionRes.ok) return translateError(versionRes, { pkg: input.name, op: `types ${ver}` });
      if (!versionRes.data) return emptyBodyError({ pkg: input.name, op: `types ${ver}` });

      const v = versionRes.data;
      const hasBuiltinTypes = !!(v.types || v.typings);
      const typesEntry = hasBuiltinTypes ? (v.types ?? v.typings) : undefined;

      const hasTypesPackage = typesRes.ok;
      const typesPackageLatest = hasTypesPackage ? typesRes.data?.["dist-tags"]?.latest : undefined;
      // Only a 404 proves the @types package does not exist. Any other failure
      // (5xx, network, rate limit) means we could not look -- saying "no types
      // available" there states an absence we never established.
      const typesLookupReliable = typesRes.ok || typesRes.status === 404;

      let recommendation: string;
      if (hasBuiltinTypes) {
        recommendation = "Built-in types included — no additional install needed.";
      } else if (hasTypesPackage) {
        recommendation = `Install types separately: npm install -D ${typesPackage} (oam: oam add -D ${typesPackage})`;
      } else if (typesLookupReliable) {
        recommendation = "No TypeScript types available (built-in or @types).";
      } else {
        recommendation =
          `No built-in types. Could not determine whether ${typesPackage} exists ` +
          `(lookup returned HTTP ${typesRes.status}) — re-run to check.`;
      }

      return {
        ok: true,
        status: 200,
        data: {
          name: v.name,
          version: v.version,
          builtinTypes: hasBuiltinTypes,
          typesEntry,
          typesPackage: hasTypesPackage ? { name: typesPackage, latest: typesPackageLatest } : null,
          // False means the @types lookup itself failed, so `typesPackage: null`
          // is "unknown", not "does not exist".
          typesLookupReliable,
          recommendation,
        },
      };
    },
  },
] as const;
