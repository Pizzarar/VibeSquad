// idea-3101: separate-process commitment reconciliation (e.g. scripts/restart-runtime.mjs)
// must notify running in-process SSE subscribers via fs.watch (no polling loops) and
// preserve concurrent writes through the store's file lock and reload pattern.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  addCommitment,
  listCommitments,
  markReady,
  onCommitmentChange,
  transitionCommitment,
} from "../server/commitments.mjs";

const COMMITMENTS_URL = new URL("../server/commitments.mjs", import.meta.url).href;

function runChild(script, env = {}) {
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("error", rej);
    child.on("close", (code) => {
      if (code === 0) res({ stdout, stderr });
      else rej(new Error(`child exited ${code}: ${stderr || stdout}`));
    });
  });
}

test("idea-3101: separate-process reconcileCommitments notifies onCommitmentChange without polling", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "vs-3101-"));
  const scope = { teamId: "vibesquad", laneId: "desk" };
  const opts = { rootDir };
  let off = () => {};
  try {
    const added = await addCommitment(scope, {
      kind: "work",
      title: "Idle card awaiting reconciliation",
      sourceMsgId: "msg-3101-1",
      sourceIndex: 0,
    }, opts);
    await transitionCommitment(scope, added.commitment.id, "claimed", {}, opts);
    await transitionCommitment(scope, added.commitment.id, "building", {}, opts);
    await markReady(scope, added.commitment.id, {
      buildRevision: 1,
      sha: "aaaa111",
      currentStampCommit: "aaaa111",
    }, opts);

    const events = [];
    let notifyWaiter;
    const gotEvent = new Promise((res) => { notifyWaiter = res; });
    off = onCommitmentChange((ev) => {
      events.push(ev);
      if (ev.teamId === "vibesquad" && ev.laneId === "desk") notifyWaiter(ev);
    }, { rootDir });

    // Separate process reconciles against a different build stamp (simulating scripts/restart-runtime.mjs).
    const childCode = `
      import { reconcileCommitments } from ${JSON.stringify(COMMITMENTS_URL)};
      const res = await reconcileCommitments(
        { teamId: "vibesquad", laneId: "desk" },
        { rootDir: ${JSON.stringify(rootDir)}, currentStampCommit: "bbbb222" },
      );
      if (res.demoted.length !== 1) throw new Error("expected 1 demotion, got " + JSON.stringify(res.demoted));
    `;
    await runChild(childCode);

    const ev = await Promise.race([
      gotEvent,
      new Promise((_, rej) => setTimeout(() => rej(new Error("timed out waiting for cross-process commitment event")), 4000)),
    ]);
    assert.equal(ev.teamId, "vibesquad");
    assert.equal(ev.laneId, "desk");
    assert.ok(typeof ev.updatedAt === "string" && ev.updatedAt.length > 0);
    assert.equal(events.length, 1);

    const rows = listCommitments(scope, {}, opts);
    assert.equal(rows[0].state, "building", "server reads demoted post-reconciliation state");
  } finally {
    off();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("idea-3101: watcher detects the first ledger when commitments/ does not exist yet", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "vs-3101-newdir-"));
  let off = () => {};
  try {
    let notifyWaiter;
    const gotEvent = new Promise((res) => { notifyWaiter = res; });
    off = onCommitmentChange((ev) => {
      if (ev.teamId === "alpha" && ev.laneId === "ui") notifyWaiter(ev);
    }, { rootDir: resolve(rootDir) + "/" });

    const childCode = `
      import { addCommitment } from ${JSON.stringify(COMMITMENTS_URL)};
      await addCommitment(
        { teamId: "alpha", laneId: "ui" },
        { kind: "bug", title: "First ledger write", sourceMsgId: "msg-newdir-1", sourceIndex: 0 },
        { rootDir: ${JSON.stringify(rootDir)} },
      );
    `;
    await runChild(childCode);

    const ev = await Promise.race([
      gotEvent,
      new Promise((_, rej) => setTimeout(() => rej(new Error("timed out waiting for first-ledger event")), 4000)),
    ]);
    assert.equal(ev.teamId, "alpha");
    assert.equal(ev.laneId, "ui");
    assert.equal(listCommitments({ teamId: "alpha", laneId: "ui" }, {}, { rootDir }).length, 1);
  } finally {
    off();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("idea-3101: concurrent writes from parent and child process lose neither update", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "vs-3101-race-"));
  const scope = { teamId: "vibesquad", laneId: "mod" };
  const opts = { rootDir };
  try {
    const childCode = `
      import { addCommitment } from ${JSON.stringify(COMMITMENTS_URL)};
      for (let i = 0; i < 6; i++) {
        await addCommitment(
          { teamId: "vibesquad", laneId: "mod" },
          { kind: "work", title: "child-" + i, sourceMsgId: "child-" + i, sourceIndex: 0 },
          { rootDir: ${JSON.stringify(rootDir)} },
        );
      }
    `;
    const childPromise = runChild(childCode);
    for (let i = 0; i < 6; i++) {
      await addCommitment(scope, {
        kind: "work",
        title: `parent-${i}`,
        sourceMsgId: `parent-${i}`,
        sourceIndex: 0,
      }, opts);
    }
    await childPromise;
    const rows = listCommitments(scope, {}, opts);
    const titles = new Set(rows.map((r) => r.title));
    assert.equal(rows.length, 12);
    for (let i = 0; i < 6; i++) {
      assert.ok(titles.has(`parent-${i}`), `missing parent-${i}`);
      assert.ok(titles.has(`child-${i}`), `missing child-${i}`);
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("w24-rest-lows M1: watcher reattaches after commitments/ is deleted and recreated", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "vs-3101-recreate-"));
  const scope = { teamId: "vibesquad", laneId: "desk" };
  const opts = { rootDir };
  let off = () => {};
  try {
    await addCommitment(scope, { kind: "work", title: "before-delete", sourceMsgId: "m1-a", sourceIndex: 0 }, opts);
    const events = [];
    const waiters = [];
    const nextEvent = (label) => new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`timed out waiting for ${label}`)), 4000);
      waiters.push((ev) => { clearTimeout(timer); res(ev); });
    });
    off = onCommitmentChange((ev) => {
      events.push(ev);
      const w = waiters.shift();
      if (w) w(ev);
    }, { rootDir });

    const writeExternal = (msgId) => runChild(`
      import { addCommitment } from ${JSON.stringify(COMMITMENTS_URL)};
      await addCommitment(
        { teamId: "vibesquad", laneId: "desk" },
        { kind: "work", title: ${JSON.stringify(msgId)}, sourceMsgId: ${JSON.stringify(msgId)}, sourceIndex: 0 },
        { rootDir: ${JSON.stringify(rootDir)} },
      );
    `);

    const p1 = nextEvent("external write before delete");
    await writeExternal("m1-b");
    await p1;

    // Delete commitments/ and wait a moment so the dir watcher sees deletion before recreation.
    rmSync(join(rootDir, "commitments"), { recursive: true, force: true });
    await new Promise((r) => setTimeout(r, 60));
    const p2 = nextEvent("external write after recreate");
    await writeExternal("m1-c");
    await p2;

    // Immediate delete + recreate in the same turn.
    const p3 = nextEvent("external write after immediate recreate");
    rmSync(join(rootDir, "commitments"), { recursive: true, force: true });
    await writeExternal("m1-d");
    await p3;

    assert.ok(events.length >= 3, `expected >= 3 events, got ${events.length}`);
  } finally {
    off();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("w24-rest-lows L4: commitment listeners are keyed by folder and missing rootDir still attaches on create", async () => {
  const base = mkdtempSync(join(tmpdir(), "vs-3101-scope-"));
  const rootA = join(base, "a");
  const rootB = join(base, "b");
  const missingRoot = join(base, "missing", "nested");
  let offA = () => {};
  let offB = () => {};
  let offM = () => {};
  try {
    const eventsA = [];
    const eventsB = [];
    const eventsM = [];
    let notifyM;
    const gotM = new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error("timed out waiting for missing-root event")), 4000);
      notifyM = (ev) => { clearTimeout(timer); res(ev); };
    });
    offA = onCommitmentChange((ev) => eventsA.push(ev), { rootDir: rootA });
    offB = onCommitmentChange((ev) => eventsB.push(ev), { rootDir: rootB });
    offM = onCommitmentChange((ev) => { eventsM.push(ev); notifyM(ev); }, { rootDir: missingRoot });

    await addCommitment({ teamId: "sq", laneId: "l1" }, { kind: "work", title: "in-a", sourceMsgId: "l4-a", sourceIndex: 0 }, { rootDir: rootA });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(eventsA.length, 1);
    assert.equal(eventsB.length, 0, "subscriber on rootB must not receive rootA events");
    assert.equal(eventsM.length, 0, "subscriber on missingRoot must not receive rootA events");

    const childCode = `
      import { addCommitment } from ${JSON.stringify(COMMITMENTS_URL)};
      await addCommitment(
        { teamId: "sq", laneId: "l2" },
        { kind: "work", title: "in-missing", sourceMsgId: "l4-m", sourceIndex: 0 },
        { rootDir: ${JSON.stringify(missingRoot)} },
      );
    `;
    await runChild(childCode);
    const ev = await gotM;
    assert.equal(ev.laneId, "l2");
    assert.equal(eventsA.length, 1, "rootA must not receive missingRoot events");
    assert.equal(eventsB.length, 0, "rootB must not receive missingRoot events");
  } finally {
    offA();
    offB();
    offM();
    rmSync(base, { recursive: true, force: true });
  }
});
