import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isLockStale, reapStaleLock, updateJsonFileSync, withFileLock, withFileLockSync } from "../server/file-lock.mjs";
import { budget } from "./helpers/load-budget.mjs";

const modUrl = pathToFileURL(fileURLToPath(new URL("../server/file-lock.mjs", import.meta.url))).href;

function tmp(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "vs-flock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("runs fn, returns its value and releases the lock", (t) => {
  const f = path.join(tmp(t), "a.json");
  const r = withFileLockSync(f, () => {
    assert.ok(existsSync(`${f}.lock`));
    return 42;
  });
  assert.equal(r, 42);
  assert.equal(existsSync(`${f}.lock`), false);
});

test("releases when fn throws", (t) => {
  const f = path.join(tmp(t), "a.json");
  assert.throws(() => withFileLockSync(f, () => { throw new Error("boom"); }), /boom/);
  assert.equal(existsSync(`${f}.lock`), false);
});

test("takes over a stale lock from a dead pid", (t) => {
  const f = path.join(tmp(t), "a.json");
  writeFileSync(`${f}.lock`, JSON.stringify({ pid: 2147483000, startedAt: Date.now() }));
  assert.equal(withFileLockSync(f, () => "ok", { timeoutMs: 1000 }), "ok");
  assert.equal(existsSync(`${f}.lock`), false);
});

test("takes over a live other-pid lock older than staleMs (positive staleMs)", (t) => {
  const f = path.join(tmp(t), "a.json");
  writeFileSync(`${f}.lock`, JSON.stringify({ pid: process.ppid, startedAt: Date.now() - 60000 }));
  assert.equal(withFileLockSync(f, () => "ok", { timeoutMs: 1000, staleMs: 30000, alive: () => true }), "ok");
});

test("re-entry in the same process times out instead of stealing its own lock", (t) => {
  const f = path.join(tmp(t), "a.json");
  assert.throws(() => withFileLockSync(f, () => withFileLockSync(f, () => 1, { timeoutMs: 100, staleMs: 10 }), { staleMs: 10 }), /Timed out/);
  assert.equal(existsSync(`${f}.lock`), false);
});

test("creates a missing parent directory", (t) => {
  const f = path.join(tmp(t), "new", "lane", "TASKS.json");
  updateJsonFileSync(f, (d) => { d.a = 1; });
  assert.equal(JSON.parse(readFileSync(f, "utf8")).a, 1);
});

test("corrupt file throws and is left intact; BOM file parses", (t) => {
  const f = path.join(tmp(t), "a.json");
  writeFileSync(f, "{not json");
  assert.throws(() => updateJsonFileSync(f, (d) => { d.x = 1; }), SyntaxError);
  assert.equal(readFileSync(f, "utf8"), "{not json");
  assert.equal(existsSync(`${f}.lock`), false);
  writeFileSync(f, "﻿" + JSON.stringify({ keep: 1 }));
  updateJsonFileSync(f, (d) => { d.x = 2; });
  assert.deepEqual(JSON.parse(readFileSync(f, "utf8")), { keep: 1, x: 2 });
});

test("a live-held lock times out with a clear error and is left alone", (t) => {
  const f = path.join(tmp(t), "a.json");
  const body = JSON.stringify({ pid: process.pid, startedAt: Date.now() });
  writeFileSync(`${f}.lock`, body);
  const t0 = Date.now();
  assert.throws(() => withFileLockSync(f, () => 1, { timeoutMs: 150 }), (e) => e.message.includes(`${f}.lock`) && /Timed out/.test(e.message));
  assert.ok(Date.now() - t0 >= 140);
  assert.equal(readFileSync(`${f}.lock`, "utf8"), body);
});

test("does not release a lock owned by someone else", (t) => {
  const f = path.join(tmp(t), "a.json");
  withFileLockSync(f, () => {
    // simulate takeover by another process mid-fn
    writeFileSync(`${f}.lock`, JSON.stringify({ pid: process.pid + 1, startedAt: Date.now() }));
  });
  assert.ok(existsSync(`${f}.lock`));
});

test("updateJsonFileSync: fallback, in-place mutate, returned value", (t) => {
  const f = path.join(tmp(t), "a.json");
  updateJsonFileSync(f, (d) => { d.n = (d.n ?? 0) + 1; }, { fallback: { n: 10 } });
  assert.equal(JSON.parse(readFileSync(f, "utf8")).n, 11);
  const out = updateJsonFileSync(f, (d) => ({ ...d, m: 1 }));
  assert.deepEqual(out, { n: 11, m: 1 });
  assert.equal(existsSync(`${f}.lock`), false);
});

test("real cross-process race: no lost updates", async (t) => {
  const f = path.join(tmp(t), "counter.json");
  writeFileSync(f, JSON.stringify({ n: 0 }));
  const procs = 4, per = 40;
  const code = `import(${JSON.stringify(modUrl)}).then(m=>{for(let i=0;i<${per};i++)m.updateJsonFileSync(${JSON.stringify(f)},d=>{d.n+=1},{timeoutMs:${budget(20000)}})})`;
  await Promise.all(
    Array.from({ length: procs }, () => new Promise((resolve, reject) => {
      const c = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "inherit", "inherit"] });
      c.on("exit", (rc) => (rc === 0 ? resolve() : reject(new Error(`child exit ${rc}`))));
      c.on("error", reject);
    })),
  );
  assert.equal(JSON.parse(readFileSync(f, "utf8")).n, procs * per);
  assert.equal(existsSync(`${f}.lock`), false);
});

// X1 E4a R2 L4 (E4b): a holder that was reaped as stale must not commit when it resumes.
test("lock.assertOwned(): fn sees its own lock; a stolen lock throws and updateJsonFileSync writes nothing", (t) => {
  const f = path.join(tmp(t), "a.json");
  writeFileSync(f, JSON.stringify({ n: 1 }));
  withFileLockSync(f, (lock) => {
    assert.equal(lock.stillOwned(), true);
    assert.doesNotThrow(() => lock.assertOwned());
    // another writer reaped our lock and took its own
    writeFileSync(`${f}.lock`, JSON.stringify({ pid: 2147483000, startedAt: Date.now() }));
    assert.equal(lock.stillOwned(), false);
    assert.throws(() => lock.assertOwned(), /lock lost/);
  });
  assert.ok(existsSync(`${f}.lock`), "we never release a lock that is not ours");
  rmSync(`${f}.lock`, { force: true });
  assert.throws(
    () =>
      updateJsonFileSync(f, (d) => {
        writeFileSync(`${f}.lock`, JSON.stringify({ pid: 2147483000, startedAt: Date.now() }));
        d.n = 2;
      }),
    /lock lost/,
  );
  assert.deepEqual(JSON.parse(readFileSync(f, "utf8")), { n: 1 }, "the stale holder's mutate never reached the file");
  rmSync(`${f}.lock`, { force: true });
});

test("keepProvenLive (opt-in): never expires a proven live owner by age, reaps dead/reused immediately, expires unsure after staleMs; default unchanged", (t) => {
  const f = path.join(tmp(t), "slot");
  const lockFile = `${f}.lock`;
  const oldStartedAt = Date.now() - 60_000;
  const peerPid = process.ppid;
  const info = { pid: peerPid, startedAt: oldStartedAt, token: "tok1", processStart: "boot-a/123" };
  writeFileSync(lockFile, JSON.stringify(info));
  const mtime = Date.now() - 60_000;

  // Default (keepProvenLive omitted/false): live peer past staleMs is still stale (existing callers unchanged).
  assert.equal(
    isLockStale(info, mtime, { staleMs: 100, alive: () => true, checkProcessStart: true, getProcessStart: () => "boot-a/123" }),
    true,
  );

  // keepProvenLive: true — proven live owner (alive + matching processStart) never expires by age.
  const keepOpts = { staleMs: 100, alive: () => true, checkProcessStart: true, getProcessStart: () => "boot-a/123", keepProvenLive: true };
  assert.equal(isLockStale(info, mtime, keepOpts), false);
  assert.equal(reapStaleLock(lockFile, info, mtime, keepOpts), false);
  assert.equal(existsSync(lockFile), true);

  // Dead PID -> stale and reaped immediately even when startedAt is fresh.
  const freshDead = { pid: 2147483000, startedAt: Date.now(), token: "tok2", processStart: "boot-a/999" };
  assert.equal(isLockStale(freshDead, Date.now(), { ...keepOpts, alive: () => false, getProcessStart: () => "boot-a/999" }), true);

  // Mismatched processStart (PID reuse) -> stale immediately even when alive and fresh.
  const freshReused = { pid: peerPid, startedAt: Date.now(), token: "tok3", processStart: "boot-a/123" };
  assert.equal(isLockStale(freshReused, Date.now(), { ...keepOpts, getProcessStart: () => "boot-a/456" }), true);

  // Unsure owner (missing processStart or unreadable getProcessStart) -> fresh is not stale, aged is stale.
  const unsureMissing = { pid: peerPid, startedAt: Date.now(), token: "tok4", processStart: null };
  assert.equal(isLockStale(unsureMissing, Date.now(), keepOpts), false);
  assert.equal(isLockStale({ ...unsureMissing, startedAt: oldStartedAt }, mtime, keepOpts), true);

  const unsureUnreadable = { pid: peerPid, startedAt: Date.now(), token: "tok5", processStart: "boot-a/123" };
  const unreadableOpts = { ...keepOpts, getProcessStart: () => undefined };
  assert.equal(isLockStale(unsureUnreadable, Date.now(), unreadableOpts), false);
  assert.equal(isLockStale({ ...unsureUnreadable, startedAt: oldStartedAt }, mtime, unreadableOpts), true);
});

test("withFileLock with keepProvenLive: live owner held past staleMs is not reaped", async (t) => {
  const dir = tmp(t);
  const f = path.join(dir, "kept");
  const lockFile = `${f}.lock`;
  const readyFile = path.join(dir, "ready");
  const releaseFile = path.join(dir, "release");
  const resultFile = path.join(dir, "result.json");
  const childCode = `
    import { existsSync, writeFileSync } from "node:fs";
    import { withFileLock } from ${JSON.stringify(modUrl)};
    await withFileLock(
      ${JSON.stringify(f)},
      async (lock) => {
        writeFileSync(${JSON.stringify(readyFile)}, String(process.pid));
        while (!existsSync(${JSON.stringify(releaseFile)})) {
          await new Promise((r) => setTimeout(r, 15));
        }
        writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify({ stillOwned: lock.stillOwned() }));
      },
      { staleMs: 50, timeoutMs: 2000, checkProcessStart: true, keepProvenLive: true },
    );
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", childCode], { stdio: "inherit" });
  const exitP = new Promise((resolve, reject) => {
    child.on("exit", (rc) => (rc === 0 ? resolve() : reject(new Error(`child exit ${rc}`))));
    child.on("error", reject);
  });
  try {
    const deadline = Date.now() + 5000;
    while (!existsSync(readyFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(existsSync(readyFile), "child must acquire lock and write ready file");
    const holderBody = readFileSync(lockFile, "utf8");
    // Wait strictly past staleMs (50 ms) while the live child keeps holding the lock.
    await new Promise((r) => setTimeout(r, 120));
    await assert.rejects(
      () => withFileLock(f, () => "stolen", { staleMs: 50, timeoutMs: 120, checkProcessStart: true, keepProvenLive: true }),
      (e) => e?.code === "ELOCKTIMEOUT",
    );
    assert.equal(readFileSync(lockFile, "utf8"), holderBody, "live owner's lock must not be reaped past staleMs");
    writeFileSync(releaseFile, "go");
    await exitP;
    assert.deepEqual(JSON.parse(readFileSync(resultFile, "utf8")), { stillOwned: true });
    assert.equal(existsSync(lockFile), false, "child must release its lock on exit");
  } finally {
    try { child.kill("SIGKILL"); } catch {}
  }
});
