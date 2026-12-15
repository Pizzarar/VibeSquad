import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  buildInteractiveTaskName, buildSchtasksCreateArgs, buildSchtasksRunArgs, buildSchtasksDeleteArgs, hasInteractiveLogonSession,
  buildNsisInstallArgs, buildNsisUninstallArgs, checkVersionMatch, evaluateReviewChecks,
  formatOwnerGoCard, renderReviewPacket, runPackagedReview, scanInstallDirPrivacy, verifyLatestJsonSignature, windowsReview,
} from "../server/release-review.mjs";
import { hostPathPrefixes } from "../server/rust-path-remap.mjs";

const version = "0.4.1";
const commit = "abcd1234";
const packetRef = "<scratch>/packet/review-packet.md";
const recordPath = "docs/releases/vibesquad-0.4.1.md";

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "rel-review-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function signedInstaller(algorithm = "ED") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keyId = Buffer.alloc(8, 1);
  const rawKey = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  const key = Buffer.concat([Buffer.from("Ed"), keyId, rawKey]).toString("base64");
  const installerBuf = Buffer.from("packaged installer fixture");
  const message = algorithm === "ED" ? createHash("blake2b512").update(installerBuf).digest() : installerBuf;
  const signature = sign(null, message, privateKey);
  const envelope = Buffer.concat([Buffer.from(algorithm), keyId, signature]).toString("base64");
  const comment = "timestamp:1\tfile:fixture.exe";
  const globalSig = sign(null, Buffer.concat([signature, Buffer.from(comment)]), privateKey).toString("base64");
  const sigText = Buffer.from(`untrusted comment: signature\n${envelope}\ntrusted comment: ${comment}\n${globalSig}\n`).toString("base64");
  const tauriConfPubkey = Buffer.from(`untrusted comment: public key\n${key}\n`).toString("base64");
  const latestJson = { version, platforms: { "windows-x86_64": { signature: sigText } } };
  return { installerBuf, sigText, tauriConfPubkey, latestJson, releaseVersion: version };
}

function packagedReviewFixture(t) {
  const root = temp(t);
  const scratch = join(root, "scratch");
  mkdirSync(scratch);
  mkdirSync(join(root, "src-tauri"));
  const fixture = signedInstaller();
  const installer = join(root, "fixture.exe");
  const latestJson = join(root, "latest.json");
  writeFileSync(installer, fixture.installerBuf);
  writeFileSync(installer + ".sig", fixture.sigText);
  writeFileSync(latestJson, JSON.stringify(fixture.latestJson));
  writeFileSync(join(root, "src-tauri", "tauri.conf.json"), JSON.stringify({
    plugins: { updater: { pubkey: fixture.tauriConfPubkey } },
  }));
  return { installer, latestJson, version, channel: "stable", commit, project: "VibeSquad", scratch, root };
}

test("NSIS uses a final unquoted /D and silent uninstall", () => {
  const install = String.raw`C:\vs scratch\install`;
  assert.deepEqual(buildNsisInstallArgs(install), ["/S", "/D=" + install]);
  assert.deepEqual(buildNsisUninstallArgs(), ["/S"]);
});

test("PE metadata distinguishes stable, beta, and the numeric file version", () => {
  const fileVersion = "0.4.1.0";
  for (const releaseVersion of [version, version + "-beta.2"]) {
    assert.equal(checkVersionMatch({ fileVersion, productVersion: releaseVersion, releaseVersion }).ok, true);
  }
  assert.equal(checkVersionMatch({ fileVersion, productVersion: version + "-beta.2", releaseVersion: version }).ok, false);
  assert.equal(checkVersionMatch({ fileVersion: "0.4.10.0", productVersion: version, releaseVersion: version }).ok, false);
});

test("verifies Tauri minisign wrappers and rejects tampered installer or manifest", () => {
  for (const algorithm of ["Ed", "ED"]) {
    const fixture = signedInstaller(algorithm);
    assert.equal(verifyLatestJsonSignature(fixture).ok, true);
    const installerBuf = Buffer.from(fixture.installerBuf);
    installerBuf[0] ^= 1;
    assert.equal(verifyLatestJsonSignature({ ...fixture, installerBuf }).ok, false);
    assert.equal(verifyLatestJsonSignature({ ...fixture, releaseVersion: "0.4.2" }).ok, false);
    assert.equal(verifyLatestJsonSignature({ ...fixture, sigText: "mismatch" }).ok, false);
    assert.equal(verifyLatestJsonSignature({ ...fixture, tauriConfPubkey: "" }).ok, false);
    const sigText = Buffer.from(Buffer.from(fixture.sigText, "base64").toString().replace("timestamp:1", "timestamp:2")).toString("base64");
    const latestJson = { version, platforms: { "windows-x86_64": { signature: sigText } } };
    assert.equal(verifyLatestJsonSignature({ ...fixture, sigText, latestJson }).ok, false);
  }
});

test("privacy scan counts both encodings and only reports roles", (t) => {
  const dir = temp(t);
  const home = String.raw`C:\Users\fixture-person`;
  const prefixes = hostPathPrefixes({ home, platform: "win32" });
  mkdirSync(join(dir, "nested"));
  writeFileSync(join(dir, "clean"), "clean");
  assert.deepEqual(scanInstallDirPrivacy(dir, { prefixes }), { ok: true, totalHits: 0, filesScanned: 1, hitsByRole: {} });
  writeFileSync(join(dir, "nested", "leak"), Buffer.concat([
    Buffer.from(home.toUpperCase()), Buffer.from([0]), Buffer.from(home.replaceAll("\\", "/"), "utf16le"),
  ]));
  const scan = scanInstallDirPrivacy(dir, { prefixes });
  assert.deepEqual(scan, { ok: false, totalHits: 2, filesScanned: 2, hitsByRole: { home: 2 } });
  assert.equal(JSON.stringify(scan).includes("fixture-person"), false);
  assert.equal(scanInstallDirPrivacy(join(dir, "absent"), { prefixes }).ok, false);
});

test("packets include checks and shot digests with a redacted packet reference", () => {
  const checks = [{ name: "Install", ok: true, detail: "Installer finished." }];
  const shots = [{ filename: "shot-01-launch.png", sha256: "a".repeat(64) }];
  const fields = { project: "VibeSquad", version, channel: "stable", commit, checks, shots };
  const result = renderReviewPacket({ ...fields, packetRelPath: String.raw`C:\Users\fixture-person\review-packet.md` });
  assert.match(result.markdown, /shot-01-launch\.png.*a{64}/);
  assert.match(result.recordMarkdown, /PASS.*<scratch>\/packet\/review-packet\.md/);
  assert.equal(JSON.stringify(result).includes("fixture-person"), false);
  assert.equal(evaluateReviewChecks([]).ok, true);
  assert.deepEqual(evaluateReviewChecks([...checks, { ok: false }, { status: "fail", ok: true }]), {
    ok: false, passed: 1, failed: 2, skipped: 0, summary: "1 passed, 2 failed",
  });
});

test("only the stable channel gets a Decision Desk command", () => {
  const args = { version, commit, packetRef, recordPath };
  const card = formatOwnerGoCard({ ...args, channel: "stable" });
  assert.match(card.command, /^vs log needs-you /);
  assert.match(card.command, /--decides .* --lean .* --alt .* --kind yesno$/);
  assert.ok(card.body.includes(packetRef));
  assert.ok(card.body.includes(recordPath));
  assert.equal(formatOwnerGoCard({ ...args, channel: "beta" }), null);
});

test("a runner exception still runs cleanup and writes a redacted failure packet", async (t) => {
  const opts = packagedReviewFixture(t);
  const calls = [];
  const result = await runPackagedReview(opts, {
    makeRunner: () => ({
      install() {
        calls.push("install");
        throw new Error(String.raw`C:\Users\fixture-person\install`);
      },
      cleanup() {
        calls.push("cleanup");
        return { ok: true, detail: "Cleanup ran." };
      },
    }),
  });
  assert.deepEqual(calls, ["install", "cleanup"]);
  assert.equal(result.ok, false);
  assert.equal(result.ownerGoCard, null);
  const packet = readFileSync(join(opts.scratch, "packet", "review-packet.md"), "utf8");
  assert.match(packet, /FAIL — Silent install/);
  assert.match(packet, /PASS — Uninstall and cleanup/);
  assert.equal(packet.includes("fixture-person"), false);
});

test("non-interactive review skips screenshots and completes the remaining checks", async (t) => {
  const opts = packagedReviewFixture(t);
  const calls = [];
  const result = await runPackagedReview(opts, {
    makeRunner: ({ installDir }) => ({
      install() {
        calls.push("install");
        mkdirSync(installDir);
        writeFileSync(join(installDir, "VibeSquad.exe"), "clean fixture payload");
        return { status: "pass", detail: "Installed." };
      },
      version() {
        calls.push("version");
        return { ok: true, detail: "Version matched." };
      },
      updater() {
        calls.push("updater");
        return { ok: true, detail: "Updater responded." };
      },
      detectInteractiveSession() {
        calls.push("session");
        return false;
      },
      gui() {
        assert.fail("The GUI must never launch in a non-interactive session.");
      },
      cleanup() {
        calls.push("cleanup");
        rmSync(installDir, { recursive: true });
        return { ok: true, detail: "Install directory and HKCU entries removed." };
      },
    }),
  });
  assert.deepEqual(calls, ["install", "version", "updater", "session", "cleanup"]);
  assert.equal(result.ok, true);
  assert.equal(result.passed, 6);
  assert.equal(result.failed, 0);
  assert.equal(result.skipped, 1);
  assert.equal(result.summary, "6 passed, 0 failed, 1 skipped");
  assert.match(result.recordMarkdown, /PASS \(6 passed, 0 failed, 1 skipped\)/);
  const packet = readFileSync(join(opts.scratch, "packet", "review-packet.md"), "utf8");
  assert.match(packet, /SKIP — GUI and packaged server: skipped: no interactive session/);
  assert.doesNotMatch(packet, /PASS — GUI and packaged server|shot-0[1-3]/);
  assert.match(packet, /PASS — Updater signature/);
  assert.match(packet, /PASS — Installed payload privacy: 1 files scanned, 0 hits/);
  assert.match(packet, /PASS — Uninstall and cleanup/);
});

test("interactive task names and schtasks arguments are safe and passwordless", () => {
  const taskName = buildInteractiveTaskName("0.4.1-beta.2", "id /é");
  assert.equal(taskName, "VibeSquad-ReleaseReview-0.4.1-beta.2-id___");
  const longName = buildInteractiveTaskName("v".repeat(300), "s".repeat(300));
  assert.match(longName, /^[A-Za-z0-9._-]+$/);
  assert.ok(longName.length <= 160);
  const scriptPath = String.raw`C:\Review Fixture\gui-task.ps1`;
  assert.deepEqual(buildSchtasksCreateArgs({ taskName, scriptPath }), [
    "/Create", "/TN", taskName, "/TR", `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${scriptPath}"`,
    "/SC", "ONCE", "/ST", "00:00", "/IT", "/F",
  ]);
  assert.deepEqual(buildSchtasksRunArgs(taskName), ["/Run", "/TN", taskName]);
  assert.deepEqual(buildSchtasksDeleteArgs(taskName), ["/Delete", "/TN", taskName, "/F"]);
});

test("only active console or RDP logons with a nonzero session ID qualify", () => {
  const queryUser = " USERNAME  SESSIONNAME  ID  STATE  IDLE TIME  LOGON TIME\r\n"
    + ">fixture  console  1  Active  none  12/15/2026\r\n"
    + " other             2  Disc    none  12/15/2026";
  const qwinsta = " SESSIONNAME  USERNAME  ID  STATE  TYPE  DEVICE\r\n"
    + " services               0  Disc\r\n"
    + ">rdp-tcp#4    Test Account  7  Active\r\n"
    + " rdp-tcp                65536  Listen";
  assert.equal(hasInteractiveLogonSession(queryUser, "FIXTURE"), true);
  assert.equal(hasInteractiveLogonSession(qwinsta, "test account"), true);
  assert.equal(hasInteractiveLogonSession(qwinsta), true);
  assert.equal(hasInteractiveLogonSession(queryUser, "other"), false);
  assert.equal(hasInteractiveLogonSession("fixture  console  0  Active", "fixture"), false);
  assert.equal(hasInteractiveLogonSession("console  fixture  4  Disc"), false);
  assert.equal(hasInteractiveLogonSession("services  fixture  1  Active"), false);
  assert.equal(hasInteractiveLogonSession(""), false);
});

for (const [scenario, expected, schedulerCalls] of [
  ["active logon and successful capture", "PASS", ["/Create", "/Run", "/Delete"]],
  ["no active logon", "SKIP", []],
  ["scheduled script reports failure", "FAIL", ["/Create", "/Run", "/Delete"]],
  ["scheduler cannot start capture", "FAIL", ["/Create", "/Run", "/End", "/Delete"]],
]) {
  test(`session-0 review with ${scenario}`, async (t) => {
    const opts = packagedReviewFixture(t);
    const calls = [];
    const filenames = ["shot-01-launch.png", "shot-02-ready.png"];
    const result = await runPackagedReview(opts, {
      makeRunner(options) {
        const { installDir, packetDir, scratch } = options;
        const runner = windowsReview(options, {
          execFile(file, args) {
            if (file === "powershell.exe") return "fixture";
            if (file === "qwinsta.exe") return `console  fixture  3  ${expected === "SKIP" ? "Disc" : "Active"}`;
            assert.equal(file, "schtasks.exe");
            calls.push(args[0]);
            if (args[0] === "/Create") {
              const script = readFileSync(join(scratch, "gui-task.ps1"), "utf8");
              assert.ok(script.includes("server.pid") && script.includes("finally"));
              assert.ok(args.includes("/IT"));
            }
            if (args[0] === "/Run") {
              if (scenario === "scheduler cannot start capture") throw new Error("Scheduler start failed.");
              if (expected === "PASS") {
                for (const filename of filenames) writeFileSync(join(packetDir, filename), filename);
              }
              writeFileSync(join(scratch, "gui-task-result.json"), JSON.stringify({ ok: expected === "PASS" }));
            }
            return "";
          },
        });
        const pass = () => ({ ok: true, detail: "Passed." });
        return {
          ...runner,
          install() {
            mkdirSync(installDir);
            writeFileSync(join(installDir, "VibeSquad.exe"), "clean fixture payload");
            return pass();
          },
          version: pass,
          updater: pass,
          detectInteractiveSession: () => false,
          gui() { assert.fail("Session 0 must use the scheduled task."); },
          cleanup() {
            calls.push("cleanup");
            rmSync(installDir, { recursive: true });
            return pass();
          },
        };
      },
    });
    assert.deepEqual(calls, [...schedulerCalls, "cleanup"]);
    assert.equal(result.ok, expected !== "FAIL");
    assert.equal(result.failed, Number(expected === "FAIL"));
    assert.equal(result.skipped, Number(expected === "SKIP"));
    const packet = readFileSync(join(opts.scratch, "packet", "review-packet.md"), "utf8");
    assert.ok(packet.includes(`${expected} — GUI and packaged server`));
    assert.equal(packet.includes("skipped: no interactive session"), expected === "SKIP");
    if (expected === "PASS") {
      for (const filename of filenames) {
        const sha = createHash("sha256").update(filename).digest("hex");
        assert.ok(packet.includes(`${filename}\x60 — \x60${sha}`));
      }
    } else {
      assert.doesNotMatch(packet, /shot-0[12]/);
    }
    assert.ok(!packet.includes(opts.scratch));
  });
}

test("the Windows runner refuses to install over existing profile data", async (t) => {
  const opts = packagedReviewFixture(t);
  const appData = join(opts.root, "appdata");
  const localAppData = join(opts.root, "localappdata");
  const existingData = join(localAppData, "com.vibesquad.desktop");
  mkdirSync(appData);
  mkdirSync(localAppData);
  mkdirSync(existingData);
  const marker = join(existingData, "profile-settings");
  writeFileSync(marker, "existing profile");
  const result = await runPackagedReview({
    ...opts, env: { APPDATA: appData, LOCALAPPDATA: localAppData },
  }, {
    makeRunner: (options) => windowsReview(options),
  });
  assert.equal(result.ok, false);
  assert.equal(result.failed, 1);
  assert.equal(result.skipped, 0);
  assert.equal(result.ownerGoCard, null);
  const packet = readFileSync(join(opts.scratch, "packet", "review-packet.md"), "utf8");
  assert.match(packet, /FAIL — Silent install: Use an isolated Windows profile/);
  assert.match(packet, /PASS — Uninstall and cleanup: No installation was attempted/);
  assert.equal(readFileSync(marker, "utf8"), "existing profile");
  assert.equal(existsSync(join(opts.scratch, "install")), false);
});

test("live packaged install, launch, and uninstall", { timeout: 305000 }, async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows-only packaged install check");
    return;
  }
  const scratch = process.env.VS_TEST_PACKAGED_REVIEW_SCRATCH;
  assert.ok(scratch, "Set VS_TEST_PACKAGED_REVIEW_SCRATCH to a fresh managed review directory in an isolated Windows profile.");
  const root = resolve(import.meta.dirname, "..");
  const artifacts = join(root, "dist-desktop");
  const installer = join(artifacts, "VibeSquad-setup.exe");
  const latestJson = join(artifacts, "latest.json");
  assert.ok(existsSync(installer) && existsSync(latestJson), "Provide signed release artifacts in dist-desktop.");
  const manifest = JSON.parse(readFileSync(latestJson, "utf8"));
  const result = await runPackagedReview({
    installer, latestJson, version: manifest.version, channel: manifest.version.includes("-beta.") ? "beta" : "stable",
    commit, project: "VibeSquad", scratch,
  });
  assert.equal(result.ok, true, result.summary);
});
