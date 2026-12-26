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
