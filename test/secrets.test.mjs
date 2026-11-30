import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { detachUpdaterKeyPassword, readCredential, readCredentialOrThrow, resolveSecret, resolveUpdaterKeyPassword, updaterKeyChildEnvs, withoutUpdaterKeyPassword, withSecretEnv } from "../server/secrets.mjs";
import { ensureAndroidKeystore, signAndVerifyApk } from "../server/build-android.mjs";

const SECRET = "s3cr3t-VALUE-xyz";

const tmpDirs = [];
test.after(() => { for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} } });
const mkTmp = (prefix) => { const d = mkdtempSync(join(tmpdir(), prefix)); tmpDirs.push(d); return d; };

describe("resolveSecret", () => {
  test("env wins over the credential store", () => {
    let called = false;
    const v = resolveSecret({ envVar: "X", target: "t" }, { env: { X: "fromenv" }, read: () => ((called = true), "store") });
    assert.equal(v, "fromenv");
    assert.equal(called, false);
  });
  test("falls back to the store, then null", () => {
    assert.equal(resolveSecret({ envVar: "X", target: "t" }, { env: {}, read: (t) => (t === "t" ? "store" : null) }), "store");
    assert.equal(resolveSecret({ envVar: "X", target: "t" }, { env: { X: "" }, read: () => null }), null);
  });
  test("required error names target + cmdkey, never a value", () => {
    assert.throws(
      () => resolveSecret({ envVar: "X", target: "my/target", required: true }, { env: { Y: SECRET }, read: () => null }),
      (e) => /my\/target/.test(e.message) && /cmdkey/.test(e.message) && !e.message.includes(SECRET),
    );
  });
  test("withSecretEnv resolves and omits missing optionals", () => {
    const out = withSecretEnv({ A: "1" }, { P: { envVar: "P", target: "t" }, Q: { envVar: "Q", target: "u" } }, { env: { P: "pv" }, read: () => null });
    assert.deepEqual(out, { A: "1", P: "pv" });
  });
});

describe("readCredential", () => {
  test("passes target via env, not argv; returns stdout", () => {
    let seen;
    const v = readCredential("a/b;$(evil)", { platform: "win32", exec: (cmd, args, opts) => ((seen = { cmd, args, opts }), SECRET) });
    assert.equal(v, SECRET);
    assert.equal(seen.opts.env.VS_CRED_TARGET, "a/b;$(evil)");
    assert.ok(!seen.args.some((a) => a.includes("a/b;$(evil)")));
    assert.ok(seen.args.includes("-NoProfile"));
  });
  test("null on non-windows, error, or empty", () => {
    assert.equal(readCredential("t", { platform: "linux", exec: () => SECRET }), null);
    assert.equal(readCredential("t", { platform: "win32", exec: () => { throw new Error("x"); } }), null);
    assert.equal(readCredential("t", { platform: "win32", exec: () => "" }), null);
  });
});

// idea-1232: an unreadable Credential Manager (e.g. CredRead -> 1312 ERROR_NO_SUCH_LOGON_SESSION over SSH) must not
// read as "no password" on the updater key path.
const TARGET = "vibesquad/updater-key";
const execFail = (status, { stderr = "", stdout = "", code } = {}) => () => {
  const e = new Error(`Command failed: powershell ${SECRET}`); // a message carrying a value must never be echoed
  Object.assign(e, { status, stderr, stdout }, code ? { code } : {});
  throw e;
};
const unreadable = (e) =>
  /credential unreadable/.test(e.message) && e.message.includes(`"${TARGET}"`) && !e.message.includes(SECRET) && !e.message.includes("s3cr3t") && e.cause === undefined;

describe("readCredential strict / readCredentialOrThrow (idea-1232)", () => {
  test("not found (exit 3) is null in both modes", () => {
    assert.equal(readCredential(TARGET, { platform: "win32", exec: execFail(3) }), null);
    assert.equal(readCredentialOrThrow(TARGET, { platform: "win32", exec: execFail(3) }), null);
  });
  test("a read failure is null by default but throws when strict, naming the target and never any value", () => {
    const noSession = execFail(4, { stderr: "win32=1312", stdout: SECRET });
    assert.equal(readCredential(TARGET, { platform: "win32", exec: noSession }), null);
    assert.throws(() => readCredentialOrThrow(TARGET, { platform: "win32", exec: noSession }), (e) => unreadable(e) && /exit 4, win32 error 1312/.test(e.message));
    // powershell missing / generic errors / noisy stderr: still throws, still value-free
    assert.throws(() => readCredentialOrThrow(TARGET, { platform: "win32", exec: execFail(undefined, { code: "ENOENT" }) }), (e) => unreadable(e) && /ENOENT/.test(e.message));
    assert.throws(() => readCredentialOrThrow(TARGET, { platform: "win32", exec: execFail(1, { stderr: `boom ${SECRET} win32=${SECRET}` }) }), (e) => unreadable(e) && !/win32 error/.test(e.message));
    assert.throws(() => readCredentialOrThrow(TARGET, { platform: "win32", exec: () => { throw new Error(SECRET); } }), unreadable);
  });
  test("found, empty, and non-windows are unchanged in strict mode", () => {
    assert.equal(readCredentialOrThrow(TARGET, { platform: "win32", exec: () => SECRET }), SECRET);
    assert.equal(readCredentialOrThrow(TARGET, { platform: "win32", exec: () => "" }), null);
    assert.equal(readCredentialOrThrow(TARGET, { platform: "linux", exec: execFail(4) }), null);
  });
  test("the script tells not-found (1168 -> exit 3) from other CredRead failures (exit 4, code on stderr only)", () => {
    let script;
    readCredential(TARGET, { platform: "win32", exec: (cmd, args, opts) => ((script = args.at(-1)), assert.deepEqual(opts.stdio, ["ignore", "pipe", "pipe"]), "") });
    assert.match(script, /LastError = Marshal\.GetLastWin32Error\(\)/);
    assert.match(script, /if \(\[VsCred\]::LastError -eq 1168\) \{ exit 3 \}/);
    assert.match(script, /\[Console\]::Error\.Write\('win32=' \+ \[VsCred\]::LastError\)\s*exit 4/);
  });
});

describe("updater key password fails closed on an unreadable store (idea-1232)", () => {
  const PW = "TAURI_SIGNING_PRIVATE_KEY_PASSWORD";
  const strictRead = (exec) => (t) => readCredentialOrThrow(t, { platform: "win32", exec });
  test("explicit empty env var: still allowed, store never read", () => {
    assert.equal(resolveUpdaterKeyPassword({ env: { [PW]: "" }, read: strictRead(execFail(4, { stderr: "win32=1312" })) }), "");
  });
  test("credential not found: still the empty string (unpassworded key builds)", () => {
    assert.equal(resolveUpdaterKeyPassword({ env: {}, read: strictRead(execFail(3)) }), "");
  });
  test("credential unreadable: throws instead of a silent empty password", () => {
    assert.throws(() => resolveUpdaterKeyPassword({ env: {}, read: strictRead(execFail(4, { stderr: "win32=1312" })) }), unreadable);
    assert.throws(() => updaterKeyChildEnvs({ PATH: "p" }, { keyPath: "/k/key", read: strictRead(execFail(4, { stderr: "win32=1312" })) }), unreadable);
    // no key -> no password needed -> the store is not touched
    assert.doesNotThrow(() => updaterKeyChildEnvs({ PATH: "p" }, { read: strictRead(execFail(4)) }));
  });
  test("defaults are the strict reader on the updater path only", () => {
    const src = readFileSync(new URL("../server/secrets.mjs", import.meta.url), "utf8");
    assert.match(src, /export function resolveUpdaterKeyPassword\(\{ env = process\.env, read = readCredentialOrThrow \} = \{\}\)/);
    assert.match(src, /export function updaterKeyChildEnvs\(baseEnv, \{ keyPath = "", read = readCredentialOrThrow \} = \{\}\)/);
    assert.match(src, /export function resolveSecret\([^)]*read = readCredential \}/);
    const rel = readFileSync(new URL("../server/release.mjs", import.meta.url), "utf8");
    assert.match(rel, /readSecret = readCredentialOrThrow \}/);
  });
});

function mkKs() { const p = join(mkTmp("vs-ks-"), "k.jks"); writeFileSync(p, "x"); return p; }

describe("build-android keystore secrets", () => {
  test("keystore env carries the secret; missing keystore fails pointing at rotate script", () => {
    const dir = mkTmp("vs-ks-");
    const keystorePath = join(dir, "x.jks");
    assert.throws(() => ensureAndroidKeystore({ keystorePath, env: { VS_KS_PASS: SECRET } }), /rotate-android-keystore.mjs/);
    writeFileSync(keystorePath, "x");
    const r = ensureAndroidKeystore({ keystorePath, env: { VS_KS_PASS: SECRET } });
    assert.equal(r.secretEnv.VS_KS_PASS, SECRET);
    assert.ok(!JSON.stringify({ keystorePath: r.keystorePath, alias: r.alias }).includes(SECRET));
  });
  test("apksigner sign gets VS_KS_PASS in env only, then verify --print-certs runs", () => {
    const calls = [];
    const dir = mkTmp("vs-pin-");
    signAndVerifyApk({
      javaExe: "java", apksignerJar: "a.jar", keystorePath: "k", alias: "al", inputApk: "in.apk", outApk: "out.apk", cwd: ".",
      secretEnv: { VS_KS_PASS: SECRET }, pinPath: join(dir, "pin"), pinFirst: true, log: () => {},
      exec: (cmd, args, opts) => (calls.push({ cmd, args, opts }), "Signer #1 certificate SHA-256 digest: " + "ab".repeat(32)),
    });
    assert.equal(calls.length, 2);
    assert.ok(calls[0].args.includes("sign"));
    assert.equal(calls[0].opts.env.VS_KS_PASS, SECRET);
    assert.ok(calls.every((c) => !c.args.some((a) => a.includes(SECRET))));
    assert.deepEqual(calls[1].args.slice(2), ["verify", "--print-certs", "out.apk"]);
  });
  test("missing secret throws without a value", () => {
    assert.throws(
      () => ensureAndroidKeystore({ keystorePath: mkKs(), env: {}, resolve: () => resolveSecret({ envVar: "VS_KS_PASS", target: "vibesquad/android-keystore", required: true }, { env: {}, read: () => null }) }),
      /vibesquad\/android-keystore/,
    );
  });
  test("build-android source has no pass: form or hardcoded default", () => {
    const src = require_src();
    assert.doesNotMatch(src, /"pass:"|vibesquad-android"/);
    assert.match(src, /env:VS_KS_PASS/);
  });
});

import { readFileSync, writeFileSync } from "node:fs";
function require_src() { return readFileSync(new URL("../server/build-android.mjs", import.meta.url), "utf8"); }

describe("updater key password spec", () => {
  const PW = "TAURI_SIGNING_PRIVATE_KEY_PASSWORD";
  test("a set-but-empty env var means no password: the store is not read", () => {
    let reads = 0;
    const read = () => (reads++, "store-pw");
    assert.equal(resolveUpdaterKeyPassword({ env: { [PW]: "" }, read }), "");
    assert.equal(reads, 0);
    assert.equal(resolveUpdaterKeyPassword({ env: {}, read }), "store-pw");
    assert.equal(reads, 1);
    // other specs keep the old semantics: empty env falls through to the store
    assert.equal(resolveSecret({ envVar: "X", target: "t" }, { env: { X: "" }, read: () => "store" }), "store");
  });

  test("detachUpdaterKeyPassword removes the password from the live env and returns a full snapshot", () => {
    const live = { PATH: "p", [PW]: "inherited-pw" };
    const snap = detachUpdaterKeyPassword(live);
    assert.equal(PW in live, false);
    assert.equal(snap[PW], "inherited-pw");
    assert.equal(snap.PATH, "p");
    assert.equal(PW in detachUpdaterKeyPassword({ PATH: "p" }), false);
  });

  test("password stripping is case-insensitive (Windows env names): every variant goes, input copy untouched", () => {
    const variants = { [PW]: "a", tauri_signing_private_key_password: "b", Tauri_Signing_Private_Key_Password: "c" };
    const hasAny = (env) => Object.keys(env).filter((k) => k.toUpperCase() === PW);
    const base = { PATH: "p", ...variants };
    const plain = withoutUpdaterKeyPassword(base);
    assert.deepEqual(hasAny(plain), []);
    assert.equal(plain.PATH, "p");
    assert.deepEqual(hasAny(base).sort(), Object.keys(variants).sort()); // input not mutated
    const live = { PATH: "p", ...variants };
    const snap = detachUpdaterKeyPassword(live);
    assert.deepEqual(hasAny(live), []);
    assert.deepEqual(hasAny(snap).sort(), Object.keys(variants).sort());
    // look-alikes that are not the password survive
    assert.equal(withoutUpdaterKeyPassword({ TAURI_SIGNING_PRIVATE_KEY_PASSWORD_X: "1" }).TAURI_SIGNING_PRIVATE_KEY_PASSWORD_X, "1");
    // child envs: plain has no variant; tauri/signer carry exactly the canonical name
    const { plain: p2, tauri, signer } = updaterKeyChildEnvs({ PATH: "p", ...variants }, { keyPath: "/k/key", read: () => null });
    assert.deepEqual(hasAny(p2), []);
    assert.deepEqual(hasAny(tauri), [PW]);
    assert.deepEqual(hasAny(signer), [PW]);
  });

  test("child envs: plain never carries the password; tauri build and signer sign do; no key = no store read", () => {
    const base = { PATH: "p", [PW]: "inherited-pw", OTHER: "1" };
    assert.equal(PW in withoutUpdaterKeyPassword(base), false);
    assert.equal(base[PW], "inherited-pw"); // input not mutated
    const read = () => "store-pw";
    const { plain, tauri, signer } = updaterKeyChildEnvs(base, { keyPath: "/k/key", read });
    assert.equal(PW in plain, false);
    assert.equal(plain.OTHER, "1");
    assert.equal(tauri[PW], "inherited-pw");
    assert.equal(tauri.TAURI_SIGNING_PRIVATE_KEY, "/k/key");
    assert.equal(signer[PW], "inherited-pw");
    assert.equal(signer.TAURI_SIGNING_PRIVATE_KEY_PATH, "/k/key");
    assert.equal("TAURI_SIGNING_PRIVATE_KEY" in signer, false);
    assert.equal(updaterKeyChildEnvs({ PATH: "p" }, { keyPath: "/k/key", read }).tauri[PW], "store-pw");
    let reads = 0;
    const none = updaterKeyChildEnvs(base, { read: () => (reads++, "store-pw") });
    assert.equal(PW in none.tauri, false);
    assert.equal(none.signer, null);
    assert.equal(reads, 0);
  });
});
