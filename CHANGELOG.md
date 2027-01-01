# Changelog

All notable changes to `@yawlabs/npmjs-mcp` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed
- **Release tooling only: `release.sh` checks `server.json` against the MCP Registry's schema field limits
  before the version bump** (step 3, before `npm version` dirties the tree and long before the tag
  and publish). The registry validates these at the publish step (step 7), after the irreversible npm
  publish in step 5: a violation left the version live on npm with no registry entry until a re-run,
  which is what postgres-mcp v0.18.0 hit (a 140-code-point description, refused with HTTP 422
  "expected length <= 100"). The check covers the description (1-100 code points) and optional title
  (1-100), the name length and namespace pattern, `name` matching `package.json`'s `mcpName`,
  `registryType` npm, the npm identifier and the stdio transport. `src/release-metadata.test.ts` asserts the same fields on
  every `npm test`.

## [0.18.0] -- 2026-12-31

### Added
- **New tool `npm_outdated` (Analysis, now 5 tools; 65 total).** Takes `{ packages: { name: version } }` — the installed versions, supplied by the caller from package.json or the lockfile, so the server still reads no files — and returns per package: `requested` (the caller's input verbatim), `installed` (the resolved exact version when the input was a range), `latest`, `behind` (`major` / `minor` / `patch` / `none` / `ahead` / `unknown`), `wanted` (newest version a caret range from the installed version allows), `latestDeprecated` and `installedDeprecated`, and `advisories: { installed, latest }`. A range value (`^4.18.0`) resolves to the highest published version it allows; an empty or whitespace-only value is rejected up front as HTTP 400 (left alone it would resolve to `latest` and report the package as up to date). One abbreviated packument fetch per package (10 in flight, 60s budget, checked inside the limiter slot so a queued row that misses the deadline is reported `truncated` and `error: 'not checked (time budget expired)'`) plus up to two batched advisory POSTs — installed versions and latest versions separately (concurrently when the bodies differ), because the bulk advisory endpoint returns the UNION across the versions sent for a name (measured on lodash: 4.17.20 alone -> 4 advisories, 4.17.21 alone -> 2, both -> 4); when every installed version equals latest the two bodies are identical and one POST is sent. A failed package row keeps its `error` with null `wanted`/`advisories`; a failed advisory POST — including an empty-body 2xx, which sets `auditError` — leaves counts `null` and `auditReliable: false` rather than claiming 0. New helper `versionLag(current, latest)` in api.ts compares the numeric major.minor.patch triple only (a prerelease suffix is ignored).

### Changed
- **`npm_downloads_bulk` now accepts scoped packages.** The downloads bulk endpoint refuses them (`scoped packages are not currently supported in bulk lookups`, HTTP 400 measured on a mixed list), so scoped names are fetched one at a time via `/downloads/point/{period}/{name}` (10 in flight, 60s budget) and merged with the bulk result in the caller's input order. A scoped 404 maps to `null` (the same `null` the bulk endpoint gives a missing unscoped name); any other failure maps to `{ error }` rather than a misleading `null`. Unscoped-only input is still one bulk request, with one normalization fix: with exactly one name the endpoint returns a bare `DownloadPoint` object rather than a name-keyed map (measured), and a single missing name is an HTTP 404 from that URL, while 2+ names answer 200 with `null` for each missing name (measured) — both normalize to the same name-keyed shape, with the single-name 404 mapped to `null`. A 404 for 2+ names (not observed) fails the call rather than nulling every name; any other failure also fails the whole call. The previous 400 rejection of scoped names is gone.
- **`npm_types` install advice names both runtimes:** `npm install -D @types/<pkg>` with `(oam: oam add -D @types/<pkg>)` beside it.
- **`npm_ops_playbook` gains an `oam` section and a `read.outdated` entry.** `read.outdated` points at `npm_outdated`; `oam` lists the oam equivalents of install (`oam add`, `oam add -D`) and upgrade (`oam update [pkg...]`, which never edits package.json), says to check `npm_version`'s `installScripts` / `oamNotes` first (`oam trust add <pkg>` / `--allow-scripts=<pkg>` / `OAM_ENABLE_NATIVE_ADDONS=1`), and names oam's limits (registry packages only; no git / remote-tarball / `file:` / `npm:` alias specs, no `workspaces`).
- **`npm_version` now reports what `oam install` would do with the package.** New fields: `bin` (command names; a string `bin` is named after the unscoped package), `type` (ESM/CJS), `gypfile`, `installScripts` (which of `preinstall` / `install` / `postinstall` the version declares), and `oamNotes` — one note when an install-phase script would be skipped unless trusted (`oam trust add <pkg>` / `--allow-scripts=<pkg>`), one when the package looks like a native addon (`gypfile: true` or an install-phase script invoking node-gyp / prebuild-install / node-pre-gyp / node-gyp-build / cmake-js / prebuildify) and oam's N-API loading is off by default. Derived from registry metadata only, so a package whose packument omits `gypfile` and declares no install script (measured: `better-sqlite3@latest` reports `gypfile: false` and no install script despite shipping a `binding.gyp`) gets no native note.

## [0.17.9] -- 2026-12-23

### Changed
- **The oam floor is now 0.29.0** (`OAM_MIN` in `bin/npmjs-mcp.mjs`), the latest
  oam release. 0.29.0 changes no runtime behavior: the v0.28.0..v0.29.0 diff is
  conformance-harness only (`xtask/` -- the #546 watchdog-probe distinction and
  two HTTP/2 GOAWAY cases), with every `crates/` runtime file byte-identical
  between the tags (measured on the local oam checkout), so nothing in the
  launcher calls anything new. Verified on the installed oam 0.29.0
  (`oam --version` -> "oam 0.29.0") hosted as `oam run dist/index.js`: a full
  MCP handshake listing all 64 tools, typecheck clean, suite green. 0.28.0 and
  older are now below the floor and passed over.
- **The Yaw MCP floor is now 1.2.13** (`YAW_MCP_MIN` in
  `scripts/check-yaw-mcp-floor.mjs`, and the README's "Tested with" line).
  1.2.13 still pins `@yawlabs/mcp-compliance` `0.21.5` exactly, so
  `YAW_MCP_COMPLIANCE_RANGE` is unchanged and this repo still has no
  `@yawlabs/mcp-compliance` devDependency. 1.2.13's changes are the gateway's
  own oam floor moving to 0.29.0 plus re-measured 0.29.0 notes: nothing in the
  server-repo contract changes.

## [0.17.8] -- 2026-12-21

### Changed
- **The oam floor moves from 0.27.0 to 0.28.0, so the `npmjs-mcp` launcher no longer runs the server on oam 0.27.0.** 0.28.0 is the latest oam release (`OAM_MIN` moves to `[0,28,0]`, and the README's Runtime section and env-var rows and the launcher tests follow). An oam below 0.28.0 found by the launcher is now passed over: under `NPMJS_MCP_RUNTIME=auto` it falls back to Node, and under `NPMJS_MCP_RUNTIME=oam` it exits with an error, naming the version it found and the floor. Run `oam self-update`. 0.28.0 is a runtime-fix and package-manager release: `process.execArgv` includes the eval flag and its source token, `process._eval` carries the eval source, and `child_process.fork()` strips the inherited eval pair; `Hash#update` on a detached or out-of-bounds view hashes empty; `child_process` reads `windowsVerbatimArguments` once; a writing `fs.open`/`fs.openSync` drops the resolver's layout memos; the code-cache sweep keeps the newest-written blob even over the cap and removes the cap-evicted `.seedrej` tombstone; the HTTP pool's idle reaper checks live origins in O(1) (a `HashSet` instead of a `Vec` scan per proven origin -- the proven-origin `FRESH_GATE` rework landed in 0.27.0, not here); `oam update` skips a missing optional peer and no longer fails on platform packages; `oam install` skips and prunes extraneous lockfile entries; an `OAM_TRUST_FILE` naming a missing file reports `OAM-PKG0007`; and `OAM_STRICT_SCRIPTS` no longer fails a completed `oam remove`. The hostable node-flag tables (`NODE_STYLE_FLAGS`, `SPACED_VALUE_FLAGS`) are byte-identical to 0.27.0. Nothing here uses any of those surfaces, so no code changed. Verified on the installed oam 0.28.0 (`oam --version` -> "oam 0.28.0"): a full MCP handshake through `oam run dist/index.js` lists all 64 tools. Launcher floor, docs and tests only.
- **The Yaw MCP floor moves from 1.2.11 to 1.2.12** (`YAW_MCP_MIN`, and the README's "Tested with Yaw MCP 1.2.12 or newer"). Yaw MCP 1.2.12 still pins `@yawlabs/mcp-compliance` `0.21.5` exactly, so `YAW_MCP_COMPLIANCE_RANGE` is unchanged; this repo still has no `@yawlabs/mcp-compliance` devDependency. 1.2.12 is the `yaw-mcp logs --follow` rotation-gap fix plus its own oam floor move to 0.28.0: nothing in the server-repo contract changes. Docs and floor tooling only.
- **TypeScript is already `^7.1.2`** (no `package.json` or `package-lock.json` change). Re-verified on 7.1.2: `tsc --noEmit` clean, `npm run lint:fix` applies no fixes, both offline floor checkers report no drift, and the full `npm test` suite passes (986 tests, 156 suites, 0 failed, 0 skipped).

## [0.17.7] -- 2026-12-21

### Changed
- **The oam floor moves from 0.25.0 to 0.27.0, so the `npmjs-mcp` launcher no longer runs the server on oam 0.25.0 or 0.26.x.** 0.27.0 is the latest oam release (`OAM_MIN` moves to `[0,27,0]`, and the README's Runtime section and env-var rows and the launcher tests follow). An oam below 0.27.0 found by the launcher is now passed over: under `NPMJS_MCP_RUNTIME=auto` it falls back to Node, and under `NPMJS_MCP_RUNTIME=oam` it exits with an error, naming the version it found and the floor. Run `oam self-update`. What 0.27.0 changes is outside this launcher's path: per-invocation lifecycle-script trust for `oam install` (`--allow-scripts`, `OAM_TRUST_FILE`, `--strict-scripts`), new hostable node flags (`--enable-source-maps`, `--process-timeout`, `--pending-deprecation`), `process.execArgv` in argv order, `child.unref()`/`ref()`, POSIX `detached: true` starting a new session, `windowsVerbatimArguments` honored on non-shell Windows spawns, a capped bytecode cache, and cheaper `Hash#update` / `new URL()` / resolver lookups. `oam run`, `oam compile`, `oam check` and the `--permission` flag tables this launcher's sandbox grants ride on are unchanged. Verified on the installed oam 0.27.0 (aarch64-pc-windows-msvc): `oam run dist/index.js` completed the MCP handshake listing the same tools as on Node, and `oam check` wrote nothing into the working directory. `scripts/oam-release-keys/` already matches oam's `release-keys/` at v0.27.0 byte-for-byte, so it is untouched. Launcher floor, docs and tests only.
- **The Yaw MCP floor moves from 1.2.10 to 1.2.11** (`YAW_MCP_MIN`, and the README's "Tested with Yaw MCP 1.2.11 or newer"). Yaw MCP 1.2.11 still pins `@yawlabs/mcp-compliance` `0.21.5` exactly, so `YAW_MCP_COMPLIANCE_RANGE` is unchanged; this repo still has no `@yawlabs/mcp-compliance` devDependency. 1.2.11's changes are the gateway's own oam launch surface (its oam floor moves to 0.27.0, `--pending-deprecation` and `--process-timeout` join the hostable node flags, the Windows `npx` verbatim rewrite is gated on the host oam version): nothing server-side changes. All 64 tools carry `annotations` with a boolean `readOnlyHint` and `destructiveHint` and tool failures return `isError: true`, as recorded for 1.2.10. Docs and floor tooling only.
- **TypeScript 7.1.2** (devDependency `^7.0.2` -> `^7.1.2`): `tsc --noEmit` clean and the full suite passes unchanged; no compiler-option change needed.

## [0.17.6] -- 2026-12-16

### Changed
- **The oam floor moves from 0.22.0 to 0.25.0, so the `npmjs-mcp` launcher no longer runs the server on oam 0.22.0 through 0.24.x.** 0.25.0 is the latest oam release (`OAM_MIN` moves to `[0,25,0]`, and the README's Runtime section and env-var rows and the launcher tests follow). An oam from 0.22.0 to 0.24.x found by the launcher is now passed over: under `NPMJS_MCP_RUNTIME=auto` it falls back to Node, and under `NPMJS_MCP_RUNTIME=oam` it exits with an error, naming the version it found and the floor. Run `oam self-update`. oam 0.25.0 is a package-manager release: its changes sit in the `oam add` / `install` / `update` / `remove` commands, the lockfile, the registry client and the `.npmrc` handling, and `oam run`, `oam compile`, `oam check`, the `--permission` node-flag tables and `oam self-update` are unchanged, so nothing on the launcher's path needed a workaround or comment update. `scripts/oam-release-keys/` already matches oam's `release-keys/` at v0.25.0 byte-for-byte, so it is untouched. Release tooling, launcher floor and docs only.
- **The Yaw MCP floor moves from 1.1.18 to 1.2.10** (`YAW_MCP_MIN`, and the README's "Tested with Yaw MCP 1.2.10 or newer"). Yaw MCP 1.2.10 pins `@yawlabs/mcp-compliance` `0.21.5` exactly, so `YAW_MCP_COMPLIANCE_RANGE` moves from `^0.20.4` to `0.21.5`; this repo still has no `@yawlabs/mcp-compliance` devDependency, so nothing is installed. The grader changes from 0.20.4 to 0.21.5 (a vendored 2026-07-28 schema description refresh, `isError: true` accepted or recommended for invalid tool arguments, an empty `text: ""` content field accepted as content) need no change here: all 64 tools already carry `annotations` with a boolean `readOnlyHint` and `destructiveHint` (42 read-only, 22 writes, 18 of them `destructiveHint: true`, the four additive writes `npm_owner_add`, `npm_team_create`, `npm_team_member_add` and `npm_hook_add` `destructiveHint: false`), and tool failures already return `isError: true`. Yaw MCP 1.2.8's `readOnly: true` policy refuses any tool whose `readOnlyHint` is not exactly `true`, and `confirmDestructive` prompts tools with `destructiveHint: true`; no tool here is missing either hint. Release tooling and docs only.
- `release.sh` pins mcp-publisher to 1.8.23 instead of downloading "latest", and checks the tarball against that release's official SHA-256 for the platform before unpacking it. An unknown os/arch, or a hash mismatch, stops the release unless `MCP_PUBLISHER` names a binary to use. The cache path names the version and os/arch (`~/.local/bin/mcp-publisher-v1.8.23-<os>_<arch>`) with a `.sha256` sidecar, so an older or wrong-arch binary is never reused, and x64 Git Bash on ARM64 Windows now gets the arm64 build. Release tooling only.
- `release.sh` pre-flight accepts `MCP_REGISTRY_TOKEN` only when the whole value is `ghp_` followed by letters and digits. A bare `ghp_`, or a token carrying a trailing CR from a CRLF `~/.bash_profile`, used to pass pre-flight and then fail the MCP Registry login after npm and the GitHub release had shipped. Release tooling only.
- `release.sh` drops its GitHub Actions leftovers: the CI mode (`IS_CI`, a version taken from `GITHUB_REF_NAME`), the step 5 hand-off to a `release.yml` run, and the step 8 provenance-attestation check, which could only ever warn that a workstation publish has no OIDC attestation. `scripts/stage-release-asset.mjs` no longer writes `GITHUB_OUTPUT`, and the comments and docs that still described a CI release path are corrected. Release tooling only.
- `release.sh` pre-flight now requires the release to run from `main`, with HEAD containing `origin/main`, so a stale or diverged checkout stops before anything ships. A resume whose `v<version>` tag is already on origin at HEAD only requires `origin/main` to contain HEAD, and step 4 then pushes nothing, so `origin/main` moving on after the push no longer blocks the resume with a refused non-fast-forward. Release tooling only.
- `release.sh` passes the token to `mcp-publisher login github` in the `MCP_GITHUB_TOKEN` environment variable instead of on the command line (`-token`), so the PAT no longer appears in the process list during the login. Both logins, the first one and the session refresh between publish retries, use it.

## [0.17.5] -- 2026-11-29

### Changed
- **The oam floor moves from 0.20.2 to 0.22.0, so the `npmjs-mcp` launcher no longer runs the server on oam 0.20.2 through 0.21.x.** 0.22.0 is the latest oam release, and the server is verified on one release at a time. Verified on the installed oam 0.22.0 aarch64-pc-windows-msvc binary, whose SHA-256 matches oam's signed v0.22.0 `RELEASE-MANIFEST` (checked with `scripts/oam-release-verify.mjs` against the vendored release keys), through the launcher with `OAM_BIN` pointing at it and `NPMJS_MCP_RUNTIME=oam`, with and without `NPMJS_MCP_SANDBOX=1`, and with the launcher itself run under `oam run`: a full MCP handshake lists all 64 tools, the same names as a `NPMJS_MCP_RUNTIME=node` run, and live `npm_package` and `npm_health` calls for `express` answer, with download counts from api.npmjs.org. The sandboxed run spawned `oam --permission --allow-net=registry.npmjs.org:443,api.npmjs.org:443,replicate.npmjs.com:443 --allow-env=NPM_TOKEN,NPM_REGISTRY,NPM_REQUEST_TIMEOUT_MS,NPM_RETRY_BACKOFF_MS,DEBUG run .../dist/index.js`, and the `oam run` host served in its own process with no second oam. An oam from 0.20.2 to 0.21.x found by the launcher is now passed over: under the default `NPMJS_MCP_RUNTIME=auto` it falls back to Node, and under `NPMJS_MCP_RUNTIME=oam` it exits with an error, naming the version it found and the floor. Run `oam self-update`.
- **The Yaw MCP floor moves from 1.1.13 to 1.1.18** (`YAW_MCP_MIN`, and the README's "Tested with Yaw MCP 1.1.18 or newer"). Yaw MCP 1.1.18 still grades with `@yawlabs/mcp-compliance ^0.20.4`, so that range is unchanged.
- **The five webhook tools (`npm_hook_add`, `npm_hook_list`, `npm_hook_get`, `npm_hook_update`, `npm_hook_remove`) say that registry.npmjs.org no longer serves them.** npm [sunset the hooks API](https://github.blog/changelog/2024-07-16-sunset-notice-npm-hooks-api-endpoints) in July 2024, and `/-/npm/v1/hooks` answers `410 Gone` ("Registry webhooks are no longer supported", checked 2026-11-29). Each tool description and the README's Webhooks section now say so, and that the tools work only against an `NPM_REGISTRY` that still implements the API, so an agent does not reach for them against the public registry. The tools themselves are unchanged.
- `scripts/oam-release-keys/` is re-copied from oam's `release-keys/` at v0.22.0. Only comments changed; the keys and signing ranges are the same. Release tooling only.
- Dev dependencies: `@biomejs/biome` 2.5.13 -> 2.6.9 (with `biome.json`'s `$schema` synced and the deprecated `linter.rules.recommended` replaced by `linter.rules.preset`) and `@types/node` 26.5.1 -> 26.6.11. Neither is bundled into `dist/index.js`. Biome 2.6's new findings are fixed: an optional chain in `npm_provenance`'s empty-version check, which behaves the same, and four `noDelete` suppressions in the tests that had no effect because the rule is off. `npm audit` reports 0 vulnerabilities.
- The release pre-flight checks the Yaw MCP floor: `scripts/check-yaw-mcp-floor.mjs` (`npm run check:yaw-mcp-floor`) fails on drift between `YAW_MCP_MIN` 1.1.13 and the README's "Yaw MCP 1.1.13 or newer" (and on any `@yawlabs/mcp-compliance` devDependency off `^0.20.4`, the range Yaw MCP 1.1.13 pins; this repo has none), and warns without failing when a newer @yawlabs/mcp is published. Release tooling and docs only.

## [0.17.4] -- 2026-11-15

### Changed
- **The oam floor moves from 0.19.5 to 0.20.2, so the `npmjs-mcp` launcher no longer runs the server on oam 0.19.5 through 0.20.1.** 0.20.2 is the latest oam release, and the server is verified on one release at a time. Verified on the installed oam 0.20.2 through the launcher with `OAM_BIN` pointing at it and `NPMJS_MCP_RUNTIME=oam`, with and without `NPMJS_MCP_SANDBOX=1`: a full MCP handshake lists all 64 tools, the same names as a `NPMJS_MCP_RUNTIME=node` run, and live `npm_package` and `npm_health` calls for `express` answer, with download counts from api.npmjs.org. An oam from 0.19.5 to 0.20.1 found by the launcher is now passed over: under the default `NPMJS_MCP_RUNTIME=auto` it falls back to Node, and under `NPMJS_MCP_RUNTIME=oam` it exits with an error, naming the version it found and the floor. Run `oam self-update`.
- **The MCP SDK build dependency moves to `@modelcontextprotocol/sdk ^1.32.2`, the range Yaw MCP 1.1.13 pins.** The lockfile already resolved 1.32.2, so the bundled `dist/index.js` is unchanged.

## [0.17.3] -- 2026-11-11

### Changed
- **The oam floor moves from 0.19.1 to 0.19.5, so the `npmjs-mcp` launcher no longer runs the server on oam 0.19.1 through 0.19.4.** 0.19.5 is the latest oam release, and the server is verified on one release at a time. Verified on the installed oam 0.19.5 through the launcher with `OAM_BIN` pointing at it and `NPMJS_MCP_RUNTIME=oam`, with and without `NPMJS_MCP_SANDBOX=1`: a full MCP handshake lists all 64 tools, and live `npm_package` and `npm_health` calls for `express` answer, with download counts from api.npmjs.org. An oam from 0.19.1 to 0.19.4 found by the launcher is now passed over: under the default `NPMJS_MCP_RUNTIME=auto` it falls back to Node, and under `NPMJS_MCP_RUNTIME=oam` it exits with an error, naming the version it found and the floor. Run `oam self-update`.

## [0.17.2] -- 2026-11-11

### Security
- **Patched transitive dependency advisories; `npm audit` reports 0 vulnerabilities.** fast-uri 3.1.9 (path equivalence, scheme spoofing, scheme injection and host confusion in URI normalization), hono 4.13.18 and @hono/node-server 2.1.7 (`serveStatic` double-decoding the request path), plus body-parser, ip-address, qs and zod 4.6.7 via `npm audit fix`. The `overrides` floors move to `hono ^4.13.11` and `@hono/node-server ^2.1.3`; no 1.x @hono/node-server is patched, and the MCP SDK accepts `^2.0.5`. These are bundled into `dist/` at build time; the zod fix matters most, as zod validates every tool's input. The hono, body-parser and qs paths belong to the SDK's HTTP transports, which this stdio server does not use.

## [0.17.1] -- 2026-10-30

### Changed
- **The oam floor moves from 0.18.0 to 0.19.1, so the `npmjs-mcp` launcher no longer runs the server on oam 0.18.x or 0.19.0.** 0.19.1 is the latest oam release, and the server is verified on one release at a time. Verified on the installed oam 0.19.1 through the launcher with `OAM_BIN` pointing at it, `NPMJS_MCP_RUNTIME=oam` and `NPMJS_MCP_SANDBOX=1`: the launcher spawns `oam --permission --allow-net=registry.npmjs.org:443,api.npmjs.org:443,replicate.npmjs.com:443 --allow-env=NPM_TOKEN,NPM_REGISTRY,NPM_REQUEST_TIMEOUT_MS,NPM_RETRY_BACKOFF_MS,DEBUG run .../dist/index.js`, a full MCP handshake lists all 64 tools, and live `npm_package` and `npm_health` calls for `express` answer, with download counts from api.npmjs.org. An oam from 0.18.0 to 0.19.0 found by the launcher is now passed over: under the default `NPMJS_MCP_RUNTIME=auto` it falls back to Node, and under `NPMJS_MCP_RUNTIME=oam` it exits with an error, naming the version it found and the floor. Run `oam self-update`.

### Fixed
- **`NPMJS_MCP_SANDBOX` accepts `1` or `true` in any case, with surrounding whitespace ignored.** It was an exact `=== "1"` compare, so cmd.exe's `set NPMJS_MCP_SANDBOX=1 && ...`, which keeps the space before `&&`, or `NPMJS_MCP_SANDBOX=true` ran the server without the sandbox and said nothing. Any other non-empty value still leaves the sandbox off, and now says so once on stderr.
- **`NPMJS_MCP_RUNTIME` is trimmed before it is read.** `set NPMJS_MCP_RUNTIME=node && ...` gave `node `, which behaved like `auto`.
- **`scripts/check-oam-floor.mjs` runs from a junctioned or symlinked checkout.** It decided it was the main module by comparing `process.argv[1]` with its own URL, which Node realpaths while leaving argv[1] as typed, so through a link the check never ran and exited 0 in silence. Both sides are now realpath'd.

## [0.17.0] -- 2026-10-09

### Changed
- **`NPMJS_MCP_SANDBOX=1` now grants the network by `host:port`.** The `--allow-net` list is `registry.npmjs.org:443,api.npmjs.org:443,replicate.npmjs.com:443`, plus `NPM_REGISTRY`'s host with its own port, or 443 / 80 for `https` / `http`, instead of bare hostnames. oam compares each request as `host:port` exactly -- a bare host admits every port, and nothing is matched by prefix, as a launcher comment used to claim -- and 0.18.0, the floor, is the first oam whose port-scoped entries admit `fetch` at all. Re-measured on the published oam 0.18.0 aarch64-pc-windows-msvc binary through the launcher: `npm_health` for `express` still returns its download counts from api.npmjs.org.
- **The launcher no longer copies every MCP byte through itself when it spawns from an oam host.** The sandbox spawn and the `NPMJS_MCP_RUNTIME=node` handoff now hand the child the launcher's own stdin, stdout and stderr (`stdio: 'inherit'`), as they always did from a Node host. Only a host oam predating 0.9.0, which mishandled `inherit`, still pipes, and that host can only reach the below-floor handoff. Measured with the published oam 0.18.0 as the host: both paths answer `initialize` and a live tool call.

### Fixed
- **A failed registry request now says why.** fetch rejects with a bare `fetch failed` (or `terminated` when a body read dies) and puts the reason on `cause`; oam 0.18.0 added a 10 s connect timeout and body/header timeouts that fail exactly this way. The error a tool returns now carries the cause's code and message, e.g. `fetch failed (UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error)`.
- **`NPMJS_MCP_RUNTIME=oam` with no usable oam names the fix for what it found.** An oam that is only too old gets `Run oam self-update`, one that would not run gets "check that it is an executable oam binary", a missing `OAM_BIN` gets "point OAM_BIN at an existing oam binary", and only when no oam was found at all does it say to install oam from https://oamjs.org -- except on linux-arm64 (or any non-x64 Linux), where oam publishes no build and the message says so. It used to print "Install or update from https://oamjs.org" in every case.
- **The launcher finds an oam installed to `OAM_INSTALL_DIR`.** oam's installer takes it as the install target, and the launcher's comments said it was honoured, but discovery never looked there, so an oam installed to a custom directory and not on `PATH` was never found. It is now searched first.
- **A child the launcher spawns from an oam host no longer inherits the host's permission flags through `NODE_OPTIONS`.** From 0.18.0 oam copies `--permission` / `--allow-*` into every child's `NODE_OPTIONS`. Node refuses to start on oam's `--allow-net` / `--allow-env` there (`--allow-net= is not allowed in NODE_OPTIONS`, exit 9), and a sandboxed oam folds an inherited `--allow-fs-read` in under its own grants (measured: `NODE_OPTIONS=--allow-fs-read=* oam --permission` reads a file `oam --permission` alone is refused), which would widen `NPMJS_MCP_SANDBOX=1` past its stated "filesystem and subprocess denied". The launcher now spawns with a copy of the environment whose `NODE_OPTIONS` has those tokens removed.

### Added
- **`scripts/build-binary.mjs` verifies the oam carrier against oam's signed `RELEASE-MANIFEST`, not an unsigned `SHA256SUMS`.** Before a cross-build downloads an oam binary it fetches `RELEASE-MANIFEST` and `RELEASE-MANIFEST.sig`, verifies the signature with `ssh-keygen -Y verify` against oam's release keys (vendored in `scripts/oam-release-keys/`, copied from oam's `release-keys/`), checks that the manifest is signed for the requested tag and that the signing key's range covers it, and takes the binary's SHA-256 from the signed manifest. A tag from before v0.18.0, which has no manifest, is accepted only when its `SHA256SUMS` matches the digest oam pins for it. Any failure stops the build; there is no skip. `OAM_VERSION` now defaults to the launcher's floor (`v0.18.0`) instead of `latest`, and must be a plain version. The script also says that the appended Windows artifact no longer carries the carrier's Authenticode signature (measured on the v0.18.0 x86_64 carrier: the carrier `Valid`, the artifact `NotSigned`). The script is not part of the npm release. Release tooling only; the server itself is unchanged.
- **`scripts/check-oam-floor.mjs`, ported from aws-mcp, guards the oam floor.** Its offline half runs in `npm test` (`src/oam-floor.test.ts`) and fails when the README, the launcher or its test quote a floor other than `OAM_MIN`; its online half runs from `release.sh` and stops a release whose floor is behind the latest oam release unless `NPMJS_MCP_ALLOW_STALE_OAM=1`. With no network it prints a warning and lets the release continue. `npm run check:oam-floor` runs both. Release tooling only; the server itself is unchanged.

## [0.16.5] -- 2026-10-06

### Security
- **The bundled MCP SDK moves from 1.30.0 to 1.32.1** (GHSA-6qxp-vccf-f47h, high: the SDK's OAuth client could send credentials to an authorization server chosen by the MCP server; this server does not import that client, but the bundled SDK version changes). esbuild bundles the SDK into `dist/index.js`, so this ships in the package; the dependency floor is now `^1.32.1`. Its `fast-uri`, also bundled through ajv, moves from 3.1.7 to 3.1.8 (GHSA-hrr3-gc8f-f4qj, moderate: inconsistent host case normalization via percent-encoded octets). Development-scope only, not in the bundle: `proxy-addr` 2.0.8 (GHSA-jqcg-44mw-7w3h, critical: IP spoofing via an IPv4-mapped IPv6 trust subnet) and `ip-address` 10.7.3 (GHSA-j6r3-76f7-8jcv and GHSA-h3mg-xc3c-68pw, moderate: cross-family subnet checks and an unbounded parse diagnostic). The `overrides` floors for `hono` and `@hono/node-server` move from `^4.12.25` / `^1.19.13` to `^4.13.7` / `^1.19.15`: the installed 4.13.7 / 1.19.17 were already clean, but the old floors still admitted vulnerable releases; neither is in the bundle. `npm audit` reports 0 vulnerabilities.

### Changed
- **The oam floor moves from 0.15.2 to 0.18.0, so the `npmjs-mcp` launcher no longer runs the server on an older oam.** This server is verified on one oam release at a time, and the floor keeps the launcher off anything older than that release. 0.18.0 is verified on the published aarch64-pc-windows-msvc binary, checksum matched against the release SHA256SUMS, through the launcher with `OAM_BIN` pointing at it: a full MCP handshake listing all 64 tools (the same 64 as on Node), live `npm_package` and `npm_health` calls for `express` answering as they do on Node, and the server process confirmed as that binary (`oam run .../dist/index.js` as the launcher's child; `process.versions.oam` reads 0.18.0). The opt-in sandbox the README documents was re-measured on it: with `NPMJS_MCP_SANDBOX=1 NPMJS_MCP_RUNTIME=oam` the launcher spawns `oam --permission --allow-net=registry.npmjs.org,api.npmjs.org,replicate.npmjs.com --allow-env=NPM_TOKEN,NPM_REGISTRY,NPM_REQUEST_TIMEOUT_MS,NPM_RETRY_BACKOFF_MS,DEBUG run`, `npm_health` still returns its download counts from api.npmjs.org, a `readFileSync` under `--permission` is refused with `ERR_ACCESS_DENIED`, a host left out of `--allow-net` is refused the same way, and a variable left out of `--allow-env` is absent from `process.env`. **If the launcher finds only an oam from 0.15.2 to 0.17.x, it now falls back to Node under the default `NPMJS_MCP_RUNTIME=auto`, and exits with an error under `NPMJS_MCP_RUNTIME=oam`** -- it says so on stderr, naming the version it found and the floor (measured with oam 0.17.0: `is oam 0.17.0, older than 0.18.0; using Node instead.`). On Node every tool answers the same; what is lost is `NPMJS_MCP_SANDBOX=1`, which needs a fresh oam at the floor, so under `auto` the server then runs without `--permission` and says so, and under `NPMJS_MCP_RUNTIME=oam` it does not start. A host on oam 0.15.2 to 0.17.x that launches the launcher with `oam run` now hands the server off to a newer oam or to Node instead of serving in its own process. A client that runs `oam run /path/to/npmjs-mcp/dist/index.js` directly bypasses the launcher and keeps the oam it names. Run `oam self-update`, or set `NPMJS_MCP_RUNTIME=node` to make the choice explicit.

### Fixed
- `release.sh` waits up to 600 s, not 300, for npm to serve a new version before the MCP Registry step, gives the post-publish `npx` smoke 60 attempts 10 s apart, not 30, and polls npm up to 120 times 5 s apart in its final check, not five times. On 2026-09-29 the @yawlabs/fetch-mcp 0.8.2 release spent 295 s of its 300 s gate waiting for npm to serve the new version, and `npx` needed 313 s, 24 of its 30 attempts, to install @yawlabs/lemonsqueezy-mcp 1.0.1. Release tooling only; the server itself is unchanged.
- `release.sh` runs every mcp-publisher call to the MCP Registry, each login and each publish attempt, under coreutils `timeout` (`MCP_PUBLISH_TIMEOUT_S`, default 90 s) where one (or Homebrew's `gtimeout`) is on PATH -- without one the call runs unbounded, and a warning says so -- because mcp-publisher waits for the registry's answer with no limit of its own and a registry that never answered would have hung the release. A publish attempt that gets no answer is retried on the same 30, 60 and 90 s clock as the registry's own 429-504: one the limit stopped, which used to hang the step, and one whose connection failed or dropped (the client's `error sending request` or `error reading response`), which used to fail it at once. A login the limit stopped says the registry did not answer; one that failed any other way says how to read mcp-publisher's output (a 401 is the registry refusing the token exchange; a 429, a 5xx or a connection error is the registry or the network) instead of naming token scopes, which never fail a login: the registry reads the org role at login and refuses only at publish. A publish refused with a 403 says what the io.github.YawLabs namespace takes: a YawLabs org Owner whose token can read org roles. Release tooling only; the server itself is unchanged.
- `scripts/update-manifests.mjs` escapes every value it writes into a Ruby string in the Homebrew formula (CodeQL js/incomplete-sanitization). The `desc` line escaped `"` but not `\`, so a description holding `\"` came out as `\\"` -- an escaped backslash and then a closing quote -- and it left `#{...}`, which Ruby interpolates inside double quotes, so such a description would have run as code when brew loaded the formula. A new `rubyString()` escapes the backslash first, then `"`, a `#` that starts `#{`, `#@` or `#$` (a plain `#` stays as written, so brew style sees no redundant escape), CR and LF, and is applied to desc, homepage, version, license, the asset URLs and hashes, and the command name. The formula is rendered by an exported `renderFormula()`, and the release side effects run only when the script is executed directly (compared by real path, so a junction or symlink still counts), so `src/update-manifests.test.ts` can import both. For the real package.json the generated formula and Scoop manifest are byte-identical to the old script's. Release tooling only; the server itself is unchanged.

## [0.16.4] -- 2026-09-29

### Documentation
- **The README's Add to Yaw MCP button now sits directly under the title, and the follow badge links to @YawLabs.** The one-click install button and its one-line caption moved up from further down the page, so they are the first thing under the name on npm and GitHub, and the X badge at the bottom points at [@YawLabs](https://x.com/YawLabs) instead of @TokenLimitNews. npm shows the README from the published package, which is why it takes a release to carry this there; the package's code is unchanged from 0.16.3.

## [0.16.3] -- 2026-09-14

### Fixed
- **`npm_check_auth` and `npm_publish_preflight` no longer tell you to set up an "automation token" or to run `npm login`.** Classic tokens, Automation tokens included, were revoked on 2025-12-09, and `npm login` replaces whatever token is in `~/.npmrc` with a 2FA-bound web session, so the next headless publish fails on an OTP challenge. Every publish hand-off now names a Granular Access Token with 2FA bypass, says so in its label, and notes that npm is targeting January 2027 to remove direct publish from bypass tokens too, so trusted publishing (OIDC) is the long-term path. The one-time `npm publish --access public --auth-type=web` hand-off is unchanged: it authenticates that single publish in a browser without writing a token.
- `release.sh` strips the CRLF that `jq` emits on Windows when it syncs `server.json`, so the bump commit no longer trips git's "CRLF will be replaced by LF" warning on every release.

### Changed
- Dev dependencies: `@modelcontextprotocol/sdk` 1.29.0 -> 1.30.0, `zod` 4.4.3 -> 4.6.5, `esbuild` 0.28.1 -> 0.28.2, `@types/node` 26.1.1 -> 26.5.1, `@biomejs/biome` 2.5.4 -> 2.5.13 (with `biome.json`'s `$schema` synced). `npm audit` is clean again: the SDK's transitive `fast-uri`, `hono`, `@hono/node-server`, `ip-address` and `qs` all moved past advisories. Of those only `fast-uri` (via `ajv`) is bundled into the published server; it goes from 3.1.2, inside the advised range, to 3.1.7.

## [0.16.2] -- 2026-09-14

### Fixed
- **A 422 now describes the registry call that failed, instead of three causes that mostly could not apply.** Every 422 used to list the same three causes whatever the tool -- a semver range matching no published version, a deprecation message over 1024 characters, and an account-level 2FA policy -- even though `npm_deprecate` rejects the first two locally with HTTP 400 before it writes, and the registry never answers 2FA with 422. Each write step now passes the call it made (22 calls, one per write), and the message says what that call sent, names only the npm rules documented for it, gives the npm 11 CLI equivalent with the package filled in, and ends with the registry's raw body. The hook tools name no CLI command, because `npm hook` was removed in npm 11. This withdraws the 0.15.3 note that a real 422 from `npm_deprecate` points at the account's 2FA policy.
- **401 and 403 now give 2FA advice that can still be followed.** They recommended classic Automation tokens, which npm revoked on 2025-12-09, and `npm login --auth-type=web`, which replaces the token in `~/.npmrc` with a 2FA-bound web session so the next headless write fails. An OTP challenge arrives as 401 and a 2FA-policy refusal as 403; the message says so and points at a Granular Access Token with 2FA bypass. For owner, access, team membership and grant, org membership and token changes -- which since 2026-07-31 need an interactive 2FA challenge even from a bypass token -- the message says no token can make the change and names the `npm` command a human runs. The same corrections reach the `npm_ops_playbook` token types, CLI fallback and publish steps, the `npm_verify_token` hint, the missing-token message and the README.

## [0.16.1] -- 2026-09-14

### Changed
- npm and MCP Registry listing metadata: bugs URL, core keywords, and server.json title/repository/websiteUrl.
- `release.sh` writes a `## [x.y.z]` changelog entry for every release -- promoting `[Unreleased]` when it has content, otherwise generating one from the commit subjects since the previous tag -- keeps the Keep-a-Changelog link references current, and takes the GitHub release notes from that entry, falling back to `git log` subjects only when the repo has no changelog at all. Before this, a release with nothing under `[Unreleased]` got no entry and a release page of raw commit subjects (0.16.0 below is backfilled and its release notes rewritten); the link references, which had stopped at 0.11.2, are extended through 0.16.0.
- package.json keywords: the core discoverability terms (claude-code, cursor, ai-agents, ai) now come before the topic-specific ones, so they survive GitHub's 20-topic cap when topics are synced from keywords.

### Documentation
- The README's configuration table now lists every variable the server reads: `NPM_REQUEST_TIMEOUT_MS`, `NPM_RETRY_BACKOFF_MS` and `DEBUG` were implemented but undocumented (#49, closes #41). Each default and fallback rule was measured against `src/api.ts` rather than copied: a write is never re-sent after a timeout, `Retry-After` overrides a zeroed backoff, an empty backoff counts as `0`, and `DEBUG` responds only to the exact values `npmjs-mcp` or `*`.
- The Runtime section's sandbox note now says what `NPMJS_MCP_SANDBOX=1` grants (the three registry hosts plus `NPM_REGISTRY`'s hostname; exactly the five variables the server reads) and denies (filesystem, subprocess), and keeps the measured reason it stays opt-in: an incomplete grant fails silently.

## [0.16.0] -- 2026-09-13

Release tooling and README only; no change to the published server's behavior.

### Changed
- `release.sh` waits for npm to actually serve the new version before publishing to the MCP Registry (#47). `npm publish` returns as soon as the registry accepts the tarball, but the version is not immediately readable from npm's CDN-backed read path, and the MCP Registry validates a publish by reading it -- so a registry step run straight after the publish could fail with `version '<x>' was not found (status: 404)` and cost a second run (ssh-mcp 0.15.3 and three consecutive aws-mcp releases did exactly that). The gate polls with `curl` rather than `npm view`, whose 5-minute metadata cache can outlast the condition it is waiting on, and requests the exact URL the registry's npm validator builds (`https://registry.npmjs.org/@yawlabs%2Fnpmjs-mcp/<version>`, scope slash percent-encoded), since a literal-slash URL can be a different CDN cache entry. It warns rather than fails on timeout so `mcp-publisher` still reports its own precise error; `SKIP_NPM_WAIT=1` bypasses it, `NPM_WAIT_TIMEOUT_S` retunes the 300s default, and it is skipped with a warning when `curl` is absent.

### Documentation
- README: the X follow badge moved from the top of the page to the bottom, so the description leads on npm and GitHub (#48).

## [0.15.4] -- 2026-09-13

### Fixed
- **The launcher always uses the newest oam, and the minimum is now the latest release, 0.15.2.** It used to take the FIRST oam binary it found and only then check its version, so a stale copy in an earlier location hid a current one: with oam 0.9.0 in `~/.oam/bin` and 0.15.2 on `PATH`, it ran 0.9.0. Every oam binary it can see is now asked for its version, and the newest at or above 0.15.2 wins; on a tie the installed copy keeps priority.
- **An oam host older than the floor no longer serves the server itself.** When a client ran `oam run bin/npmjs-mcp.mjs` with an old oam and discovery came up empty, the server ran on that old oam. An old host now hands off to the newest usable oam, or to Node on `PATH`, or exits with an error when there is neither. Every handoff from an oam host pipes stdio instead of inheriting it: an oam older than 0.9.0 treats `stdio: 'inherit'` as `'pipe'`, so an inherited handoff never completes the MCP handshake (measured on a real oam 0.8.2 host). The pipes, signal forwarding and exit mirror are connected only once the child has actually spawned, so a chosen oam that fails to launch (deleted or replaced after its version check) still falls back instead of taking the launcher down with the failed spawn's exit code.
- **A bad `OAM_BIN` is reported instead of silently ignored.** A path that does not exist, an oam below the floor, or a binary that will not run is always named on stderr, and discovery carries on instead of dropping straight to Node. Discovered binaries that lose to a newer one are not mentioned; they, and an `oam.cmd` / `oam.bat` shim, are named only when no usable oam is found.
- **`NPMJS_MCP_RUNTIME=node` now always means Node.** Launched under `oam run`, it hands off to Node on `PATH` rather than staying on oam. It still never applies `NPMJS_MCP_SANDBOX=1`.
- **A requested sandbox that cannot be applied is now said out loud.** `NPMJS_MCP_SANDBOX=1` still forces a freshly spawned oam, and under `auto` still falls back without `--permission` when no usable oam is found or the one found fails to launch — but that fallback now writes a note to stderr instead of dropping the sandbox silently. On an oam host at the floor the fallback serves in that process; below the floor it hands off to Node. `NPMJS_MCP_RUNTIME=oam` still makes it fatal. The `--permission` / `--allow-net` / `--allow-env` grants were re-verified with a real MCP handshake on oam 0.15.2.
- Each `oam --version` probe is bounded at 5s, so a wedged binary on `PATH` cannot hang the launch.

### Documentation
- The README's Runtime section no longer says oam's `--permission` sandbox is "deliberately not used" — `NPMJS_MCP_SANDBOX=1` has offered it since 0.15.0 — and the configuration table now lists `NPMJS_MCP_SANDBOX` and describes the 0.15.2 floor and newest-oam selection.

## [0.15.3] -- 2026-09-12

### Fixed
- **Launching the bin under oam no longer boots a second, nested oam.** A host that resolves this package's `bin` and runs `oam run bin/npmjs-mcp.mjs` — Yaw MCP does, and so does oam's sidecar regression matrix — got a launcher that discovered and spawned its own oam without asking what it was already running on, so one server cost two runtime boots (measured on Windows: `oam.exe` with a nested `oam.exe` + `conhost.exe` underneath it). When `process.versions.oam` clears the same 0.9.0 floor a discovered binary has to, the server is now imported into the running process — no discovery, no `oam --version` probe, no second oam. `OAM_BIN` is a discovery input, so it is not consulted on that path. Two cases still take the discovery path: a host oam below the floor, and `NPMJS_MCP_SANDBOX=1`, because `--permission` is a process-level flag only a freshly spawned oam can apply. That second case is not a guaranteed sandbox: when discovery cannot produce a runnable oam, `NPMJS_MCP_RUNTIME=oam` exits with an error, but the default `auto` falls back to the in-process server without `--permission`, exactly as before this release. Pair `NPMJS_MCP_SANDBOX=1` with `NPMJS_MCP_RUNTIME=oam` to make an unavailable sandbox fatal.
- The launcher's own header comment claimed a requested sandbox "still spawns" a fresh oam; it now describes the `auto` fallback above instead of overstating the guarantee.

### Documentation
- **The README no longer claims `npm_deprecate` validates message punctuation** (#45). That heuristic was removed in 0.10, but "Safety by default" still advertised it and the 422 troubleshooting entry led with "use an em-dash and no trailing period", sending users to rewrite punctuation instead of checking the real causes. It now describes the check that exists — the 1024-character message limit, enforced before sending — and the 422 entry names the actual causes, noting that a range matching no published version and an over-long message are both rejected with HTTP 400 before any write, so a real 422 from the tool points at the account's 2FA policy.

## [0.15.2] -- 2026-09-11

Listing metadata, lint and release tooling, and README only; no change to the published server's behavior. The `src/` hunks in this release are biome's safe fixes (#38) -- line wrapping, one import reorder in `api.test.ts`, and two redundant backtick escapes dropped from double-quoted strings that evaluate to the same value -- landed because no lint gate had run on `main` since the CI workflows were removed and `release.sh` let a crashed linter through.

### Changed
- **The npm listing describes what people search for** (#43). The `description` now leads with "npm MCP server" and names the tool families (package metadata, security audits, dependency trees, and the deprecate / dist-tag / owner write ops); the keywords grew from 10 to 20 terms, adding `npm-registry`, `mcp-server`, `agent`, `claude`, `claude-code`, `claude-desktop`, `cursor`, `windsurf`, `vscode` and `provenance`; and `homepage` points at the per-server page, https://yaw.sh/mcp-servers/npmjs-mcp/. Every claim in the description is README-backed, and release-volatile tool counts were left out on purpose.
- **`npm run lint` is a trustworthy gate on Windows ARM64** (#42). `lint` and `lint:fix` now route through `scripts/lint.mjs`, a passthrough everywhere except a host whose native biome binary cannot run -- some `@biomejs/cli-win32-arm64` releases crash instead of checking (measured: 2.5.4 exits 139 on every check-shaped run while 2.4.16 and 2.5.13 run correctly), so there it provisions the x64 build **of the same version** into `node_modules/.cache` and runs that under emulation. The exit code is biome's own. The version comes from `package-lock.json` (falling back to the installed package, and failing loudly when neither exists), not from `biome.json`'s `$schema`, which pins what the *config* validates against rather than what the repo installs -- an earlier draft read `$schema` and linted with 2.4.12 while the lockfile installed 2.5.4. `YAWLABS_BIOME_BIN` and `YAWLABS_BIOME_NATIVE` override the resolver.
- **`release.sh` stops on a crashed linter instead of publishing unlinted.** Step 1 used to treat exit 139 / 3221225477 as "Lint is UNVERIFIED" and let the release continue, on the stated grounds that CI would catch a regression -- but this repo has no CI (its workflows were removed in b2c256c and Actions is disabled), so nothing downstream ever did. A crash now fails the release and points at `SKIP_LINT=1` as the explicit last resort. The lint comments no longer blame npm's run-script wrapper (a plain node script through the same wrapper exits 0) or describe the crash as a permanent property of the architecture.
- **`release.sh` promotes `[Unreleased]` into the release's own changelog entry.** Ported from ctxlint: before the bump commit it renames the first `## [Unreleased]` heading to `## [<version>] <dash> <date>` when that section has content, stages `CHANGELOG.md` in the bump commit, and a backstop fails the release when the version has no entry while `[Unreleased]` still has content -- the exact signature of tagging without promoting, which is how seven entries across this fleet came to be backfilled. The dash is detected from the headings already in the file rather than hardcoded, so a promoted heading matches its neighbours. With nothing under `[Unreleased]` it warns and the release notes fall back to commit subjects, which is why this entry itself is backfilled.

### Documentation
- README: a "Follow @TokenLimitNews on X" badge joins the top badge row (#39).
- The 0.15.0 entry below was backfilled from its release range and verified against the shipped code; that version had gone out without one.

## [0.15.1] -- 2026-08-23

### Fixed
- **The launcher no longer dies with a raw stack trace when `spawn` fails.** Node throws synchronously rather than emitting `error` for some unexecutable targets — notably a `.cmd`/`.bat` on Windows — and the `error` listener is registered *after* the `spawn` call, so it could never observe that throw. Both failure modes now route through one handler.
- **Windows `PATH` discovery accepts `oam.exe` only**, instead of walking every `PATHEXT` entry and returning an `oam.cmd` Node cannot execute. A skipped shim is still **named** in the diagnostic, so an npm-style install no longer reports as "no oam binary was found".
- **A failing in-process fallback no longer escapes as an unhandled rejection.** `void runInProcess()` discarded the promise, replacing the launcher's own diagnostic with a raw stack trace.
- **Diagnostics that precede `process.exit` are written synchronously.** stderr is async for TTYs and pipes on Windows, so the exit could truncate them. They route through one helper that also handles short writes and macOS `EAGAIN` on a non-blocking piped stderr.
- Removed a literal backspace byte (`U+0008`) from the runtime-discovery comment, which made git treat the file as binary so its diff could not be reviewed.
- **An oam that cannot be *run* is no longer reported as an *outdated* one.** The version probe returns null for several distinct causes — not executable, wrong architecture, a shim Node refuses, deleted since the stat, unparseable `--version` output — and every one produced "older than oam 0.9.0 … run `oam self-update`", pointing at the single cause it definitely was not. The two cases now carry separate wording and remedies, and the outdated message reports the version actually detected.
- **Windows: the launcher no longer hard-kills the server on the first Ctrl-C.** There are no POSIX signals on Windows — `child.kill(sig)` ignores the name and calls `TerminateProcess`, an immediate hard kill (verified: a child with a `SIGTERM` handler never runs it and dies with `code=null`). The launcher forwarded anyway, on the stated assumption that this was a "no-op on Windows", so it aborted the graceful shutdown the console's own Ctrl-C had just started and skipped the server's `process.on("exit")` cleanup. The console already delivers the event to the whole process group, so on Windows the launcher now forwards nothing.
- **A wedged server no longer leaves the launcher hanging.** Forwarding was gated on `child.killed`, which records only that `kill()` was *called* — never that the child is gone — so every signal after the first was swallowed and there was no escape hatch. Escalation is now armed by a timer on the first signal: one press is enough, and a child still alive after a 2s grace window is killed. Using a timer rather than counting signals also stops the ordinary supervisor sequence (`SIGINT` then `SIGTERM` milliseconds apart) from being misread as impatience.
- **The test suite is bounded by `--test-timeout`, so a hang cannot wedge a release.** `node:test` has no default per-test timeout, so a test awaiting an event that never arrives runs forever -- and `npm test` runs unattended inside `release.sh`, which turns a wedged release rather than a failed one. 300000ms is deliberately generous (files measure ~7.5s worst case) and converts an infinite hang into a reported failure. Note the flag is per-FILE until Node 24, and requires Node >= 20.11.0.
- **`engines.node` now declares `>=20.11.0`**, matching what the test tooling actually requires (`--test-timeout` landed in Node 20.11.0). The previous `>=20` admitted 20.0-20.10, where the flag does not exist. README updated to match.


## [0.15.0] -- 2026-08-08

### Added
- **`NPMJS_MCP_SANDBOX=1` runs the server under oam's `--permission` sandbox**, superseding the "deliberately unused" note published in 0.14.0. That note stood because `--permission` denied network with no grant available to open it, so the server completed the MCP handshake and then failed every tool call; oam 0.8.3 added `--allow-net` / `--allow-env` and made it viable. Filesystem and subprocess stay denied outright — no `--allow-fs-read/write`, no `--allow-child-process` — which is the entire point: this server reads no files at runtime (its version is baked in at build time) and spawns nothing, so a dependency that suddenly wants either is stopped by the runtime rather than trusted. Meaningful for a process holding an `NPM_TOKEN`. The grants are oam **process-level** flags and are passed *before* the `run` subcommand; `oam run --permission …` is rejected outright ("unexpected argument '--permission' found"), so the argument ordering is load-bearing.
- **The sandbox is opt-in rather than default because a wrong grant list does not fail loudly.** Measured on oam 0.9.0 with `--allow-net=registry.npmjs.org` alone: `npm_downloads` failed outright, but `npm_health` returned HTTP 200 with `weeklyDownloads` null and *no error at all* — the download counts come from `api.npmjs.org`, a second host. A silently half-populated answer is worse than a refusal, so the shipped grant is derived from what the bundle actually reaches (`registry.npmjs.org`, `api.npmjs.org`, `replicate.npmjs.com`) rather than guessed, plus the parsed hostname of `NPM_REGISTRY` when a private registry is configured. The environment is the same hazard, worse: oam denies a non-granted variable by making it **absent** from `process.env` rather than throwing, so an under-granted `NPM_TOKEN` reads as "unauthenticated" instead of "denied". That list is exactly the set the bundle reads — `NPM_TOKEN`, `NPM_REGISTRY`, `NPM_REQUEST_TIMEOUT_MS`, `NPM_RETRY_BACKOFF_MS`, `DEBUG` — and has to be kept in step with it.
- **The test suite asserts `server.json` and `package.json` stay in sync** (#36), run as part of `npm test`. `server.json` is what the Official MCP Registry reads at publish time. It carries the version twice (top-level plus `packages[].version`) and `release.sh` syncs it separately from `package.json`, so an edit that updates one and not the other ships a desynced registry entry — visible to users, invisible to the release. Three assertions: top-level version parity, per-package version parity, and `package.json` `mcpName` equal to `server.json` `name`. That last one is a different drift mode — the registry keys the package on `name` while npm consumers read `mcpName`, so disagreement puts discovery and install on different identifiers. The `mcpName` check asserts both fields are non-empty first, so it cannot pass vacuously if a refactor drops both. Ported from tailscale-mcp, which was the only server that had the check when this landed. It had already earned its keep there: during tailscale-mcp's own 0.15.0 release a hand-pre-synced `server.json` at 0.15.0 disagreed with a `package.json` still at 0.14.0, and the suite aborted that run at `release.sh` step 2 — the fix being to let `release.sh` own the bump. Nothing was caught in this repo's own release.

### Changed
- **The oam path now requires oam 0.9.0 or newer.** It now probes `oam --version` once before deciding to spawn; below the floor, `auto` falls back to Node with a note on stderr and `NPMJS_MCP_RUNTIME=oam` is a hard error. Older oam ran `child_process.execFile` arguments through a **shell**, accepted `exec`'s `timeout` and ignored it, and truncated `spawnSync` at `maxBuffer` while reporting success. This server spawns nothing, so the floor is enforced for consistency with the rest of `@yawlabs/*-mcp` rather than because this launcher is exposed — which is why an older oam degrades rather than failing. Discovery itself stays stat-only; the probe is the launcher's first subprocess, measured at a 26 ms median (n=12, windows-arm64) against a launch that was going to spawn a process regardless, and paid once per MCP session. A pre-release suffix (`0.9.0-rc.1`) is truncated at the first non-numeric character so it compares as its base version.

## [0.14.1] -- 2026-08-07

### Fixed
- Corrected the benchmarking caveat published in 0.14.0. It attributed the earlier bad measurement to an on-access virus scanner rescanning build outputs on **every** exec, citing a 5.0x penalty (306 ms → 61 ms). That does not reproduce — the same interleaved comparison on a settled tree measures 1.03x. The original was taken while a concurrent session was rebuilding oam, so every exec hit different bytes. The guidance survives with the right reason: measure an **installed** oam, never one out of `target/`, because a build directory's contents change underneath a running benchmark. The performance figures in 0.14.0 were re-verified against an installed binary and are unchanged — node 167 ms vs oam 112 ms, **0.67x**.

## [0.14.0] -- 2026-08-07

### Added
- Cross-building standalone binaries via an oam carrier. `NPMJS_MCP_BINARY_RUNTIME=oam` builds through oam instead of Node SEA, and `NPMJS_MCP_BINARY_TARGET=<platform>-<arch>` cross-builds for another target from any host — SEA cannot, because it embeds the running `node` as its carrier. oam's embed format is a tail trailer (`[JS][u64 LE len][OAMEXEC\0]`), and appending to an executable's tail is tolerated identically by PE, ELF and Mach-O, so only the carrier is platform-specific. The carrier is fetched from the published oam release and verified against its `SHA256SUMS` entry; a mismatch or missing entry aborts. Verified: a linux-x64 cross build from windows-arm64 produces a genuine `ELF 64-bit LSB pie executable, x86-64` whose trailer length matches the bundle byte for byte.
- Runtime launcher at `bin/npmjs-mcp.mjs`: the published `npmjs-mcp` command now prefers the [oam](https://oamjs.org) runtime and falls back to Node. `NPMJS_MCP_RUNTIME` selects (`auto` / `oam` / `node`) and `OAM_BIN` overrides discovery. Both paths were verified against the full MCP surface — handshake, 64 tools, live registry call, and the destructive-op confirm gate — and behave identically, because the server is a pre-bundled ESM file using only `node:` builtins oam implements.
- `dev:oam` script: `oam run --check=warn src/index.ts` runs the TypeScript source with no build step, type-checking concurrently rather than blocking execution.

### Changed
- `bin` points at the launcher rather than `dist/index.js` directly. The fallback does **not** re-exec Node — npm has already started Node to run the launcher, so it is an in-process `import()` with no extra spawn or startup for users without oam.
- `.gitignore` now excludes `bin/*` rather than `bin/`, so the launcher can be re-included with a negation. A directory-level exclusion cannot be undone by a negation for a file inside it, which would have left the launcher untracked and absent from any fresh clone while still appearing to work locally.

### Notes
- **oam is faster than Node for this server; the launcher is not.** Windows-arm64, n=12 medians, spawn to first MCP `initialize`: `oam run dist/index.js` 116 ms (0.67x), `node dist/index.js` 172 ms, launcher 243 ms (1.41x). npm `bin` entries are Node scripts, so reaching oam through one pays Node's startup plus oam's — more than oam saves. Point an MCP host directly at `oam run <abs>/dist/index.js` for the fast path; the launcher is for `npx` convenience.
- Benchmarking caveat worth recording: an earlier revision of these notes claimed oam was a regression (~382 ms Node vs ~510 ms oam). That was measuring a virus scanner, not a runtime — the oam binary was being run out of a cargo `target/` directory, which the active AV rescanned on every exec. The identical bytes copied elsewhere and run once to absorb the scan started **5.0x faster** (306 ms → 61 ms, interleaved and reproducible). Never benchmark out of a build-output directory on Windows.
- oam's `--permission` sandbox is deliberately unused. Its own divergence notes record that it denies filesystem, environment **and network** access, and the only grants implemented are `--allow-fs-read/write`, `--allow-child-process`, `--allow-worker` and `--allow-addons`. With no network grant, enabling it produces a server that completes the MCP handshake and then fails every tool call — confirmed empirically before ruling it out.

## [0.13.0] -- 2026-08-07

A second full-pass review over `src/` plus the build and release tooling. The headline items are a silent org-role demotion, a retry policy that could re-apply writes, and a release script whose "verify" step could fail an already-successful release.

### Fixed
- `npm_org_member_set` no longer demotes an existing admin or owner when `role` is omitted. The registry membership spec defines `role` as *"defaults to `developer` if not given"* -- it does not preserve the current value, and the npm CLI never exposes that because it fills the same default itself (`lib/commands/org.js`: `role = role || 'developer'`). A bare `{ user }` body therefore silently demoted the member. The handler now reads the roster and re-sends the existing role explicitly, so "omit `role` to keep the current role" is finally true. If the roster read fails it refuses the write rather than risking the demotion.
- Write requests (`PUT`/`POST`/`DELETE` that mutate) are no longer retried after a network error or timeout. The registry may have applied the mutation and lost the response; retrying re-sent it with the same `_rev`, which came back 409 and read like a failure on an operation that had actually succeeded. Those requests now surface the ambiguity explicitly. Writes still retry on 429 and 503 -- the statuses that mean "I did not process this" -- but no longer on 502/504, which a gateway can return after the origin applied the change. Read-only audit `POST`s keep the full retry policy.
- A malformed JSON body on a 2xx is reported against its real status instead of being caught as a transport failure and retried -- that path re-sent a request the registry had already answered.
- `Retry-After` is clamped to 30s. An unbounded value parked a single tool call for minutes per attempt, an order of magnitude past the request timeout.
- `npm_undeprecate` retries once on a 409 `_rev` conflict, matching `npm_deprecate`. Both do the same read-modify-write against the same revision, so both race the same way.
- `npm_owner_add` matches existing maintainers case-insensitively (as `npm_owner_remove` already did). A packument entry whose case differed from the canonical `/-/user` record read as "not an owner" and appended a duplicate maintainer for the same person.
- `npm_dep_tree` memoization is depth-aware. A node first reached at the depth limit was recorded without expanding its children, and a later arrival at a shallower depth short-circuited on the "already seen" check -- leaving that subtree missing. Because it turned on fetch-latency ordering, the same query could return different trees on different runs.
- Handlers no longer assert `res.data!` on responses that can legitimately arrive empty. A 2xx with no body (which the client returns as `ok: true` with no `data`) produced a raw "Cannot read properties of undefined" at the MCP boundary; it now returns an actionable 502. Same fix applied to `packument.time`, `versionDoc.dist`, and the array-shaped org/trust responses.
- `npm_publish_preflight` no longer reports "2FA is enabled and token type cannot be verified" when the profile fetch failed -- a state it never established. That case gets its own summary naming the real uncertainty.
- Download and registry-stats handlers validate the `period` before interpolating it into the request path.
- `npm_types` distinguishes "no `@types` package exists" (a 404) from "the lookup failed", via a new `typesLookupReliable` field. Any non-404 failure previously reported a definitive "No TypeScript types available".
- `release.sh`: the post-publish npx smoke test ran as a bare subshell under `set -e`, so exhausting its retries terminated the script before the warn-only branch -- turning a slow registry into `[FAIL] Release failed` on an already-successful release. It now runs as an `if` condition.
- `src/index.ts` no longer relies on a top-level `await import()`. TLA cannot be emitted in the CJS format the single-binary build uses, and it only ever compiled because the `__VERSION__` define let esbuild eliminate that branch first -- making a build-breaking construct load-bearing on constant folding.
- The published bundle no longer carries a `sourceMappingURL` comment pointing at a file that was never shipped. The build now emits the sourcemap as `external`, keeping `dist/index.js.map` on disk for local debugging while leaving it out of the tarball -- shipping it instead would have taken the packed download from 225 kB to 583 kB on every `npx` cold start.

### Changed
- **Tool annotations:** `npm_owner_add`, `npm_team_create`, `npm_team_member_add`, and `npm_hook_add` now report `destructiveHint: false`. Per the MCP spec the hint means "may perform destructive updates", and these four only add. Previously a test invariant required `readOnlyHint` and `destructiveHint` to be strict opposites, which forced every write to claim destructiveness. **MCP hosts that gate confirmation prompts on `destructiveHint` will stop prompting for these four tools.** The invariant is now one-directional (read-only implies non-destructive), with explicit pins for both the additive set and the ten irreversible operations.
- `npm_check_auth` and `npm_publish_preflight` treat 2FA mode `auth-only` as non-blocking for publishing. That mode challenges login, not writes, so those accounts publish headlessly with any valid token -- they were previously reported as `canPublishHeadless: null` with an EOTP warning. `auth-and-writes` (and any unrecognized future mode) still gates.
- `npm_ops_playbook` no longer claims that period-and-capital deprecation messages trigger a 422. That heuristic was traced to a wildcard version range matching no published versions and removed from validation in v0.10; the playbook had kept propagating it to the agents it exists to advise. It now points at the 1024-character limit and the semver range instead.
- `npm_hook_update`'s description matches its schema: both `endpoint` and `secret` are required, and the call always rotates the secret because the registry PUT replaces the whole hook config.
- `release.sh` checks for a provenance attestation on every publish, not only in CI, and names the cause when one is absent.

### Documentation
- README: the `npm_audit_deep` example omitted the required `dependencies` field and passed the dependency as the project name, so it could not run as written. The publish row of the decision matrix pointed at a CI tag-push workflow that was removed in b2c256c.
- `scripts/build-binary.mjs` no longer suggests verifying with a `doctor --json` subcommand that does not exist, or citing a `BINARY_DISTRIBUTION.md` that is not in the repo.

## [0.12.2] -- 2026-07-21

### Added
- Cross-platform single-binary distribution pipeline: `scripts/build-binary.mjs` (esbuild + Node SEA), `scripts/stage-release-asset.mjs` (named release asset + sha256 sidecar), and `scripts/update-manifests.mjs` (Scoop bucket + Homebrew formula regeneration).
- `--version` / `-v` / `-V` short forms alongside the `version` subcommand, used by the release smoke test.

### Removed
- The GitHub Actions workflows and Dependabot config (#35). Releases now run from the workstation via `release.sh`. Note that `npm publish --provenance` requires CI OIDC, so releases cut this way carry no sigstore provenance attestation.

## [0.12.1] -- 2026-06-07

Hardening pass over the tool surface from a full-pass review: input validation on the write/bulk handlers, output-contract fixes, and test-suite robustness.

### Fixed
- `npm_dist_tag_set` pre-flights the packument and returns a 404 (with the published-version list) when the target version does not exist, instead of PUTting a tag at a nonexistent version. It was the only write handler that skipped the packument pre-flight.
- `npm_token_revoke` validates the token key (rejects empty/malformed) before the DELETE, so passing the token value instead of its UUID key no longer silently targets the wrong resource.
- `npm_team_grant` / `npm_team_revoke` validate the `package` field before building the request -- previously the only package-accepting handlers with no validation guard in the call path.
- `npm_downloads_bulk` and `npm_compare` validate every package name up front and return a clean 400 naming the offender, instead of throwing inside `encPkg` and surfacing a raw error at the MCP boundary.
- `npm_owner_remove` matches usernames case-insensitively; a caller passing `Bob` against a stored `bob` no longer gets a misleading 404.
- The packument GET-mutate-PUT flows (`npm_deprecate`, `npm_undeprecate`, `npm_owner_add`, `npm_owner_remove`) retry once on a 409 `_rev` conflict (CouchDB optimistic-concurrency), so a concurrent write no longer hard-fails a retryable conflict.
- `npm_unpublish_version` skips the tarball DELETE when the tarball origin does not match the configured registry origin, instead of misrouting the DELETE to the wrong host under proxy registries (Verdaccio/Nexus in proxy mode).
- `npm_check_auth` / `npm_publish_preflight` report a distinct `fetch-failed` 2FA state when the profile fetch fails, instead of rendering "2FA is enabled (unknown)" -- which implied confirmed 2FA when the real cause was a token lacking read on `/-/npm/v1/user`.
- `npm_provenance` rejects an empty/whitespace version with a 400 before the registry call.
- `npm_package_access` surfaces both endpoint errors when `/access` and `/collaborators` both fail, instead of reporting only the collaborators error and hiding the real root cause.
- `npm_health` stays well-defined for a partially-written packument (`dist-tags.latest` present but its version doc absent).
- `build.mjs` guards the `package.json` read with an actionable error instead of an unhandled exception.

### Changed
- `npm_recent_changes`: the `totalPackages` response field is renamed to `registryPackageCount`. It holds the registry-wide doc count (~3M from `replicate.npmjs.com`), not the per-call `changes.length`, and the old name read as if it were a per-call count. **Consumers reading `totalPackages` must update to `registryPackageCount`.**
- `npm_recent_changes`: the `idempotentHint` annotation is corrected to `false` -- it serves a live changes feed, so MCP clients must not cache or de-duplicate repeated calls.
- `npm_access_set`: `access: "private"` now maps to the registry wire value `"restricted"` rather than being passed through verbatim (the registry uses `public`/`restricted`).
- `npm_provenance`: predicate-type detection tightened from substring to prefix match, and the description reworded to make clear the tool **retrieves** attestations -- it does not cryptographically verify signatures, certificate chains, or Rekor entries.
- `npm_org_member_set` now requires `confirm: true`, matching `npm_org_member_remove`.
- `npm_compare` / `npm_health` carry the deprecation message string when a package is deprecated, instead of collapsing it to a boolean.
- `npm_trusted_publishers` tolerates a string-or-object `workflow_ref` / `ci_config_ref_uri`, surfacing the raw string instead of silently yielding `undefined`.

### Added
- `npm_tokens` surfaces each token's `type` and `automation` flag, so callers can distinguish automation tokens (which bypass 2FA) from granular/legacy ones -- the distinction the tool description already promised.
- `npm_check_auth` / `npm_publish_preflight` fire their independent auth reads (whoami / profile / tokens) concurrently rather than serially.

### Documentation
- Description fixes: `npm_deprecate` empty-message wording, enumerated download `period` values, consistent org-name `@`-prefix wording, `npm_dep_tree` depth semantics (depth counts the root), and named staleness constants in `npm_health`.
- ASCII-normalized the `missing _rev` error strings (were a mix of em-dash and `--`).

### Tests
- `mockFetchSequence` throws on over-run instead of silently replaying the last canned response, which had masked spurious extra-request regressions across the write suite. Tightened write/semver assertions, derived the total tool-count check from the per-module sums, and added an `npm_token_revoke` malformed-key negative test. 739 passing.
- Internal: `Packument` `dist-tags` / `maintainers` typed optional to match the defensive runtime guards.

## [0.12.0] -- 2026-06-04

### Fixed
- `errors.translateError` now covers HTTP 409 (version conflict, e.g. concurrent publish/deprecate racing the `_rev`) and 5xx (registry outage). Both statuses previously fell through to the raw passthrough, surfacing opaque `Raw: <body>` to callers. The 409 case names the re-run behavior (each write re-fetches the current `_rev`).
- `access` handlers tolerate `ok:true` with no data in collaborators/team responses. The `api.ts` empty-body short-circuit returns `ok:true` with no data on 2xx-with-no-content, so `res.data!.members` would have thrown on the next access. Mirrors the `res.data ?? {}` pattern already used in tokens, search, and `recent_changes`.
- `provenance` handler reads `res.data?.attestations ?? []` instead of `res.data!.attestations`. Same empty-body guard.
- `npm_verify_token` distinguishes "token valid, 2FA state unknown" (profile fetch failed) from "token valid, 2FA disabled". Previously the tool reported `enabled:false` on a 5xx from `/-/npm/v1/user`, telling the caller "no 2FA" when the truth was "we couldn't read it" -- the exact misleading signal this tool exists to prevent. The `unknown` shape includes a `warning` field naming the failed call and its HTTP status.

### Documentation
- `npm_team_delete` description calls out the cascade explicitly (team memberships removed, all package grants revoked) and points at `npm_team_packages` as the pre-check. Matches the wording already in `npm_org_member_remove`.
- `npm_compare` carries an inline comment above the per-package row assembly naming `auditReliable` as load-bearing. When `auditReliable: false`, `vulnerabilities` is `null`, not `0` -- a 5xx on the bulk audit endpoint must not silently report "clean" for every row. Test pinning this lives at `handlers.test.ts:1068-1122`.
- `npm_recent_changes.totalPackages` carries a comment clarifying that it is the registry-wide doc count from `replicate.npmjs.com` (the entire npm registry, ~3M), NOT the per-call `changes.length`. Field name reads as if it were a per-call count; the comment pins the semantic.

### Changed
- `search.npm_search` rejects empty/whitespace-only queries with a 400 before the registry round-trip. The registry returns `total: 0` on `text=` which silently masks caller bugs like `query: ""`. Error string names the expected input shape.
- `tsconfig.json` module + moduleResolution flipped from `Node16` to `NodeNext`. Forward-compat with the ESM-first posture already declared in `package.json` (`type: "module"`, `.js` extensions on imports). Build, typecheck, and full test suite (736/736) all pass under NodeNext.

## [0.11.15] -- 2026-06-02

Release tooling, README and tests only; no change to the published server's behavior.

### Fixed
- **`release.sh` refuses to push when origin already holds the release tag at a different commit.** `git push --follow-tags` does not reject a tag that already exists on the remote -- it silently skips it -- so the branch push would report success, origin's tag would stay at the old SHA, and the `gh release create` step would then publish a GitHub release linked to that stale commit while npm carried the new one (a rewound tag, or a parallel release racing this one). The guard queries `git ls-remote` for the tag and compares SHAs before pushing. Its first cut compared the peeled commit (`v<version>^{}`) against the tag *object* SHA that `ls-remote` reports for an annotated tag, which never match, so every resumed run against an already-pushed tag false-aborted; it now compares tag-object SHAs on both sides.

### Documentation
- The README's "Add to Yaw MCP" badge links to `https://yaw.sh/mcp/install`, which forwards the verbatim query to the `yaw://install` handler. GitHub's Markdown sanitizer strips `href` values whose scheme is not on its allowlist, so the `yaw://` link introduced in 0.11.14 rendered the image and dropped the link -- the click did nothing.
- The tag-drift comment in `release.sh` describes the real failure mode: the tag push runs *before* `npm publish`, and the hazard is a stale GitHub release, not a non-fast-forward rejection after the publish.

### Tests
- Seven new write-op cases in `writes.test.ts` (65 -> 72), pinning paths the write suite had not covered: `npm_deprecate` returns a 401 with token-setup guidance when `NPM_TOKEN` is unset, without touching the network; `npm_deprecate`, `npm_unpublish_package` and `npm_owner_add` return a 500 from the missing-`_rev` guard rather than reaching the write step; a 422 from `npm_deprecate`'s PUT and a 403 from `npm_unpublish_package`'s DELETE are translated (not only the preceding GET); and `npm_owner_add` translates a 404 from the `/-/user` resolve step for a nonexistent user before fetching the packument.

## [0.11.14] -- 2026-05-28

Release tooling and README only; no change to the published server's behavior.

### Changed
- **Publishing to the Official MCP Registry moved out of GitHub Actions and into `release.sh`**, as a new step 7 between the GitHub release and Verify. The step downloads `mcp-publisher` into `~/.local/bin` when it is missing (Linux, macOS and Git Bash on Windows), logs in with `MCP_REGISTRY_TOKEN` -- falling back to `gh auth token`, whose session carries the `read:org` claim the `io.github.YawLabs/*` namespace requires, so a working `gh` login needs no extra variable -- and publishes `server.json`. Downstream catalogs source from that registry, so this is what makes a new version visible to them.
- **`server.json`'s two version fields are synced to `package.json` on every run, not only when the bump happens.** The sync lived inside the bump's `else` branch, so a resumed run whose bump had already landed skipped it and `mcp-publisher` then tried to publish the previous version and got 400 "cannot publish duplicate version". The bump commit now stages `server.json` too, so it is never left dirty after a release. The file itself was brought forward to the current version in this release; earlier releases predated the sync and had let it drift.
- The post-publish smoke test moved from the deleted workflow into the Verify step (now step 8): `npx -y @yawlabs/npmjs-mcp@<version> --version` from a temp directory, retried 30 x 10s, warn-only.
- `release.sh` proceeds without the "Continue?" prompt when stdin is not a TTY, printing an info line instead. `read -p` under `set -euo pipefail` aborted every headless invocation, which had needed an `echo y |` workaround.
- `SKIP_LINT=1` turns every `npm run lint*` / `pnpm run lint*` into a no-op, as an escape hatch for a host whose lint runner is broken.

### Removed
- `.github/workflows/ci.yml`, `deprecate.yml` and `release.yml`. GitHub Actions is no longer in the release path; a release runs end to end from the workstation.

### Documentation
- README install snippets pin `@yawlabs/npmjs-mcp@latest`, so `npx` re-resolves against the registry on every spawn and each MCP session runs the newest published version instead of whatever is in the npx metadata cache.
- The mcp.hosting install badge is now "Add to Yaw MCP": a `yaw://install?...` deep link into Yaw Terminal's local protocol handler, which shows the command, args, env keys and source for confirmation before appending the server to `~/.yaw-mcp/config.json`. The accompanying sentence describes the local-install flow.

## [0.11.13] -- 2026-05-22

### Fixed
- `npm_deprecate` / `npm_undeprecate` now PUT to `/{pkg}/-rev/{_rev}` with couch metadata (`_attachments`, `_revisions`) stripped, matching the `npm_unpublish_version` flow. Previously the handlers PUT the whole packument back to `/{pkg}` without the rev segment -- the lone outlier across the write tools. The registry tolerated the echo, but the call shape was a silent regression risk if npm tightens optimistic-concurrency on the deprecate endpoint.
- `npm_publish_preflight` no longer reports `READY to publish` / `canPublishHeadless: true` when 2FA is disabled but the account holds only readonly tokens. The token-inventory check now runs regardless of 2FA state and adds a `Token capability fail` entry in the 2FA-off + zero-RW-tokens case.
- `api.ts` request loop no longer retries a successful 2xx with chunked transfer-encoding and an empty body. The empty body previously threw inside `res.json()` and was caught as a network error, triggering a redundant retry of a request the server already handled.
- `npm_types` validates the source package name up front so a malformed name returns a clean 400 instead of throwing inside `encPkg` during the parallel-fetch block.
- `hooks.validateHookTarget` intercepts bare `~` and `@` sigils with a message naming what is missing (`Hook target '~' is missing the username (use '~your-username')`, `Hook target '@' is missing the scope (use '@scope' or '@scope/pkg')`), instead of the post-classify composite (`Invalid hook target '~': Username is empty`).

### Documentation
- `registryDeleteAuth` carries a comment on the DELETE-with-body footgun used by `npm_team_revoke` and `npm_team_member_remove`. The npm registry tolerates the shape today but the request only works when no HTTP intermediary sits in the path -- corporate proxies, some CDNs, and certain service-mesh sidecars strip DELETE request bodies.
- `npm_dist_tag_set` comment matches the actual body shape. The prior wording (`wrapped as a JSON string body`) implied an extra JSON-wrap layer that wasn't in the code; the registry expects the version string passed through `registryPutAuth`'s `JSON.stringify` to land as `"1.2.3"` on the wire, which is what the existing code already does.

## [0.11.12] -- 2026-05-19

### Fixed
- `npm_compare` no longer silently reports `vulnerabilities: 0` for every compared package when the bulk `/security/advisories/bulk` POST fails. Each row now carries an `auditReliable: boolean` and reports `vulnerabilities: null` when audit didn't return — matches the signal we already surface in `npm_health`. Same class of bug as the `npm_health` audit-failure fix in 0.11.11.
- `npm_health` `assessment` now layers `AUDIT_UNKNOWN` between `VULNERABLE` and `STALE`. Previously the headline string fell through to `ACTIVE`/`MAINTENANCE` when audit was unreliable, even though `signals.auditReliable: false` was already exposed — callers reading only `.assessment` got a confident "fine" verdict on unverified vuln data. `DEPRECATED` still takes priority over `AUDIT_UNKNOWN`.
- `npm_dep_tree` resolve-failure path (no range match AND no `dist-tags.latest` to fall back on, added in 0.11.11) now gates the placeholder write on `failedPackages`, matching the fetch-failure path. Two parents referencing the same unresolvable dep via different ranges land exactly one failed-true entry instead of inflating `unresolvedCount`.

### Tests
- +6 cases (723 -> 729): `npm_compare` `auditReliable` true on successful audit / false with `vulnerabilities: null` on audit 5xx, `npm_health` assessment `AUDIT_UNKNOWN` on audit 5xx and on no-`latest` packages, `DEPRECATED` still wins over `AUDIT_UNKNOWN`, and `npm_dep_tree` resolve-failure dedup across two parents.

## [0.11.11] -- 2026-05-19

### Fixed
- `versionsSatisfying(versions, "1.2.3")` now matches the exact version. `parseSingleConstraint` previously returned `null` for bare `N.N.N` strings (leaning on a fast path in `maxSatisfying`), which left `versionsSatisfying` returning `[]` and silently broke `npm_deprecate(versionRange: "1.2.3")` -- the tool reported "No versions match range '1.2.3'" even when 1.2.3 was published. Bare exact versions now compile to the same range shape as `=N.N.N`.
- `npm_dep_tree` marks a dep `failed: true` when no version satisfies the requested range AND there is no `dist-tags.latest` to fall back on. Previously the unresolved node was emitted as a fake resolved entry whose `version` field held the range string and `dependencies` was `{}`, silently inflating `totalPackages` and hiding the failure from `unresolvedCount`.

### Added
- `npm_health` `signals.auditReliable` distinguishes "audit returned zero advisories" from "audit failed to return". A transient 5xx on `/security/advisories/bulk` (or a packument with no `dist-tags.latest` to audit) used to silently downgrade the assessment from `VULNERABLE` to `ACTIVE`/`MAINTENANCE` -- callers can now read the field to tell clean from missing. The headline `assessment` string still routes through `vulnerabilityCount`; consumers that care about audit reliability should read the signal explicitly.

### Changed
- `npm_compare` collapses N per-package audit POSTs into one batched POST to `/-/npm/v1/security/advisories/bulk` keyed by every package name. Per-package failures now route through `translateError` to match the error shape used by `npm_health` and the rest of the codebase; raw error passthrough is gone.

### Documentation
- `npm_unpublish_version` description spells out the dist-tag handling asymmetry: tags pointing at the unpublished version are removed; only `latest` is auto-reassigned (to the highest remaining stable version). Other tags like `next`/`beta` are left unset and must be reassigned explicitly with `npm_dist_tag_set`.

### Tests
- 25 new cases (698 -> 723) covering: bare-exact-version match in `versionsSatisfying` (plus prerelease exclusion), `npm_compare` one-POST batched audit + per-package vuln attribution + sibling survival on packument failure + `translateError` shape + `weeklyDownloads: null` on downloads failure, `npm_health` `auditReliable` true/false branches (including the no-`latest` case), `npm_dep_tree` resolve-failure failed-true marker, `npm_provenance` `+` build-metadata version encoding, debug logging Authorization redaction, `createLimiter` active-cap + FIFO ordering, `hooks.classifyHookTarget` bare unscoped name, `npm_types` legacy `typings` fallback + "no types available" recommendation, `npm_license_check` FETCH_ERROR vs UNKNOWN, `npm_trusted_publishers` GitLab + CircleCI claim parsing, `npm_package_access` partial result when one of `/access` or `/collaborators` fails, `npm_check_auth` `ifPublishFails` hand-off structure under 2FA, and `npm_publish_preflight` maintainer-access pass/fail branches.

## [0.11.9] -- 2026-05-16

### Changed
- Release process: `release.sh` now sources release notes from the `## [VERSION]` section of `CHANGELOG.md` when present, so the GitHub release page mirrors the project narrative (Fixed / Added / Changed / Documentation) instead of two raw commit subjects. Falls back to the prior git-log-derived bullets when no CHANGELOG entry exists for the version. No changes to the published npm package itself.

## [0.11.8] -- 2026-05-16

### Fixed
- `npm_verify_token` now honors `tfa.pending` -- enabled iff `tfa && !pending`. Previously the handler reported `enabled: true` while enrollment was still pending, while `npm_profile` and `npm_check_auth` (both fixed earlier) treated pending as disabled. Three tools reading the same token's 2FA state now agree.

### Added
- `npm_health` assessment gains a `VULNERABLE` state, layered between `DEPRECATED` and `STALE` so an active package with open CVEs is no longer reported as `ACTIVE`.
- Boot-time duplicate-tool-name guard. A rename refactor that lands a name collision now fails at startup with the offending name instead of being silently overridden by `server.tool()`.

### Changed
- `npm_license_check` matches SPDX identifiers case-insensitively (so `mit` and `MIT` resolve to the same entry). The original-case `allowed` list is still echoed back to the caller. The tool description now documents that SPDX expressions like `(MIT OR Apache-2.0)` require verbatim allow-list entries.

### Documentation
- `npm_deprecate` `versionRange` description warns that bare integers are x-ranges (e.g. `'0'` means `'0.x.x'`, not exact version 0). `'=1.2.3'` shown as the exact-version form.
- `compileRange` carries an inline note on the first-match prerelease-anchor heuristic and the range shapes that would require a fuller comparator parser.

## [0.11.7] -- 2026-05-15

Release workflow, registry metadata and README only; no change to the published server's behavior.

### Added
- **Every release is published to the Official MCP Registry.** A new `server.json` names the server `io.github.YawLabs/npmjs-mcp` with the npm package as its one stdio-transport package, `package.json` gains the matching `mcpName`, and `release.yml` gains four steps after the smoke test: install `mcp-publisher`, sync `server.json`'s version fields to the pushed tag, authenticate with GitHub OIDC, and publish. The `id-token: write` permission already granted for npm provenance covers the registry auth, so no `MCP_*` secret is involved.
- **`deprecate.yml`: `npm deprecate` runs in CI with the org `NPM_TOKEN`**, so deprecating a range no longer depends on a local WebAuthn session in `~/.npmrc`. It is `workflow_dispatch` with two inputs, the semver range and the message, passed to npm through env vars rather than interpolated into the script so an input cannot escape the argv. It shares `release.yml`'s `release-npm` concurrency group so a deprecate cannot collide with a publish, and its verify step retries `npm view` for up to ~3 minutes, because the public registry CDN can lag a deprecate write by 10-30s and the first run had printed every version as still active after the change had landed.

### Changed
- The release smoke test retries the actual `npx -y @yawlabs/npmjs-mcp@<version> --version` call (30 x 10s, a ~5 minute ceiling, typically under 30s) instead of gating on `npm view` and then running `npx` once. The two hit different CDN paths, so `npm view` could clear while `npx` still failed with `ETARGET` on a stale mirror. Mirrors aws-mcp and tailscale-mcp.

### Documentation
- The README's "Add to mcp.hosting" install link drops its `env=NPM_TOKEN` parameter, which the `/install` parser rejects as sensitive; the link now works as written.

## [0.11.6] — 2026-05-13

### Documentation
- README: tool count corrected from 63 to 64 (headline, "Why this one?" bullet, and section header all reflect the actual count from `tools.test.ts`).
- README: "Access & orgs" section was missing `npm_team_members` -- row added and the section count updated from 6 to 7.
- README: Requirements lifted from "Node.js 18+" to "Node.js 20+" to match `package.json` (`engines.node: ">=20"`) and the CI matrix (20 + 22 only).
- README: `npm_compare` example used `{ names: [...] }`; the actual schema is `{ packages: [...] }`. Copy-paste from the README would have failed Zod validation.

No code changes. Doc-only release so the npm page reflects the corrected README.

## [0.11.5] — 2026-05-13

### Fixed
- `npm_dep_tree` no longer double-counts a failed transitive when two parents reference it via different ranges. Previously the same packument was fetched twice in parallel, two warnings were pushed, two placeholder entries landed under different hintKeys, and `unresolvedCount` reported 2 for one underlying failure. The cache now stores the in-flight Promise so concurrent callers share a single round-trip, and a sibling `failedPackages` set gates the placeholder write to exactly one entry per failed name.
- The same change dedupes successful fetches. A shared transitive (e.g. `react`, `express`) referenced by multiple parents now triggers one network round-trip instead of N -- the cache used to populate only after the await, so concurrent callers all missed and all fired duplicate requests.

## [0.11.4] — 2026-05-13

### Fixed
- `npm_profile` `tfa.enabled` now mirrors `npm_check_auth` -- enabled iff `tfa && !pending`. Previously the two tools could disagree about the same token's 2FA state (npm_profile reported `enabled: true` while enrollment was still pending; npm_check_auth treated pending as disabled). Pending state preserved as an explicit field.
- `npm_dep_tree` failed transitive fetches now carry `failed: true` on their tree entry. `totalPackages` counts only resolved nodes; a new `unresolvedCount` surfaces failures separately. Previously failed entries were keyed by the requested range string and silently inflated `totalPackages`.
- `npm_unpublish_version` guards against the registry returning a packument with no `dist-tags` object before reassigning `latest`. The deletion loop above already tolerated it via `|| {}`; the assignment now mirrors that.
- `npm_hook_add` validates the hook target after classification. `~@scope/pkg`, `@.bad`, `bad\nname`, and similar shapes now reject upfront with an actionable 400 instead of being POSTed and opaquely rejected by the registry.

### Changed
- `npm_ops_playbook` publish guidance updated. The misleading `neverRunLocally: true` is gone; the playbook now describes both CI tag-push (preferred) and local `release.sh` as valid publish paths, since some YawLabs repos rely on the local flow.
- `versionsSatisfying(versions, range)` now exported from `api.ts`. Replaces `versionsMatchingRange(versions, range, maxSatisfying)` (removed from `errors.ts`), which re-parsed the range once per version. Same observable behavior at the MCP tool surface; cheaper for large packuments.
- `release.sh` Step 7 npm-view verify now retries up to 5 times with 5s spacing instead of a single 3s sleep, matching the CI smoke test pattern. Still warn-only on final failure.

### Security
- Dev dependencies: `fast-uri` 3.1.0 → 3.1.2 (fixes GHSA-q3j6-qgpj-74h6, GHSA-v39h-62p7-jpjc -- both high); `hono` 4.12.14 → 4.12.18 (fixes GHSA-69xw-7hcm-h432, GHSA-p77w-8qqv-26rm, GHSA-qp7p-654g-cw7p, GHSA-hm8q-7f3q-5f36 -- 3 medium + 1 low). Not reachable from the published bundle, but the SCA tooling was flagging them.

### Other
- `@biomejs/biome` 2.4.12 → 2.4.14 and `zod` patched via Dependabot.

## [0.11.3] — 2026-05-06

### Fixed
- `npm_user_packages` validates the username before building the request, so a malformed one returns an actionable 400 instead of an opaque registry 404. It was the last handler interpolating a username with a bare `encodeURIComponent`; it now goes through `validateUsername` and the validating `encUser` encoder like the rest.
- `release.sh` creates annotated tags (`git tag -a`) and pushes with `--follow-tags`. `--follow-tags` silently ignores lightweight tags, so the release commit would have landed on origin with the tag never pushed and no CI release ever fired; `--follow-tags` also replaces `--tags`, which pushed every local tag, stray experimental ones included. Caught by review before any release was affected.
- `release.sh`'s already-published check queries `@yawlabs/npmjs-mcp@<version>` rather than the package's `latest` dist-tag, which answered with whichever version was newest on the registry -- an out-of-band higher version would have made the script try to re-publish the current one and fail with "cannot publish over previously published version".
- `release.sh` resolves the previous tag with `git describe --tags --abbrev=0 v<version>^` instead of grepping the sorted tag list, which returned a misleading neighbour when the current tag was missing; a missing tag now fails closed to "Initial release".
- `release.yml`'s `concurrency` group is keyed on the workflow name. The first cut keyed it on `github.ref`, which is `refs/tags/vX.Y.Z` for a tag push and therefore different per tag, so two tags pushed back to back got separate groups of size one and did not serialize -- defeating the block's purpose. All release runs now queue on one group.

### Changed
- **Node 18 is no longer supported**: `engines.node` is `>=20` (Node 18 reached end of life on 2025-04-30), the CI matrix is Node 20 and 22, and `build.mjs` targets `node20` so esbuild stops down-levelling syntax for a runtime that is not shipped to.
- `--version` accepts the short forms `-v` and `-V` alongside the bare `version` subcommand, for parity with most CLIs.
- `release.yml` delegates lint, build and test to `ci.yml` through `workflow_call` instead of carrying its own copies, so the CI matrix (2 Node versions x 2 operating systems) also gates every tag push and there is one source of truth for it. `ci.yml` drops its separate build step: `npm test` already runs the build, so it compiled twice per job for no extra signal.
- `release.sh` prints ASCII status glyphs (`[ok]`, `[!]`, `[x]`, `[FAIL]`) and `--` in place of the check marks and em-dashes, which Windows ConPTY mangles into mojibake when the output is captured or pasted.

## [0.11.2] — 2026-05-04

### Fixed
- `highestVersion` (used by `npm_unpublish_version` to recompute `dist-tags.latest` after removing the version `latest` pointed at) no longer treats prereleases as candidates. Previously the unanchored regex matched `1.0.0-beta.1` as `[1,0,0]` and returned the prerelease string. Now prereleases are excluded; if no stable version remains, `latest` is left unset rather than pointing at a prerelease.
- `maxSatisfying` prerelease anchoring tightened to match npm semver: a range like `^1.0.0-beta` now only allows prereleases of `1.0.0`, not arbitrary prereleases such as `1.5.0-alpha.1`.
- `npm_publish_preflight` now emits a `warn` check (instead of silently dropping the entry) when the packument fetch returns a status other than 200 or 404.
- `npm_versions` filters out versions missing a `pkg.time[v]` entry before sorting (matches the defensive pattern already used by `npm_release_frequency`). The `total` field still reports the raw published-version count so the meaning doesn't shift.

### Changed
- `npm_hook_add` and `npm_hook_update` now reject `http://` endpoints at the schema layer. HMAC integrity does not protect payload confidentiality, and webhook events leak package metadata over plain HTTP.
- `npm_unpublish_version` response now includes a `complete: boolean` field. When the packument PUT succeeds but the tarball DELETE fails the version is unreachable via the listing but the tarball file remains fetchable at the CDN URL until the registry GCs it -- callers can detect this without parsing `tarballWarning`.
- `Packument` type consolidated -- `_rev`, `_revisions`, and `_attachments` moved from a duplicate definition in `writes.ts` onto the canonical type in `types.ts` as optional fields.

## [0.11.1] — 2026-04-24

### Fixed
- `maxSatisfying` no longer leaks prereleases into hyphen ranges. The prerelease filter used to check `sub.includes("-")`, which matched the hyphen-range separator (`1.0.0 - 2.0.0`) and let `2.0.0-beta.1` through. Replaced with a prerelease-tag regex (`/\d+\.\d+\.\d+-/`) that only matches a dash attached to a version.
- `npm_downloads_bulk` now returns a 400 with an actionable message when any scoped package is passed. The downloads bulk endpoint silently 404s on scoped names; previously that surfaced as a confusing "Not found".
- `npm_org_member_set` no longer echoes `role: undefined` in the response when the caller omitted `role`. The field is now simply absent, matching the documented "omit role to keep existing role" semantics.

### Changed
- Identifier validation extended to the four remaining orgs.ts read-only tools (`npm_org_members`, `npm_org_packages`, `npm_org_teams`, `npm_team_packages`). Malformed `org`/`team` now returns a 400 client-side instead of hitting the registry and producing an opaque 404. Matches the pattern already used by `npm_team_members`.
- Dist-tag names are now validated before `npm_dist_tag_set` / `npm_dist_tag_remove` build the URL. Empty or malformed tags return a 400 immediately (new `validateTag` / `encTag` helpers).

## [0.11.0] — 2026-04-20

### Changed
- Dev dependencies upgraded: Biome 1.9.4 → 2.4.12, TypeScript 5.9.3 → 6.0.3, Zod 3.25.76 → 4.3.6, @types/node 22 → 25. Biome config migrated to v2 schema (`organizeImports` moved under `assist.actions.source`, `files.ignore` → `files.includes`). `tsconfig.json` now sets `types: ["node"]` explicitly (TS 6 no longer auto-includes ambient node types). `z.record()` calls updated to the Zod 4 two-argument form.
- Upgraded CI actions: `actions/checkout@v4` → `v6`, `actions/setup-node@v4` → `v6`.
- Dependabot config restricted to minor/patch grouping so future major dev-dep bumps arrive as individual PRs.

### Fixed
- Release workflow's post-publish smoke test now runs `npx` from `runner.temp` instead of the checkout root, avoiding a false negative where npx resolved the repo's own `bin` entry instead of installing the published tarball.
- Windows CI parity: added `.gitattributes` to force LF line endings so Biome's format check passes identically on Ubuntu and Windows, and switched the `test` script to an explicit file list (PowerShell doesn't expand `dist/**/*.test.js` and Node <22's `--test` doesn't glob either).

## [0.10.0] — 2026-04-20

### Added
- Alternate registry support via `NPM_REGISTRY` env var (defaults to `https://registry.npmjs.org`).
- Per-request timeout via `NPM_REQUEST_TIMEOUT_MS` (default 30000).
- Automatic retry with exponential backoff on 429/502/503/504 and network errors (up to 2 retries, honors `Retry-After`).
- Opt-in request tracing via `DEBUG=npmjs-mcp` (emits one-line method/URL/status/elapsed traces to stderr; tokens never logged).
- Identifier validators for scopes, usernames, and team names — malformed input now returns an actionable 400 instead of an opaque 404.
- `confirm: true` gates on `npm_token_revoke`, `npm_team_delete`, and `npm_org_member_remove` (matching the existing gates on the unpublish tools).
- Hook responses now recursively strip any `secret` fields before returning, so HMAC secrets can never leak into tool output.
- Windows added to the CI matrix (now running Ubuntu + Windows × Node 18/20/22).
- Post-publish smoke test in the release workflow — installs the freshly published tarball and verifies `--version`.
- Provenance attestation check in `release.sh` step 7.
- `CHANGELOG.md` (this file).
- `.github/dependabot.yml` for weekly npm + GitHub Actions updates.

### Changed
- **BREAKING**: Removed the `force` parameter from `npm_deprecate`. The period-then-capital message-format check it was bypassing was removed in this release (see below), so the escape hatch no longer serves a purpose.
- `validateDeprecationMessage` no longer flags the "period + space + capital letter" pattern. The single 422 that originally motivated the check was later diagnosed (issue #2) as a wildcard-version/range mismatch, not a message-format issue. The pattern check produced too many false positives.
- `parseTeamTarget` now returns a discriminated union `{scope, team} | {error}` and validates each half against the identifier rules before returning.

### Security
- All registry URL components (scopes, teams, usernames) flow through validating encoders that reject CRLF, path-traversal, and empty idents before building request URLs.

## [0.9.0] — 2026-04-19

### Added
- Reddit-ready README with mcp.hosting install button and shields.io badges.

## [0.8.0] — 2026-04-18

### Added
- Expanded test coverage for semver resolution, input validation, `dep_tree`, and `recent_changes`.

### Changed
- Release workflow: lint/build/test now surface as discrete GitHub Actions steps for clearer failure attribution.

### Fixed
- Provenance output encoding for sigstore attestation payloads.
- Package name validation applied consistently across tool boundaries.
- Error translation now routed through a single path so 401/403/404/422 messages stay consistent.

## [0.7.0] — 2026-04-17

### Added
- Expanded write and hook tool surface.

### Fixed
- `npm_unpublish_version` packument-mutation flow (dist-tag cleanup, `_rev` handling, tarball DELETE).
- `npm_owner_add` / `npm_owner_remove` write paths.

## [0.6.0] — 2026-04-16

### Added
- Write-op tools: `npm_deprecate`, `npm_undeprecate`, `npm_unpublish_version`, `npm_unpublish_package`, `npm_dist_tag_set`, `npm_dist_tag_remove`, `npm_owner_add`, `npm_owner_remove`, `npm_team_*`, `npm_org_member_*`, `npm_token_revoke`.
- `npm_verify_token` and `npm_ops_playbook` diagnostic tools.
- Error translator that turns opaque 401/403/404/422 registry responses into actionable messages with remediation hints.

_Closes #1._

## [0.5.0]

### Changed
- Consolidated shared types; extracted the concurrency limiter into a reusable helper.
- Improved semver range resolution (hyphen ranges, compound comparators, `||` unions).

### Fixed
- README accuracy.

## [0.4.0]

### Added
- New read-side tools expanding npm registry coverage.

### Fixed
- Bug fixes across existing tools.
- Removed endpoints that had been silently deprecated upstream.

## [0.3.0]

### Added
- Handler-level tests covering all tool surfaces.

### Fixed
- Remaining review issues from 0.2.0.

## [0.2.0]

### Added
- 13 authenticated tools spanning auth, orgs, access, provenance, hooks, and publish preflight.
- `LICENSE` and full `README.md`.

### Fixed
- Null guards, input validation, and `dep_tree` concurrency bounds flagged during review.

## [0.1.0]

### Added
- Initial release — 22 tools for npm registry intelligence (read-side).
- Tool definition tests.

[Unreleased]: https://github.com/YawLabs/npmjs-mcp/compare/v0.18.0...HEAD
[0.18.0]: https://github.com/YawLabs/npmjs-mcp/compare/v0.17.9...v0.18.0
[0.17.9]: https://github.com/YawLabs/npmjs-mcp/compare/v0.17.8...v0.17.9
[0.17.8]: https://github.com/YawLabs/npmjs-mcp/compare/v0.17.7...v0.17.8
[0.17.7]: https://github.com/YawLabs/npmjs-mcp/compare/v0.17.6...v0.17.7
[0.17.6]: https://github.com/YawLabs/npmjs-mcp/compare/v0.17.5...v0.17.6
[0.17.5]: https://github.com/YawLabs/npmjs-mcp/compare/v0.17.4...v0.17.5
[0.17.4]: https://github.com/YawLabs/npmjs-mcp/compare/v0.17.3...v0.17.4
[0.17.3]: https://github.com/YawLabs/npmjs-mcp/compare/v0.17.2...v0.17.3
[0.17.2]: https://github.com/YawLabs/npmjs-mcp/compare/v0.17.1...v0.17.2
[0.17.1]: https://github.com/YawLabs/npmjs-mcp/compare/v0.17.0...v0.17.1
[0.17.0]: https://github.com/YawLabs/npmjs-mcp/compare/v0.16.5...v0.17.0
[0.16.5]: https://github.com/YawLabs/npmjs-mcp/compare/v0.16.4...v0.16.5
[0.16.4]: https://github.com/YawLabs/npmjs-mcp/compare/v0.16.3...v0.16.4
[0.16.3]: https://github.com/YawLabs/npmjs-mcp/compare/v0.16.2...v0.16.3
[0.16.2]: https://github.com/YawLabs/npmjs-mcp/compare/v0.16.1...v0.16.2
[0.16.1]: https://github.com/YawLabs/npmjs-mcp/compare/v0.16.0...v0.16.1
[0.16.0]: https://github.com/YawLabs/npmjs-mcp/compare/v0.15.4...v0.16.0
[0.15.4]: https://github.com/YawLabs/npmjs-mcp/compare/v0.15.3...v0.15.4
[0.15.3]: https://github.com/YawLabs/npmjs-mcp/compare/v0.15.2...v0.15.3
[0.15.2]: https://github.com/YawLabs/npmjs-mcp/compare/v0.15.1...v0.15.2
[0.15.1]: https://github.com/YawLabs/npmjs-mcp/compare/v0.15.0...v0.15.1
[0.15.0]: https://github.com/YawLabs/npmjs-mcp/compare/v0.14.1...v0.15.0
[0.14.1]: https://github.com/YawLabs/npmjs-mcp/compare/v0.14.0...v0.14.1
[0.14.0]: https://github.com/YawLabs/npmjs-mcp/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/YawLabs/npmjs-mcp/compare/v0.12.2...v0.13.0
[0.12.2]: https://github.com/YawLabs/npmjs-mcp/compare/v0.12.1...v0.12.2
[0.12.1]: https://github.com/YawLabs/npmjs-mcp/compare/v0.12.0...v0.12.1
[0.12.0]: https://github.com/YawLabs/npmjs-mcp/compare/v0.11.15...v0.12.0
[0.11.15]: https://github.com/YawLabs/npmjs-mcp/compare/v0.11.14...v0.11.15
[0.11.14]: https://github.com/YawLabs/npmjs-mcp/compare/v0.11.13...v0.11.14
[0.11.13]: https://github.com/YawLabs/npmjs-mcp/compare/v0.11.12...v0.11.13
[0.11.12]: https://github.com/YawLabs/npmjs-mcp/compare/v0.11.11...v0.11.12
[0.11.11]: https://github.com/YawLabs/npmjs-mcp/compare/v0.11.9...v0.11.11
[0.11.9]: https://github.com/YawLabs/npmjs-mcp/compare/v0.11.8...v0.11.9
[0.11.8]: https://github.com/YawLabs/npmjs-mcp/compare/v0.11.7...v0.11.8
[0.11.7]: https://github.com/YawLabs/npmjs-mcp/compare/v0.11.6...v0.11.7
[0.11.6]: https://github.com/YawLabs/npmjs-mcp/compare/v0.11.5...v0.11.6
[0.11.5]: https://github.com/YawLabs/npmjs-mcp/compare/v0.11.4...v0.11.5
[0.11.4]: https://github.com/YawLabs/npmjs-mcp/compare/v0.11.3...v0.11.4
[0.11.3]: https://github.com/YawLabs/npmjs-mcp/compare/v0.11.2...v0.11.3
[0.11.2]: https://github.com/YawLabs/npmjs-mcp/compare/v0.11.1...v0.11.2
[0.11.1]: https://github.com/YawLabs/npmjs-mcp/compare/v0.11.0...v0.11.1
[0.11.0]: https://github.com/YawLabs/npmjs-mcp/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/YawLabs/npmjs-mcp/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/YawLabs/npmjs-mcp/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/YawLabs/npmjs-mcp/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/YawLabs/npmjs-mcp/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/YawLabs/npmjs-mcp/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/YawLabs/npmjs-mcp/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/YawLabs/npmjs-mcp/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/YawLabs/npmjs-mcp/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/YawLabs/npmjs-mcp/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/YawLabs/npmjs-mcp/releases/tag/v0.1.0
