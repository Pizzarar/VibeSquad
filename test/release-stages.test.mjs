import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, describe, test } from "node:test";
import {
  assertFrozenCommit,
  DEFAULT_RELEASE_REPO,
  parseArgs,
  releaseRecordName,
  resolveTagCommit,
  publishRelease,
  buildLatestJson,
  buildSigningEnv,
  runRelease,
  selectApk,
  signerSignArgs,
  syncVersionFiles,
  updaterSigningEnv,
  writeReleaseRecord,
} from "../server/release.mjs";
import { resolveUpdaterKeyPassword, UPDATER_KEY_PASSWORD } from "../server/secrets.mjs";

const HEAD = "abc1234def5678abc1234def5678abc1234def56";
// Credential Manager test double: tests never reach the real store.
const noStore = () => null;

function fakeExec({ head = HEAD, dirty = "", existingReleases = new Set(), tagShas = {} } = {}) {
  const calls = [];
  const exec = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === "git" && args[0] === "rev-parse" && args[1] === "HEAD") return `${head}\n`;
    if (cmd === "git" && args[0] === "status") return dirty;
    if (cmd === "gh" && args[0] === "api") {
      const m = args[1].match(/git\/ref\/tags\/(.+)$/);
      if (m && tagShas[m[1]]) return JSON.stringify({ object: { type: "commit", sha: tagShas[m[1]] } });
      throw new Error("HTTP 404: Not Found");
    }
    if (cmd === "git" && args[0] === "rev-parse" && args[1] === "--verify") {
      const rev = args[2].replace(/\^\{commit\}$/, "");
      if (head.startsWith(rev)) return `${head}
`;
      throw new Error("unknown revision");
    }
    if (cmd === "gh" && args[1] === "view") {
      if (!existingReleases.has(args[2])) throw new Error("not found");
      return "";
    }
    return "";
  };
  return { exec, calls };
}

const roots = [];
function makeRoot({ version = "0.3.0", apk = false, marker = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), "rel-"));
  roots.push(root);
  mkdirSync(join(root, "src-tauri"), { recursive: true });
  mkdirSync(join(root, "dist-desktop"), { recursive: true });
  mkdirSync(join(root, "docs", "releases"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "x", version }));
  writeFileSync(join(root, "src-tauri", "tauri.conf.json"), JSON.stringify({ version }));
  // release notes derive their credits from <root>/CREDITS.md (idea-2421)
  writeFileSync(join(root, "CREDITS.md"), "- Implemented test feature — Thanks to **Fixture** by `fixture-author`\n");
  writeFileSync(join(root, "src-tauri", "Cargo.toml"), `[package]\nname = "demo-app"\nversion = "${version}"\n`);
  writeFileSync(
    join(root, "src-tauri", "Cargo.lock"),
    `[[package]]\nname = "other"\nversion = "1.0.0"\n\n[[package]]\nname = "demo-app"\nversion = "${version}"\n`,
  );
  writeFileSync(join(root, "docs", "releases", "TEMPLATE.md"), readFileSync(join(import.meta.dirname, "..", "docs", "releases", "TEMPLATE.md")));
  writeFileSync(join(root, "dist-desktop", "VibeSquad-setup.exe"), "installer");
  writeFileSync(join(root, "dist-desktop", "VibeSquad-setup.exe.sig"), "SIGDATA");
  writeFileSync(join(root, "dist-desktop", "latest.json"), "{}");
  if (apk) writeFileSync(join(root, "dist-desktop", "VibeSquad.apk"), "apk");
  if (marker) writeFileSync(join(root, "dist-desktop", "android-build.json"), JSON.stringify(marker));
  return root;
}

after(() => { for (const root of roots) { try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {} } });

describe("signing env (F1)", () => {
  test("password is in env only, never in argv", () => {
    const env = updaterSigningEnv({ TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "hunter2" }, "/k/key");
    assert.equal(env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD, "hunter2");
    assert.equal(env.TAURI_SIGNING_PRIVATE_KEY, undefined);
    const argv = signerSignArgs("tauri.js", "/k/key", "setup.exe");
    assert.ok(!argv.includes("-p"));
    assert.ok(!argv.join(" ").includes("hunter2"));
  });

  test("password falls back to the credential store via the injected reader; env wins", () => {
    const read = (target) => (target === "vibesquad/updater-key" ? "from-store" : null);
    assert.equal(updaterSigningEnv({}, "/k", { read }).TAURI_SIGNING_PRIVATE_KEY_PASSWORD, "from-store");
    assert.equal(updaterSigningEnv({ TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "env-pw" }, "/k", { read }).TAURI_SIGNING_PRIVATE_KEY_PASSWORD, "env-pw");
    assert.equal(updaterSigningEnv({}, "/k", { read: () => null }).TAURI_SIGNING_PRIVATE_KEY_PASSWORD, "");
  });

  test("sign stage passes no password in any exec argv", () => {
    const root = makeRoot();
    rmSync(join(root, "dist-desktop", "VibeSquad-setup.exe.sig"));
    const { exec, calls } = fakeExec();
    // fake signer "creates" the sig file
    const wrapped = (cmd, args, opts) => {
      if (args.includes("signer")) {
        writeFileSync(join(root, "dist-desktop", "VibeSquad-setup.exe.sig"), "S");
        assert.equal(opts.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD, "hunter2");
      }
      return exec(cmd, args, opts);
    };
    runRelease(["sign", "--channel", "stable", "--commit", HEAD], {
      rootDir: root,
      exec: wrapped,
      env: { TAURI_SIGNING_PRIVATE_KEY: "inline", TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "hunter2" },
      log: () => {},
      resolveTauriCli: () => "tauri.js",
      readSecret: noStore,
    });
    assert.ok(calls.some((c) => c.includes("signer")));
    assert.ok(!calls.flat().some((a) => String(a).includes("hunter2")));
  });

  test("build stage: password from the injected Credential Manager double when the env var is unset; never in argv", () => {
    const root = makeRoot();
    const { exec, calls } = fakeExec();
    const reads = [];
    const readSecret = (target) => (reads.push(target), target === "vibesquad/updater-key" ? "store-pw" : null);
    let buildEnv;
    const wrapped = (cmd, args, opts) => {
      if (String(args[0]).endsWith("build-desktop.mjs")) buildEnv = opts.env;
      return exec(cmd, args, opts);
    };
    runRelease(["build", "--commit", HEAD, "--no-authenticode"], { rootDir: root, exec: wrapped, env: { TAURI_SIGNING_PRIVATE_KEY_PATH: "/k/key" }, log: () => {}, resolveTauriCli: () => "t.js", readSecret });
    assert.equal(buildEnv.TAURI_SIGNING_PRIVATE_KEY_PASSWORD, "store-pw");
    assert.equal(buildEnv.TAURI_SIGNING_PRIVATE_KEY_PATH, "/k/key");
    assert.deepEqual(reads, ["vibesquad/updater-key"]);
    assert.ok(!calls.flat().some((a) => String(a).includes("store-pw")));
  });

  test("build stage: the env var wins over the store (store not read); absent secret gives an empty string", () => {
    const { exec } = fakeExec();
    const capture = (readSecret, env) => {
      let buildEnv;
      const wrapped = (cmd, args, opts) => {
        if (String(args[0]).endsWith("build-desktop.mjs")) buildEnv = opts.env;
        return exec(cmd, args, opts);
      };
      runRelease(["build", "--commit", HEAD, "--no-authenticode"], { rootDir: makeRoot(), exec: wrapped, env, log: () => {}, resolveTauriCli: () => "t.js", readSecret });
      return buildEnv;
    };
    let storeReads = 0;
    const store = () => (storeReads++, "store-pw");
    assert.equal(capture(store, { TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "env-pw" }).TAURI_SIGNING_PRIVATE_KEY_PASSWORD, "env-pw");
    assert.equal(storeReads, 0);
    assert.equal(capture(noStore, {}).TAURI_SIGNING_PRIVATE_KEY_PASSWORD, "");
  });

  test("build stage: an unreadable Credential Manager stops the run before build-desktop (idea-1232)", () => {
    const { exec, calls } = fakeExec();
    const readSecret = (target) => { throw new Error(`credential unreadable: Credential Manager target "${target}" could not be read`); };
    assert.throws(
      () => runRelease(["build", "--commit", HEAD, "--no-authenticode"], { rootDir: makeRoot(), exec, env: { TAURI_SIGNING_PRIVATE_KEY_PATH: "/k/key" }, log: () => {}, resolveTauriCli: () => "t.js", readSecret }),
      /credential unreadable: .*"vibesquad\/updater-key"/,
    );
    assert.ok(!calls.some((c) => String(c[1]).endsWith("build-desktop.mjs")), "build-desktop never ran with an empty password");
  });

  test("build + sign in one run resolve the password once and hand the same value to both children", () => {
    const root = makeRoot();
    rmSync(join(root, "dist-desktop", "VibeSquad-setup.exe.sig"));
    const { exec, calls } = fakeExec();
    let reads = 0;
    const readSecret = () => (reads++, "store-pw");
    const seen = {};
    const wrapped = (cmd, args, opts) => {
      if (String(args[0]).endsWith("build-desktop.mjs")) seen.build = opts.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
      if (args.includes("signer")) {
        seen.sign = opts.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
        writeFileSync(join(root, "dist-desktop", "VibeSquad-setup.exe.sig"), "S");
      }
      return exec(cmd, args, opts);
    };
    const keyPath = join(root, "dummy-updater.key"); // test fixture, not a real key
    writeFileSync(keyPath, "not-a-key");
    runRelease(["--channel", "stable", "--stage-only", "--no-authenticode"], { rootDir: root, exec: wrapped, env: { TAURI_SIGNING_PRIVATE_KEY_PATH: keyPath }, log: () => {}, resolveTauriCli: () => "t.js", readSecret });
    assert.deepEqual(seen, { build: "store-pw", sign: "store-pw" });
    assert.equal(reads, 1);
    assert.ok(!calls.flat().some((a) => String(a).includes("store-pw")));
  });

  test("--with-android: only the desktop build child gets the password; the android child env has none", () => {
    const { exec } = fakeExec();
    const envs = {};
    const wrapped = (cmd, args, opts) => {
      const name = basename(String(args[0]));
      if (name.startsWith("build-")) envs[name] = opts.env;
      return exec(cmd, args, opts);
    };
    runRelease(["build", "--commit", HEAD, "--no-authenticode", "--with-android"], {
      rootDir: makeRoot(),
      exec: wrapped,
      env: { TAURI_SIGNING_PRIVATE_KEY_PATH: "/k/key", OTHER: "kept" },
      log: () => {},
      resolveTauriCli: () => "t.js",
      readSecret: () => "store-pw",
    });
    assert.equal(envs["build-desktop.mjs"].TAURI_SIGNING_PRIVATE_KEY_PASSWORD, "store-pw");
    assert.equal("TAURI_SIGNING_PRIVATE_KEY_PASSWORD" in envs["build-android.mjs"], false);
    assert.equal(envs["build-android.mjs"].OTHER, "kept");
  });

  test("Authenticode preflight (sign-windows --check) child env has no password; build-desktop child does", () => {
    const { exec } = fakeExec();
    const envs = {};
    const wrapped = (cmd, args, opts) => {
      envs[basename(String(args[0]))] = opts?.env;
      return exec(cmd, args, opts);
    };
    runRelease(["build", "--commit", HEAD], { rootDir: makeRoot(), exec: wrapped, env: { TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "env-pw", OTHER: "kept" }, log: () => {}, resolveTauriCli: () => "t.js", readSecret: noStore });
    assert.equal("TAURI_SIGNING_PRIVATE_KEY_PASSWORD" in envs["sign-windows.mjs"], false);
    assert.equal(envs["sign-windows.mjs"].OTHER, "kept");
    assert.equal(envs["build-desktop.mjs"].TAURI_SIGNING_PRIVATE_KEY_PASSWORD, "env-pw");
  });

  test("build stage: an explicitly empty env var means no password and the store is not read", () => {
    const { exec } = fakeExec();
    let reads = 0;
    let buildEnv;
    const wrapped = (cmd, args, opts) => {
      if (String(args[0]).endsWith("build-desktop.mjs")) buildEnv = opts.env;
      return exec(cmd, args, opts);
    };
    runRelease(["build", "--commit", HEAD, "--no-authenticode"], {
      rootDir: makeRoot(),
      exec: wrapped,
      env: { TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "" },
      log: () => {},
      resolveTauriCli: () => "t.js",
      readSecret: () => (reads++, "store-pw"),
    });
    assert.equal(buildEnv.TAURI_SIGNING_PRIVATE_KEY_PASSWORD, "");
    assert.equal(reads, 0);
  });

  test("resolveUpdaterKeyPassword: shared spec, env wins, store fallback, empty when absent", () => {
    assert.deepEqual({ ...UPDATER_KEY_PASSWORD }, { envVar: "TAURI_SIGNING_PRIVATE_KEY_PASSWORD", target: "vibesquad/updater-key", required: false, emptyEnvWins: true });
    const read = (t) => (t === "vibesquad/updater-key" ? "store-pw" : null);
    assert.equal(resolveUpdaterKeyPassword({ env: {}, read }), "store-pw");
    assert.equal(resolveUpdaterKeyPassword({ env: { TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "env-pw" }, read }), "env-pw");
    assert.equal(resolveUpdaterKeyPassword({ env: {}, read: noStore }), "");
    assert.equal(buildSigningEnv({}, "/k", "x").TAURI_SIGNING_PRIVATE_KEY_PASSWORD, "x");
  });
});

describe("subcommand parsing", () => {
  test("parses stage, channel, commit, version, android", () => {
    const o = parseArgs(["publish", "--channel", "stable", "--commit", "abc", "--version", "v1.2.3", "--with-android"]);
    assert.equal(o.stage, "publish");
    assert.equal(o.channel, "stable");
    assert.equal(o.commit, "abc");
    assert.equal(o.version, "1.2.3");
    assert.equal(o.withAndroid, true);
  });
  test("legacy invocation has no stage", () => {
    const o = parseArgs(["--channel", "beta"]);
    assert.equal(o.stage, "");
    assert.equal(o.channel, "beta");
  });
});

describe("frozen commit gate", () => {
  test("commit mismatch refused", () => {
    const { exec } = fakeExec();
    assert.throws(() => assertFrozenCommit({ commit: "d".repeat(40), requireClean: true, exec }), /HEAD is abc1234/);
  });
  test("missing --commit refused", () => {
    const { exec } = fakeExec();
    assert.throws(() => assertFrozenCommit({ commit: "", requireClean: true, exec }), /--commit/);
  });
  test("dirty tree refused, untracked files included (plain porcelain)", () => {
    const { exec, calls } = fakeExec({ dirty: " M server/release.mjs\n" });
    assert.throws(() => assertFrozenCommit({ commit: HEAD, requireClean: true, exec }), /dirty tree/);
    assert.ok(calls.some((c) => c[0] === "git" && c[1] === "status" && !c.includes("--untracked-files=no")));
  });
  test("clean tree at commit passes; abbreviated sha accepted", () => {
    const { exec } = fakeExec();
    assert.equal(assertFrozenCommit({ commit: "abc1234", requireClean: true, exec }), HEAD);
  });
  test("publish stage refuses on mismatch before any gh call", () => {
    const root = makeRoot();
    const { exec, calls } = fakeExec();
    assert.throws(() => runRelease(["publish", "--channel", "stable", "--commit", "b".repeat(40)], { rootDir: root, exec, env: {}, log: () => {} }), /HEAD is/);
    assert.ok(!calls.some((c) => c[0] === "gh"));
  });
});

describe("publish", () => {
  test("gh release create gets --target <sha>", () => {
    const root = makeRoot();
    const { exec, calls } = fakeExec();
    runRelease(["publish", "--channel", "stable", "--commit", HEAD], { rootDir: root, exec, env: {}, log: () => {} });
    const create = calls.find((c) => c[0] === "gh" && c[2] === "create" && c[3] === "v0.3.0");
    assert.ok(create);
    assert.equal(create[create.indexOf("--target") + 1], HEAD);
  });

  test("main path refuses an existing v-tag pointing elsewhere (no edit/upload/clobber)", () => {
    const root = makeRoot();
    const { exec, calls } = fakeExec({ existingReleases: new Set(["v0.3.0"]), tagShas: { "v0.3.0": "0ldc0mm1t" } });
    assert.throws(() => runRelease(["publish", "--channel", "stable", "--commit", HEAD], { rootDir: root, exec, env: {}, log: () => {} }), /Refusing to overwrite/);
    assert.ok(!calls.some((c) => c[0] === "gh" && (c[2] === "edit" || c[2] === "upload")));
  });

  test("tag existing without a release object is also refused when it points elsewhere", () => {
    const { exec, calls } = fakeExec({ tagShas: { "v0.3.0": "0ldc0mm1t" } });
    assert.throws(
      () => publishRelease({ channel: "stable", targetVersion: "0.3.0", assets: [], latestManifest: buildLatestJson({ version: "0.3.0", channel: "stable", signature: "S" }), exec, targetCommit: HEAD }),
      /Refusing to overwrite/,
    );
    assert.ok(!calls.some((c) => c[0] === "gh" && c[2] === "create"));
  });

  test("stale APK is excluded; matching-marker APK is included", () => {
    const stale = makeRoot({ apk: true, marker: { version: "0.2.9", commit: HEAD } });
    let r = fakeExec();
    runRelease(["publish", "--channel", "stable", "--commit", HEAD], { rootDir: stale, exec: r.exec, env: {}, log: () => {} });
    assert.ok(!r.calls.flat().some((a) => String(a).endsWith("VibeSquad.apk")));

    const noMarker = makeRoot({ apk: true });
    r = fakeExec();
    runRelease(["publish", "--channel", "stable", "--commit", HEAD], { rootDir: noMarker, exec: r.exec, env: {}, log: () => {} });
    assert.ok(!r.calls.flat().some((a) => String(a).endsWith("VibeSquad.apk")));

    const fresh = makeRoot({ apk: true, marker: { version: "0.3.0", commit: HEAD } });
    r = fakeExec();
    runRelease(["publish", "--channel", "stable", "--commit", HEAD], { rootDir: fresh, exec: r.exec, env: {}, log: () => {} });
    assert.ok(r.calls.flat().some((a) => String(a).endsWith("VibeSquad.apk")));
  });

  test("selectApk requires matching version and commit", () => {
    const root = makeRoot({ apk: true, marker: { version: "0.3.0", commit: "other" } });
    assert.equal(selectApk({ distDir: join(root, "dist-desktop"), version: "0.3.0", commit: HEAD }), null);
  });

  test("publish writes release record with artifact hashes and URL", () => {
    const root = makeRoot();
    const { exec } = fakeExec();
    runRelease(["publish", "--channel", "stable", "--commit", HEAD, "--project", "Demo", "--repo", "o/r"], { rootDir: root, exec, env: {}, log: () => {} });
    const rec = readFileSync(join(root, "docs", "releases", "demo-0.3.0.md"), "utf8");
    assert.match(rec, /https:\/\/github\.com\/o\/r\/releases\/tag\/v0\.3\.0/);
    assert.match(rec, /VibeSquad-setup\.exe`: `[0-9a-f]{64}`/);
    assert.match(rec, new RegExp(HEAD));
  });
});

describe("stage", () => {
  test("syncVersionFiles bumps the Cargo.lock app entry only", () => {
    const root = makeRoot();
    syncVersionFiles(root, "0.4.0");
    const lock = readFileSync(join(root, "src-tauri", "Cargo.lock"), "utf8");
    assert.match(lock, /name = "demo-app"\nversion = "0\.4\.0"/);
    assert.match(lock, /name = "other"\nversion = "1\.0\.0"/);
  });

  test("--stage-only --version 0.5.0 on a tree already at 0.5.0 is a version no-op (no bump, no commit, no error)", () => {
    const root = makeRoot({ version: "0.5.0" });
    writeFileSync(join(root, "src-tauri", "tauri.android.conf.json"), JSON.stringify({ version: "0.5.0" }, null, 2) + "\n");
    // Normalize initial files to syncVersionFiles formatting to mirror a committed 0.5.0 bump.
    syncVersionFiles(root, "0.5.0");
    const versionFiles = [
      "package.json",
      "src-tauri/tauri.conf.json",
      "src-tauri/tauri.android.conf.json",
      "src-tauri/Cargo.toml",
      "src-tauri/Cargo.lock",
    ];
    const before = Object.fromEntries(versionFiles.map((rel) => [rel, readFileSync(join(root, rel), "utf8")]));
    const { exec, calls } = fakeExec();
    const logs = [];
    const res = runRelease(["--channel", "stable", "--stage-only", "--version", "0.5.0", "--no-authenticode"], {
      rootDir: root,
      exec,
      env: { TAURI_SIGNING_PRIVATE_KEY: "k" },
      log: (m) => logs.push(m),
      resolveTauriCli: () => "t.js",
      readSecret: noStore,
    });
    assert.equal(res.version, "0.5.0");
    assert.equal(res.channel, "stable");
    for (const rel of versionFiles) {
      assert.equal(readFileSync(join(root, rel), "utf8"), before[rel], `${rel} changed`);
    }
    assert.ok(logs.some((m) => m.includes("Setting version 0.5.0 -> 0.5.0")));
    assert.ok(!calls.some((c) => c[0] === "git" && c[1] === "commit"));
    assert.ok(!calls.some((c) => c[0] === "git" && c[1] === "tag"));
    assert.ok(!calls.some((c) => c[0] === "git" && c[1] === "push"));
    assert.ok(!calls.some((c) => c[0] === "gh"));
    assert.equal(existsSync(join(root, "docs", "releases", "vibesquad-0.5.0.md")), false);
  });

  test("stage bumps files and writes a record, with no build or gh calls", () => {
    const root = makeRoot();
    const { exec, calls } = fakeExec();
    runRelease(["stage", "--channel", "stable", "--version", "0.5.0", "--project", "Demo", "--repo", "o/r", "--requester", "Requester One"], { rootDir: root, exec, env: {}, log: () => {} });
    assert.equal(JSON.parse(readFileSync(join(root, "src-tauri", "tauri.conf.json"), "utf8")).version, "0.5.0");
    const rec = readFileSync(join(root, "docs", "releases", "demo-0.5.0.md"), "utf8");
    assert.match(rec, /Requester One/);
    assert.ok(!calls.some((c) => c[0] === "gh"));
    const children = calls.filter(([command]) => command === process.execPath);
    assert.equal(children.length, 1);
    assert.deepEqual(children[0].slice(1, -1), [join(root, "server", "release-versions.mjs"), "candidate", "demo", HEAD, "0.5.0"]);
  });

  test("record writer is project-agnostic", () => {
    const root = makeRoot();
    const p = writeReleaseRecord({ dir: root, project: "Roster", repo: "Pizzarar/Roster", version: "1.0.0", channel: "stable", commit: "c0ffee" });
    assert.match(p, /[\\/]roster-1\.0\.0\.md$/);
    assert.match(readFileSync(p, "utf8"), /# Roster 1\.0\.0 release record/);
  });

  test("default --project VibeSquad hits the tracked lowercase vibesquad-<ver>.md on case-sensitive and case-insensitive file systems (idea-1377)", () => {
    const repoReleases = join(import.meta.dirname, "..", "docs", "releases");
    const tracked = readdirSync(repoReleases).filter((n) => /^vibesquad-\d+\.\d+\.\d+.*\.md$/.test(n));
    assert.ok(tracked.includes("vibesquad-0.4.0.md"), tracked.join(","));
    const { project } = parseArgs(["stage"]);
    assert.equal(project, "VibeSquad");
    for (const name of tracked) assert.equal(releaseRecordName(project, name.slice("vibesquad-".length, -".md".length)), name);

    const root = makeRoot();
    const relDir = join(root, "docs", "releases");
    writeFileSync(join(relDir, "vibesquad-0.4.0.md"), readFileSync(join(repoReleases, "vibesquad-0.4.0.md")));
    const before = readdirSync(relDir).sort();
    const p = writeReleaseRecord({ dir: root, project, version: "0.4.0", releaseUrl: "https://example.invalid/r" });
    // case-sensitive (this FS): the exact tracked name is updated in place; no second file appears
    assert.equal(basename(p), "vibesquad-0.4.0.md");
    assert.deepEqual(readdirSync(relDir).sort(), before);
    assert.match(readFileSync(p, "utf8"), /\| Release URL \| https:\/\/example\.invalid\/r \|/);
    assert.match(readFileSync(p, "utf8"), /\| Requester \| Release Desk lead/); // existing fields survive
    // case-insensitive (simulated: NTFS/APFS resolve names case-folded): exactly one entry folds to the target and it
    // is byte-equal to it, so a write there neither creates a second file nor shows as a case-only rename in git
    const folded = (name) => readdirSync(relDir).filter((n) => n.toLowerCase() === name.toLowerCase());
    assert.deepEqual(folded(basename(p)), [basename(p)]);
    assert.deepEqual(folded("VibeSquad-0.4.0.md"), ["vibesquad-0.4.0.md"]);
    // a fresh record is created lowercase too
    const fresh = writeReleaseRecord({ dir: root, project, version: "0.9.0", channel: "beta", commit: "c0ffee" });
    assert.equal(basename(fresh), "vibesquad-0.9.0.md");
    assert.match(readFileSync(fresh, "utf8"), /# VibeSquad 0\.9\.0 release record/); // display name keeps its case
  });
});

describe("review fixes", () => {
  const SHA = HEAD;

  test("--commit is canonicalized to the full sha via rev-parse --verify", () => {
    const root = makeRoot();
    const { exec, calls } = fakeExec();
    runRelease(["publish", "--channel", "stable", "--commit", "abc1234"], { rootDir: root, exec, env: {}, log: () => {} });
    assert.ok(calls.some((c) => c[0] === "git" && c[1] === "rev-parse" && c[2] === "--verify" && c[3] === "abc1234^{commit}"));
    const create = calls.find((c) => c[0] === "gh" && c[2] === "create" && c[3] === "v0.3.0");
    assert.equal(create[create.indexOf("--target") + 1], SHA);
  });

  test("unresolvable --commit is refused", () => {
    const { exec } = fakeExec();
    assert.throws(() => assertFrozenCommit({ commit: "zzzz", requireClean: false, exec }), /Cannot resolve commit/);
  });

  test("publishRelease normalizes a directly-passed short targetCommit", () => {
    const { exec, calls } = fakeExec();
    publishRelease({ channel: "stable", targetVersion: "0.3.0", assets: [], latestManifest: buildLatestJson({ version: "0.3.0", channel: "stable", signature: "S" }), exec, targetCommit: "abc1234", writeManifest: () => {} });
    const create = calls.find((c) => c[0] === "gh" && c[2] === "create" && c[3] === "v0.3.0");
    assert.equal(create[create.indexOf("--target") + 1], SHA);
  });

  test("rolling beta tag is pinned to the frozen sha, never HEAD", () => {
    const { exec, calls } = fakeExec({ head: "f".repeat(40), existingReleases: new Set(["beta"]) });
    publishRelease({ channel: "beta", targetVersion: "0.3.0-beta.1", assets: [], latestManifest: buildLatestJson({ version: "0.3.0-beta.1", channel: "beta", signature: "S" }), exec, targetCommit: SHA, writeManifest: () => {} });
    const tag = calls.find((c) => c[0] === "git" && c[1] === "tag");
    assert.deepEqual(tag.slice(1), ["tag", "-f", "beta", SHA]);
    assert.ok(!calls.some((c) => c.includes("HEAD") && c[0] === "git" && c[1] === "tag"));
  });

  test("tag lookup uses gh api for the configured repo and peels annotated tags", () => {
    const calls = [];
    const exec = (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args[1] === "repos/o/r/git/ref/tags/v1.0.0") return JSON.stringify({ object: { type: "tag", sha: "t1" } });
      if (args[1] === "repos/o/r/git/tags/t1") return JSON.stringify({ object: { type: "commit", sha: "c1" } });
      throw new Error("HTTP 404");
    };
    assert.equal(resolveTagCommit("v1.0.0", exec, ".", "o/r"), "c1");
    assert.equal(resolveTagCommit("v9", exec, ".", "o/r"), "");
    assert.ok(calls.every((c) => c[0] === "gh" && c[1] === "api"));
  });

  test("tag lookup fails closed on non-404 errors", () => {
    const exec = () => { throw new Error("network down"); };
    assert.throws(() => resolveTagCommit("v1.0.0", exec, ".", "o/r"), /Could not look up tag/);
  });

  test("publishRelease defaults --repo to DEFAULT_RELEASE_REPO", () => {
    const { exec, calls } = fakeExec();
    publishRelease({ channel: "stable", targetVersion: "0.3.0", assets: [], latestManifest: buildLatestJson({ version: "0.3.0", channel: "stable", signature: "S" }), exec, writeManifest: () => {} });
    const upload = calls.find((c) => c[0] === "gh" && c[2] === "upload");
    assert.deepEqual(upload.slice(-2), ["--repo", DEFAULT_RELEASE_REPO]);
  });

  test("record update preserves requester, approval, changelog and audit", () => {
    const root = makeRoot();
    const base = { dir: root, project: "Demo", repo: "o/r", version: "0.3.0", channel: "stable", commit: "c1" };
    const p = writeReleaseRecord({ ...base, requester: "Requester One", approval: "OK by lead", changelog: "- fixed things" });
    writeFileSync(p, readFileSync(p, "utf8").replace("| Tests | _pending_ |", "| Tests | PASS |"));
    writeReleaseRecord({ ...base, commit: "c2", releaseUrl: "https://x/y", artifacts: [{ name: "a.exe", sha256: "ab".repeat(32) }] });
    const rec = readFileSync(p, "utf8");
    assert.match(rec, /\| Requester \| Requester One \|/);
    assert.match(rec, /\| Approval \| OK by lead \|/);
    assert.match(rec, /- fixed things/);
    assert.match(rec, /\| Tests \| PASS \|/);
    assert.match(rec, /\| Commit \| c2 \|/);
    assert.match(rec, /\| Release URL \| https:\/\/x\/y \|/);
    assert.match(rec, /`a\.exe`: `abab/);
    assert.match(rec, /## Signature verification/);
  });

  test("build --unsigned writes UNSIGNED; sign and publish refuse; a real build clears it", () => {
    const root = makeRoot();
    const { exec } = fakeExec();
    const run = (args) => runRelease(args, { rootDir: root, exec, env: { TAURI_SIGNING_PRIVATE_KEY: "k" }, log: () => {}, resolveTauriCli: () => "t.js", readSecret: noStore });
    const marker = join(root, "dist-desktop", "UNSIGNED");
    run(["build", "--commit", HEAD, "--unsigned"]);
    assert.equal(existsSync(marker), true);
    assert.throws(() => run(["sign", "--commit", HEAD]), /UNSIGNED.*--unsigned/s);
    assert.throws(() => run(["publish", "--commit", HEAD]), /UNSIGNED.*--unsigned/s);
    run(["build", "--commit", HEAD]);
    assert.equal(existsSync(marker), false);
  });

  test("a failed signed build after an unsigned one leaves UNSIGNED, and sign still refuses", () => {
    const root = makeRoot();
    const { exec } = fakeExec();
    const env = { TAURI_SIGNING_PRIVATE_KEY: "k" };
    const base = { rootDir: root, env, log: () => {}, resolveTauriCli: () => "t.js", readSecret: noStore };
    const marker = join(root, "dist-desktop", "UNSIGNED");
    runRelease(["build", "--commit", HEAD, "--unsigned"], { ...base, exec });
    const failing = (cmd, args) => {
      if (String(args[0]).endsWith("build-desktop.mjs")) throw new Error("build blew up");
      return exec(cmd, args);
    };
    assert.throws(() => runRelease(["build", "--commit", HEAD], { ...base, exec: failing }), /build blew up/);
    assert.equal(existsSync(marker), true);
    assert.throws(() => runRelease(["sign", "--commit", HEAD], { ...base, exec }), /UNSIGNED.*--unsigned/s);
  });

  test("legacy no-subcommand run writes no release record", () => {
    const root = makeRoot();
    const { exec } = fakeExec();
    runRelease(["--channel", "stable", "--skip-build"], { rootDir: root, exec, env: { TAURI_SIGNING_PRIVATE_KEY: "k" }, log: () => {}, resolveTauriCli: () => "t.js", readSecret: noStore });
    assert.equal(existsSync(join(root, "docs", "releases", "vibesquad-0.3.0.md")), false);
  });

  test("latest.json android entry only when a matching APK was built (sign and publish agree)", () => {
    assert.equal("android-aarch64" in buildLatestJson({ version: "0.3.0", channel: "stable", signature: "S" }).platforms, true);
    assert.equal("android-aarch64" in buildLatestJson({ version: "0.3.0", channel: "stable", signature: "S", android: false }).platforms, false);
    const env = { TAURI_SIGNING_PRIVATE_KEY: "k" };
    const manifestPath = (root) => join(root, "dist-desktop", "latest.json");
    const hasAndroid = (root) => "android-aarch64" in JSON.parse(readFileSync(manifestPath(root), "utf8")).platforms;
    const sign = (root) => runRelease(["sign", "--commit", HEAD], { rootDir: root, exec: fakeExec().exec, env, log: () => {}, resolveTauriCli: () => "t.js", readSecret: noStore });
    const publish = (root) => runRelease(["publish", "--channel", "stable", "--commit", HEAD], { rootDir: root, exec: fakeExec().exec, env, log: () => {} });
    const none = makeRoot();
    sign(none);
    assert.equal(hasAndroid(none), false);
    publish(none);
    assert.equal(hasAndroid(none), false);
    const stale = makeRoot({ apk: true, marker: { version: "0.2.9", commit: HEAD } });
    sign(stale);
    assert.equal(hasAndroid(stale), false);
    const fresh = makeRoot({ apk: true, marker: { version: "0.3.0", commit: HEAD } });
    sign(fresh);
    assert.equal(hasAndroid(fresh), true);
    publish(fresh);
    assert.equal(hasAndroid(fresh), true);
  });

  test("--no-authenticode: no preflight/overlay, NO-AUTHENTICODE not UNSIGNED, sign+publish allowed, record has waiver line", () => {
    const root = makeRoot();
    const { exec, calls } = fakeExec();
    const run = (args) => runRelease(args, { rootDir: root, exec, env: { TAURI_SIGNING_PRIVATE_KEY: "k" }, log: () => {}, resolveTauriCli: () => "t.js", readSecret: noStore });
    run(["build", "--commit", HEAD, "--no-authenticode"]);
    assert.ok(!calls.some((c) => c.some((a) => String(a).endsWith("sign-windows.mjs") || String(a).endsWith("tauri.release-sign.conf.json"))));
    assert.ok(calls.some((c) => String(c[1]).endsWith("build-desktop.mjs")));
    assert.equal(existsSync(join(root, "dist-desktop", "UNSIGNED")), false);
    assert.equal(existsSync(join(root, "dist-desktop", "NO-AUTHENTICODE")), true);
    run(["sign", "--commit", HEAD]);
    run(["publish", "--channel", "stable", "--commit", HEAD, "--project", "Demo"]);
    assert.match(readFileSync(join(root, "docs", "releases", "demo-0.3.0.md"), "utf8"), /Windows: updater-signed \(minisign\) only, no Authenticode \(owner waiver\)/);
    run(["build", "--commit", HEAD]);
    assert.equal(existsSync(join(root, "dist-desktop", "NO-AUTHENTICODE")), false);
  });

  test("--unsigned with --no-authenticode is an error; each alone parses", () => {
    assert.throws(() => parseArgs(["build", "--unsigned", "--no-authenticode"]), /cannot be combined/);
    assert.equal(parseArgs(["build", "--unsigned"]).unsigned, true);
    assert.equal(parseArgs(["build", "--no-authenticode"]).noAuthenticode, true);
  });
});

test("review runs synchronously with a clean commit, records success, and stops on failure", () => {
  const root = makeRoot();
  const scratch = join(root, "scratch");
  const packet = join(scratch, "packet");
  mkdirSync(packet, { recursive: true });
  const args = ["review", "--commit", HEAD, "--scratch", scratch];
  const { exec, calls } = fakeExec();
  const options = { rootDir: root, env: { [UPDATER_KEY_PASSWORD.envVar]: "fixture" }, log: () => {} };
  assert.throws(() => runRelease(args, {
    ...options, exec: (cmd, argv) => {
      if (cmd === process.execPath) throw new Error("review child failed");
      return exec(cmd, argv);
    },
  }), /Packaged review failed/);
  const record = join(root, "docs", "releases", "vibesquad-0.3.0.md");
  assert.equal(existsSync(record), false);
  writeFileSync(record, "# Older release record\n");
  const reviewer = join(root, "server", "release-review.mjs");
  let reviewCall;
  const result = runRelease(args, {
    ...options, exec: (cmd, argv, opts) => {
      if (cmd !== process.execPath) return exec(cmd, argv);
      reviewCall = { argv, env: opts.env };
      writeFileSync(join(packet, "review-summary.json"), JSON.stringify({ ok: true, recordMarkdown: "PASS fixture." }));
    },
  });
  assert.deepEqual(reviewCall.argv, [reviewer, "--installer", join(root, "dist-desktop", "VibeSquad-setup.exe"),
    "--latest-json", join(root, "dist-desktop", "latest.json"), "--version", "0.3.0",
    "--channel", "beta", "--commit", HEAD, "--project", "VibeSquad", "--scratch", scratch]);
  assert.equal(Object.hasOwn(reviewCall.env, UPDATER_KEY_PASSWORD.envVar), false);
  assert.equal(result.commit, HEAD);
  assert.match(readFileSync(record, "utf8"), /## Packaged review\n\nPASS fixture\./);
  assert.ok(calls.some(([cmd, arg]) => cmd === "git" && arg === "status"));
  assert.ok(calls.every(([cmd]) => cmd !== "gh"));
});

// Source scan: every child-process call, with the text of its argument list (string/template literals skipped).
function childCalls(src, callee) {
  const out = [];
  let i = 0;
  while ((i = src.indexOf(`${callee}(`, i)) !== -1) {
    if (/[\w.]/.test(src[i - 1] || "")) {
      i += callee.length;
      continue;
    }
    let j = i + callee.length + 1;
    let depth = 1;
    let quote = null;
    for (; j < src.length && depth; j++) {
      const c = src[j];
      if (quote) {
        if (c === "\\") j++;
        else if (c === quote) quote = null;
      } else if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "(") depth++;
      else if (c === ")") depth--;
    }
    out.push({ at: i, text: src.slice(i, j) });
    i = j;
  }
  return out;
}

describe("updater key password never leaks to other children (source scan)", () => {
  const serverDir = join(import.meta.dirname, "..", "server");
  test("build-desktop: password detached from process.env before any child; every spawn passes an explicit allowed env", () => {
    const src = readFileSync(join(serverDir, "build-desktop.mjs"), "utf8");
    assert.doesNotMatch(src, /\b(spawn|spawnSync|execSync|execFile|exec)\(/, "only execFileSync spawns children here");
    const calls = childCalls(src, "execFileSync");
    assert.ok(calls.length >= 5, `found ${calls.length} execFileSync calls`);
    const detachAt = src.indexOf("detachUpdaterKeyPassword()");
    assert.ok(detachAt > 0 && detachAt < calls[0].at && detachAt < src.indexOf("ensureTls()"), "detach runs before the first child and ensureTls");
    for (const { text } of calls) {
      assert.match(text, /[{,]\s*env\s*[,}]|[{,]\s*env:\s*(tauriEnv|signerEnv)\s*[,}]/, `child without an explicit password-free env: ${text.slice(0, 80)}`);
    }
    // exactly the tauri build and signer sign children get the password-carrying envs
    assert.equal(calls.filter((c) => /env:\s*tauriEnv/.test(c.text)).length, 1);
    assert.equal(calls.filter((c) => /env:\s*signerEnv/.test(c.text)).length, 1);
    assert.match(src, /const env = withoutUpdaterKeyPassword\(baseEnv\);/);
  });

  test("release.mjs: main detaches the password; node children get only stripped or signing envs", () => {
    const src = readFileSync(join(serverDir, "release.mjs"), "utf8");
    assert.match(src, /if \(isMain\) \{[\s\S]*?const env = detachUpdaterKeyPassword\(\);[\s\S]*?runRelease\(process\.argv\.slice\(2\), \{ env \}\);/);
    const nodeChildren = childCalls(src, "exec").filter((c) => c.text.startsWith("exec(process.execPath"));
    assert.equal(nodeChildren.length, 6, nodeChildren.map((c) => c.text.slice(0, 60)).join("\n"));
    for (const { text } of nodeChildren) {
      assert.doesNotMatch(text, /[{,]\s*env\s*[,}]/, `raw env passed to: ${text.slice(0, 80)}`);
      assert.match(text, /env:\s*(withoutUpdaterKeyPassword\((env|buildEnv)\)|buildEnv|updaterSigningEnv\()/, text.slice(0, 80));
    }
  });
});
