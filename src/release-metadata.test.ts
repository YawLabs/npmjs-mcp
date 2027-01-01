import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// Resolve via import.meta.url so this works regardless of process.cwd(). The
// file lives one level below the repo root in both layouts -- src/ under vitest,
// dist/ for the compiled node:test run -- so the same hop reaches the root.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// The source of one top-level function in release.sh, from its `name() {`
// line to the closing `}` at column 0, so a test can run that function alone
// in bash without running the release itself.
function bashFunction(script: string, name: string): string {
  const start = script.indexOf(`\n${name}() {\n`);
  assert.ok(start >= 0, `release.sh: no top-level ${name}() found`);
  const end = script.indexOf("\n}\n", start + 1);
  assert.ok(end > start, `release.sh: ${name}() has no closing brace at column 0`);
  return script.slice(start + 1, end + 2);
}

// Behavioural tests run release.sh's functions in bash. On Windows that is
// Git Bash when it is first on PATH; with no working bash they are skipped.
const bashWorks = (() => {
  const r = spawnSync("bash", ["-c", "echo ok"], { encoding: "utf8", timeout: 30_000 });
  return r.status === 0 && r.stdout.trim() === "ok";
})();
const noBash = bashWorks ? false : "no working bash on PATH";

// Runs `script` in bash with `args` as $1..$n and `env` added to the
// environment. A value that must arrive byte for byte -- a token with a
// trailing CR -- goes through `env`: MSYS bash on Windows parses its own
// command line and drops a trailing CR from an argument, and an environment
// variable keeps it.
function runBash(script: string, args: string[] = [], env: Record<string, string> = {}, cwd?: string) {
  return spawnSync("bash", ["-c", script, "bash", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 60_000,
  });
}

function readJson(rel: string): Record<string, unknown> {
  return JSON.parse(readFileSync(resolve(repoRoot, rel), "utf-8")) as Record<string, unknown>;
}

describe("release metadata", () => {
  // server.json is what the Official MCP Registry reads at publish time. It
  // carries the version twice (top-level + packages[].version) and release.sh
  // bumps it separately from package.json. Without this, an edit that updates
  // one but not the other ships a desynced registry entry -- and the failure
  // only surfaces to users, never to the release.
  //
  // Ported from tailscale-mcp, which was the only server that had it. It earned
  // its keep immediately: it caught a version skew during the 0.15.0 release
  // that every other repo would have published silently.
  it("server.json top-level version matches package.json", () => {
    const pkg = readJson("package.json");
    const server = readJson("server.json");
    assert.equal(
      server.version,
      pkg.version,
      `server.json version (${String(server.version)}) must match package.json version (${String(pkg.version)})`,
    );
  });

  it("server.json packages[].version all match package.json", () => {
    const pkg = readJson("package.json");
    const server = readJson("server.json");
    const packages = server.packages as Array<{ version: string; identifier?: string }> | undefined;
    assert.ok(Array.isArray(packages) && packages.length > 0, "server.json must declare at least one package");
    for (const entry of packages ?? []) {
      assert.equal(
        entry.version,
        pkg.version,
        `server.json packages entry (${entry.identifier ?? "<unnamed>"}) version (${entry.version}) must match package.json version (${String(pkg.version)})`,
      );
    }
  });

  it("mcpName in package.json matches server.json name", () => {
    // A different drift mode: the registry keys the package by `name`, the npm
    // consumer reads `mcpName`. Disagreement puts discovery and install on
    // different identifiers.
    const pkg = readJson("package.json");
    const server = readJson("server.json");
    // Both must be present, or the equality below passes vacuously when a
    // refactor drops both fields.
    assert.ok(
      typeof pkg.mcpName === "string" && (pkg.mcpName as string).length > 0,
      "package.json must declare a non-empty `mcpName`",
    );
    assert.ok(
      typeof server.name === "string" && (server.name as string).length > 0,
      "server.json must declare a non-empty `name`",
    );
    assert.equal(pkg.mcpName, server.name, "package.json mcpName must equal server.json name");
  });
});

describe("release.sh MCP Registry calls", () => {
  const releaseSh = readFileSync(resolve(repoRoot, "release.sh"), "utf-8");

  // mcp-publisher waits for the registry's answer with no limit of its own, so
  // release.sh runs each call to it -- every login and every publish attempt --
  // through mcp_bounded, its time limit. A call added or edited without it
  // would hang the release on a registry that never answers.
  it("runs every mcp-publisher login and publish through mcp_bounded", () => {
    const calls = releaseSh
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#") && /"\$MP" (login|publish)\b/.test(line));
    assert.ok(
      calls.filter((line) => line.includes('"$MP" login')).length >= 2,
      "release.sh: fewer than two mcp-publisher logins found -- has the call shape changed?",
    );
    assert.ok(
      calls.some((line) => line.includes('"$MP" publish')),
      "release.sh: no mcp-publisher publish found -- has the call shape changed?",
    );
    for (const line of calls) {
      assert.match(
        line,
        /mcp_bounded "\$MP" (login|publish)\b/,
        `release.sh runs mcp-publisher without its time limit: ${line.trim()}`,
      );
    }
  });

  // A first login the limit stopped is the registry not answering, not a bad
  // token: mcp_login_fail says so, where a bare fail would blame the token.
  it("fails a first login through mcp_login_fail", () => {
    assert.match(releaseSh, /^mcp_login_fail\(\) \{$/m);
    assert.match(releaseSh, /mcp_login_fail "mcp-publisher login failed/);
    assert.doesNotMatch(releaseSh, /\bfail "mcp-publisher login failed/);
    // The registry decides the namespace grant at login but refuses only at
    // publish, so a login failure that names a token scope blames something
    // that cannot cause it.
    assert.doesNotMatch(releaseSh, /mcp_login_fail "[^"]*read:org/);
  });

  // A proxy's refusal is matched right after the quoted URL, so a reason
  // phrase with a colon counts and a server's bytes echoed inside Go's quotes
  // do not; and a publish refused with a 403 gets its note, from a flag taken
  // before the publish log is removed.
  it("matches a proxy's refusal after the URL, and notes a 403 on publish", () => {
    assert.ok(releaseSh.includes('error sending request: [A-Z][a-z]+ "[^"]*": ('), "anchored proxy pattern");
    assert.match(releaseSh, /MCP_REFUSED_NAMESPACE=true; fi\n\s*rm -f "\$MCP_PUBLISH_LOG"/);
    assert.ok(releaseSh.includes("A 403 on publish is the registry refusing the io.github.YawLabs namespace"));
  });

  // The first mcp_bounded call sets the limit up; a flag inherited from the
  // environment must not stand in for that.
  it("sets the time limit up itself, whatever the environment carries", () => {
    assert.match(releaseSh, /^MCP_TIMEOUT_READY=""$/m);
  });

  it("the MCP Registry token must be a classic PAT, checked in pre-flight and again at step 7", () => {
    // aws-mcp v2.7.6: `gh auth token` gave a gho_ token, the registry answered
    // 401 "This type of token is not accepted" -- after npm and the GitHub
    // release. The interactive device-flow login cannot publish an org
    // namespace (403), so a classic PAT in MCP_REGISTRY_TOKEN is the one
    // supported route.
    const preflight = releaseSh.indexOf("if [ -f server.json ]; then\n  resolve_registry_auth\n");
    assert.ok(preflight >= 0, "pre-flight no longer resolves the registry credential");
    assert.ok(releaseSh.indexOf("resolve_registry_auth() {") < preflight, "called before it is defined");
    assert.ok(preflight < releaseSh.indexOf('step 1 "Lint"'), "resolved after step 1");
    assert.match(releaseSh, /if ! registry_token_accepted "\$MCP_REGISTRY_LOGIN_TOKEN"; then/);
    assert.match(releaseSh, /^ {2}\[\[ "\$1" =~ \^ghp_\[A-Za-z0-9\]\+\$ \]\]$/m);
    // Re-resolved at step 7 (house rule: re-read at each step boundary).
    const step7 = releaseSh.indexOf('step 7 "Publish to MCP Registry"');
    assert.ok(releaseSh.indexOf("\n  resolve_registry_auth\n", step7) > step7, "step 7 does not re-resolve");
    // No gh-token fallback: it yields a refused credential.
    assert.doesNotMatch(releaseSh, /=\$\(gh auth token/);
    assert.doesNotMatch(releaseSh, /MCP_REGISTRY_TOKEN:=/);
    assert.doesNotMatch(releaseSh, /^\s*MCP_REGISTRY_TOKEN=/m);
    // Every login, first and on retry, uses the checked token -- handed over in
    // MCP_GITHUB_TOKEN (mcp-publisher reads it when -token is empty), never on
    // the command line, where it would show in the process list.
    const logins = [...releaseSh.matchAll(/^[^\n]*"\$MP" login github[^\n]*/gm)].map((m) => m[0]);
    assert.equal(logins.length, 2);
    for (const login of logins) {
      assert.match(
        login,
        /^\s*MCP_GITHUB_TOKEN="\$MCP_REGISTRY_LOGIN_TOKEN" mcp_bounded "\$MP" login github >\/dev\/null \\$/,
      );
      assert.doesNotMatch(login, /-token/);
    }
  });

  // The old ghp_* glob accepted a bare "ghp_" and a token with a trailing CR
  // (an export line in a CRLF ~/.bash_profile): both passed pre-flight and
  // then failed at login, after npm and the GitHub release had shipped.
  it("registry_token_accepted takes a whole classic PAT and nothing else", { skip: noBash }, () => {
    const fn = bashFunction(releaseSh, "registry_token_accepted");
    const pat = `ghp_${"A1b2C3d4E5".repeat(4).slice(0, 36)}`;
    const cases: [string, string, boolean][] = [
      ["a real-shaped classic PAT", pat, true],
      ["a bare ghp_", "ghp_", false],
      ["a classic PAT with a trailing CR", `${pat}\r`, false],
      ["a classic PAT with a trailing space", `${pat} `, false],
      ["a gho_ OAuth token", `gho_${pat.slice(4)}`, false],
      ["a fine-grained github_pat_ token", `github_pat_${pat.slice(4)}`, false],
      ["an empty value", "", false],
    ];
    for (const [label, token, want] of cases) {
      const r = runBash(`${fn}\nif registry_token_accepted "$TOKEN"; then echo yes; else echo no; fi`, [], {
        TOKEN: token,
      });
      assert.equal(r.status, 0, `${label}: ${r.stderr}`);
      assert.equal(r.stdout.trim(), want ? "yes" : "no", label);
    }
  });
});

describe("release.sh has no CI release path", () => {
  const releaseSh = readFileSync(resolve(repoRoot, "release.sh"), "utf-8");

  // The workstation is the only publisher. A CI mode, a release.yml hand-off
  // or an OIDC/provenance branch is dead code that could only mislead.
  it("carries no CI mode, release.yml hand-off or OIDC path", () => {
    assert.doesNotMatch(releaseSh, /\bIS_CI\b|GITHUB_REF_NAME|release\.yml|gh run (list|watch)|--provenance|OIDC/);
    assert.doesNotMatch(releaseSh, /github actions/i);
  });
});

describe("release.sh resume after the push", () => {
  const releaseSh = readFileSync(resolve(repoRoot, "release.sh"), "utf-8");

  // A resume whose tag was already pushed: origin/main moving past the release
  // commit used to make the push a refused non-fast-forward, and pulling moved
  // HEAD off the tag, so the resume could not run at all.
  it("needs only origin/main to contain HEAD once the tag is on origin at HEAD, and skips the push", () => {
    const fn = releaseSh.slice(releaseSh.indexOf("assert_up_to_date_with_origin() {"));
    const body = fn.slice(0, fn.indexOf("\n}\n"));
    assert.match(
      body,
      /if release_tag_pushed_at_head; then\n {4}if ! git merge-base --is-ancestor HEAD origin\/main; then/,
    );
    assert.ok(
      body.indexOf("release_tag_pushed_at_head") < body.indexOf("git merge-base --is-ancestor origin/main HEAD"),
    );
    // Run in pre-flight, before anything ships.
    const call = releaseSh.indexOf("\nassert_up_to_date_with_origin\n");
    assert.ok(call > releaseSh.indexOf("assert_up_to_date_with_origin() {"), "not called after its definition");
    assert.ok(call < releaseSh.indexOf('step 1 "Lint"'), "checked after step 1");
    assert.match(releaseSh, /git ls-remote --tags origin "refs\/tags\/v\$\{VERSION\}"/);
    assert.match(
      releaseSh,
      /if release_tag_pushed_at_head && git merge-base --is-ancestor HEAD origin\/main; then\n {2}info "[^"]*nothing to push"\nelse\n {2}git push origin main --follow-tags\n/,
    );
  });

  it("release_tag_pushed_at_head and assert_up_to_date_with_origin, run against a real origin", {
    skip: noBash,
  }, () => {
    const fns = [
      bashFunction(releaseSh, "release_tag_pushed_at_head"),
      bashFunction(releaseSh, "assert_up_to_date_with_origin"),
    ].join("\n");
    const dir = mkdtempSync(resolve(tmpdir(), "npmjs-mcp-resume-"));
    try {
      const git = (cwd: string, script: string) => {
        const r = runBash(
          `set -e\ngit config user.name t; git config user.email t@example.com\ngit config commit.gpgsign false; git config tag.gpgsign false\n${script}`,
          [],
          {},
          resolve(dir, cwd),
        );
        assert.equal(r.status, 0, `${script}\n${r.stderr}`);
      };
      const setup = runBash(
        "set -e; git init -q --bare -b main origin.git; git clone -q origin.git work; git clone -q origin.git other",
        [],
        {},
        dir,
      );
      assert.equal(setup.status, 0, setup.stderr);
      // Ask release.sh's functions, with VERSION=1.2.3 and a fail() that reports.
      const ask = (check: string) =>
        runBash(
          `fail() { echo "FAIL: $1"; exit 1; }\n${fns}\n${check}`,
          [],
          { VERSION: "1.2.3" },
          resolve(dir, "work"),
        );
      const tagged = () => ask("if release_tag_pushed_at_head; then echo yes; else echo no; fi").stdout.trim();
      const upToDate = () => {
        const r = ask("assert_up_to_date_with_origin && echo ok");
        return r.stdout.trim();
      };

      git("work", "git commit -q --allow-empty -m one; git push -q origin main");
      git("work", "git commit -q --allow-empty -m v1.2.3; git tag -a v1.2.3 -m v1.2.3");
      assert.equal(tagged(), "no", "a tag only local is not pushed");
      git("work", "git push -q origin main --follow-tags");
      assert.equal(tagged(), "yes", "the tag on origin at HEAD");
      assert.equal(upToDate(), "ok");

      // origin/main moves on past the release commit: the resume still passes.
      git("other", "git pull -q origin main; git commit -q --allow-empty -m later; git push -q origin main");
      assert.equal(upToDate(), "ok", "a resume after the push must not require HEAD to contain origin/main");

      // Without the pushed tag at HEAD, HEAD must contain origin/main.
      git("work", "git commit -q --allow-empty -m next");
      assert.equal(tagged(), "no", "HEAD moved off the tag");
      assert.match(upToDate(), /^FAIL: HEAD does not contain origin\/main/);

      // A tag on origin that is a different tag object is not this one.
      git("work", "git reset -q --hard v1.2.3; git tag -d v1.2.3 >/dev/null; git tag -a v1.2.3 -m again");
      assert.equal(tagged(), "no", "origin holds a different v1.2.3 tag object");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("release.sh mcp-publisher pin", () => {
  const releaseSh = readFileSync(resolve(repoRoot, "release.sh"), "utf-8");

  // The binary used to be "latest", downloaded unverified to an unversioned
  // path and reused forever after: whatever upstream shipped, or whatever an
  // older run had left there, published the release.
  it("pins mcp-publisher 1.8.23 with the official SHA-256 of every platform's tarball", () => {
    assert.match(releaseSh, /^ {2}MCP_PUBLISHER_VERSION=1\.8\.23$/m);
    const hashes: Record<string, string> = {
      darwin_amd64: "6f322f40c026617fa52d12fc759a180cb39a1b5faa4f6952d214985cb5dbb734",
      darwin_arm64: "8de65360d7f6334132f71418459eed525932f57f664bfaf1b9923b9df35c3a00",
      linux_amd64: "d338561760933e87af6dfce4673b0b9e76d2bb7b954f8d090a9285a77a2d449c",
      linux_arm64: "e51a5525015dafba9ec38a5a2efc624b9a224c0a5f6263332656b6e7ed53edf8",
      windows_amd64: "69addf31645af2fb8f2ca488efb5176237441f4b18e36f4fd55f9520a8980bcc",
      windows_arm64: "fb9ca557dcdcf13936b50f1ad06049c728d26c0682d99ce1ffc186bdcb2bbdd6",
    };
    const pinned = [...releaseSh.matchAll(/^ {4}([a-z]+_(?:amd64|arm64))\) +MP_SHA256=([0-9a-f]+) ;;$/gm)];
    assert.deepEqual(Object.fromEntries(pinned.map((m) => [m[1], m[2]])), hashes);
    // Fail closed: an os/arch with no pinned hash stops unless MCP_PUBLISHER is set.
    assert.match(releaseSh, /^ {4}\*\) MP_SHA256="" ;;$/m);
    assert.match(releaseSh, /\[ -n "\$MP_SHA256" \] \|\| fail "No pinned mcp-publisher checksum for /);
    // The tarball is checked against the pin before it is unpacked, and a
    // mismatch stops the release.
    const check = releaseSh.indexOf('if [ "$MP_GOT_SHA" != "$MP_SHA256" ]; then');
    assert.ok(check >= 0, "no tarball hash check");
    assert.ok(check < releaseSh.indexOf('tar xzf "$MP_TMP/mp.tar.gz"'), "unpacked before the hash check");
    assert.match(releaseSh, /fail "mcp-publisher v\$\{MCP_PUBLISHER_VERSION\} tarball SHA-256 is/);
    assert.match(
      releaseSh,
      /releases\/download\/v\$\{MCP_PUBLISHER_VERSION\}\/mcp-publisher_\$\{OS\}_\$\{ARCH\}\.tar\.gz/,
    );
    assert.doesNotMatch(releaseSh, /releases\/latest\/download/);
    // Cached or fresh, the binary must report the pinned version.
    assert.match(releaseSh, /\*"mcp-publisher \$\{MCP_PUBLISHER_VERSION\} "\*\) ;;/);
  });

  it("reuses a cached mcp-publisher only with a sidecar naming the pinned hash, at an os/arch path", () => {
    // An unversioned, arch-less cache path kept an older or wrong-arch build in use.
    assert.match(
      releaseSh,
      /MP="\$HOME\/\.local\/bin\/mcp-publisher-v\$\{MCP_PUBLISHER_VERSION\}-\$\{OS\}_\$\{ARCH\}"/,
    );
    assert.doesNotMatch(releaseSh, /\$HOME\/\.local\/bin\/mcp-publisher\}/);
    assert.match(releaseSh, /MP_SIDECAR="\$\{MP\}\.sha256"/);
    assert.match(releaseSh, /\[ "\$\(sed -n 's\/\^tarball=\/\/p' "\$MP_SIDECAR"\)" = "\$MP_SHA256" \]/);
    assert.match(releaseSh, /\[ "\$\(sed -n 's\/\^binary=\/\/p' "\$MP_SIDECAR"\)" = "\$\(mp_sha256 "\$MP"\)" \]/);
    assert.match(
      releaseSh,
      /printf 'tarball=%s\\nbinary=%s\\n' "\$MP_SHA256" "\$\(mp_sha256 "\$MP"\)" > "\$MP_SIDECAR"/,
    );
    assert.ok(
      releaseSh.indexOf('if [ "$MP_GOT_SHA" != "$MP_SHA256" ]; then') < releaseSh.indexOf('> "$MP_SIDECAR"'),
      "the sidecar is written before the hash check",
    );
    // Windows arch comes from the environment: x64 Git Bash on ARM64 says x86_64.
    assert.doesNotMatch(releaseSh, /ARCH=\$\(uname -m/);
    assert.match(
      releaseSh,
      /ARCH=\$\(mcp_publisher_arch "\$OS" "\$\(uname -m\)" "\$\{PROCESSOR_ARCHITEW6432:-\}" "\$\{PROCESSOR_ARCHITECTURE:-\}" "\$\{PROCESSOR_IDENTIFIER:-\}"\)/,
    );
  });

  it("mcp_publisher_arch picks the asset arch, ARM64 Windows under x64 emulation included", { skip: noBash }, () => {
    const fn = bashFunction(releaseSh, "mcp_publisher_arch");
    const cases: [string, string[], string][] = [
      // x64 Git Bash on ARM64 Windows: uname -m and PROCESSOR_ARCHITECTURE both
      // say x64; only PROCESSOR_IDENTIFIER names the ARM CPU.
      ["x64 Git Bash on ARM64", ["windows", "x86_64", "", "AMD64", "ARMv8 (64-bit) Family 8 Model 1"], "arm64"],
      ["native ARM64 Windows", ["windows", "x86_64", "", "ARM64", "ARMv8 (64-bit)"], "arm64"],
      ["WOW64 on ARM64", ["windows", "i686", "ARM64", "x86", "ARMv8 (64-bit)"], "arm64"],
      ["x64 Windows", ["windows", "x86_64", "", "AMD64", "Intel64 Family 6 Model 154"], "amd64"],
      ["linux aarch64", ["linux", "aarch64", "", "", ""], "arm64"],
      ["linux x86_64", ["linux", "x86_64", "", "", ""], "amd64"],
      ["darwin arm64", ["darwin", "arm64", "", "", ""], "arm64"],
      ["darwin x86_64", ["darwin", "x86_64", "", "", ""], "amd64"],
    ];
    for (const [label, args, want] of cases) {
      const r = runBash(`${fn}\nmcp_publisher_arch "$@"`, args);
      assert.equal(r.status, 0, `${label}: ${r.stderr}`);
      assert.equal(r.stdout.trim(), want, label);
    }
  });
});

describe("server.json against the MCP Registry's field limits", () => {
  // v0.18.0 of postgres-mcp hit this in production: the registry checks these
  // fields at publish, which runs AFTER npm publish, so a violation leaves the
  // version live on npm with no registry entry until a re-run. release.sh
  // checks the same fields before the version bump; this keeps `npm test`
  // honest about them too. Numbers from the 2025-12-11 schema server.json
  // declares; lengths are CODE POINTS, which is what JSON Schema maxLength
  // counts.
  const pkg = readJson("package.json");
  const server = readJson("server.json");
  const releaseSh = readFileSync(resolve(repoRoot, "release.sh"), "utf-8");

  it("has a 1-100 code point description", () => {
    const length = typeof server.description === "string" ? [...server.description].length : -1;
    assert.ok(
      length >= 1 && length <= 100,
      `server.json description is ${length} code points; the registry allows 1-100`,
    );
  });

  it("has a 1-100 code point title when it declares one", () => {
    if (server.title === undefined) return;
    const length = typeof server.title === "string" ? [...server.title].length : -1;
    assert.ok(length >= 1 && length <= 100, `server.json title is ${length} code points; the registry allows 1-100`);
  });

  it("has a registry name in the namespace pattern, 3-200 code points", () => {
    const name = String(server.name);
    const length = [...name].length;
    assert.match(name, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/, "name must be namespace/server");
    assert.ok(length >= 3 && length <= 200, `name is ${length} code points; the registry allows 3-200`);
    assert.equal(server.name, pkg.mcpName, "server.json name must equal package.json mcpName");
  });

  it("declares the npm package by its package.json name, over stdio", () => {
    const packages = server.packages as Array<{
      identifier?: string;
      registryType?: string;
      transport?: { type?: string };
    }>;
    assert.equal(packages[0]?.registryType, "npm");
    assert.equal(packages[0]?.identifier, pkg.name);
    assert.equal(packages[0]?.transport?.type, "stdio");
  });

  it("release.sh checks these limits before the version bump", () => {
    const guard = releaseSh.indexOf("REGISTRY_FIELD_ERRS=$(node -e");
    assert.ok(guard > 0, "release.sh: no MCP Registry field-limit guard found");
    const bumpAt = releaseSh.indexOf('npm version "$VERSION" --no-git-tag-version');
    assert.ok(bumpAt > 0, "release.sh: version bump not found");
    assert.ok(guard < bumpAt, "the field-limit guard must run before the version bump dirties the tree");
    assert.match(releaseSh, /dLen > 100/, "the guard must enforce the 100-code-point description cap");
    assert.match(releaseSh, /tLen > 100/, "the guard must enforce the 100-code-point title cap");
    assert.match(releaseSh, /registryType !== "npm"/, "the guard must check packages[0].registryType");
    assert.match(releaseSh, /server\.json violates the MCP Registry schema/, "the guard must fail the release");
  });
});
