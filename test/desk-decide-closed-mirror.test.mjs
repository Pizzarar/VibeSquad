import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { transformSync } from "rolldown/utils";

const ROOT = resolve(import.meta.dirname, "..");

async function loadClosedMirrors() {
  const dir = mkdtempSync(join(tmpdir(), "vs-closed-mirrors-"));
  const reactUrl = import.meta.resolve("react");
  const code = transformSync("closedMirrors.ts", readFileSync(join(ROOT, "src", "closedMirrors.ts"), "utf8"), { lang: "ts" })
    .code
    .replace(/from "react"/, `from ${JSON.stringify(reactUrl)}`);
  writeFileSync(join(dir, "closedMirrors.mjs"), code);
  const mod = await import(pathToFileURL(join(dir, "closedMirrors.mjs")).href);
  return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("computeClosedMirrorRefs: loading/error never marks anything closed or records seen refs", async () => {
  const { mod, cleanup } = await loadClosedMirrors();
  try {
    const seen = new Map();
    const ref1 = "message:rn-worker-alpha/2026-12-22T20:00:00.000Z";
    const closed = mod.computeClosedMirrorRefs({
      decisionsKnown: false,
      openItems: [{ squad: "alpha", sourceRef: ref1 }],
      seenByProject: seen,
      logsByTeam: { alpha: [{ type: "needs-you", refs: [ref1] }] },
    });
    assert.equal(closed.size, 0);
    assert.equal(seen.size, 0, "must not record seen refs while store is loading/errored");
    assert.equal(mod.isClosedMirrorRef(closed, "alpha", ref1), false);
  } finally {
    cleanup();
  }
});

test("computeClosedMirrorRefs: tracks seen-then-closed, pre-closed via logs, ignores still-open and unrelated refs", async () => {
  const { mod, cleanup } = await loadClosedMirrors();
  try {
    const seen = new Map();
    const refOpen = "message:rn-worker-alpha/2026-12-22T20:00:00.000Z";
    const refClosedViaLog = "message:rn-worker-alpha/2026-12-22T19:00:00.000Z";
    const refNewSameWording = "message:rn-worker-alpha/2026-12-22T20:05:00.000Z";
    const refOtherProject = "message:rn-worker-beta/2026-12-22T20:00:00.000Z";

    // While refOpen is open, it is never closed even if logs also list it.
    const first = mod.computeClosedMirrorRefs({
      decisionsKnown: true,
      openItems: [{ squad: "Alpha", sourceRef: refOpen }],
      seenByProject: seen,
      logsByTeam: {
        Alpha: [
          { type: "needs-you", refs: [refOpen, refClosedViaLog, "not-a-message-ref"] },
          { type: "done", refs: [refNewSameWording] },
        ],
      },
    });
    assert.equal(mod.isClosedMirrorRef(first, "alpha", refOpen), false, "still-open ref stays open");
    assert.equal(mod.isClosedMirrorRef(first, "alpha", refClosedViaLog), true, "pre-closed log ref is closed");
    assert.equal(mod.isClosedMirrorRef(first, "alpha", "not-a-message-ref"), false, "non-message ref ignored");
    assert.equal(mod.isClosedMirrorRef(first, "alpha", refNewSameWording), false, "non-needs-you log ignored");
    assert.equal(mod.isClosedMirrorRef(first, "beta", refClosedViaLog), false, "project scoped");
    assert.equal(mod.isClosedMirrorRef(first, "beta", refOtherProject), false);

    // Once refOpen leaves openItems, seenByProject marks it closed without refetching logs.
    const second = mod.computeClosedMirrorRefs({
      decisionsKnown: true,
      openItems: [],
      seenByProject: seen,
      logsByTeam: {},
    });
    assert.equal(mod.isClosedMirrorRef(second, "alpha", refOpen), true, "seen-then-closed ref stays closed");
    assert.equal(mod.isClosedMirrorRef(second, "alpha", refNewSameWording), false, "newer ask with different sourceRef stays open");

    // If decisions store errors later, nothing is treated as closed.
    const errored = mod.computeClosedMirrorRefs({
      decisionsKnown: false,
      openItems: [],
      seenByProject: seen,
      logsByTeam: { alpha: [{ type: "needs-you", refs: [refClosedViaLog] }] },
    });
    assert.equal(errored.size, 0);
  } finally {
    cleanup();
  }
});

test("loadTeamLogs: deduplicates repeated and concurrent fetches per team; force refreshes", async () => {
  const { mod, cleanup } = await loadClosedMirrors();
  const prevFetch = globalThis.fetch;
  const calls = [];
  let resolveAlpha;
  try {
    mod.resetClosedMirrorsForTest();
    globalThis.fetch = (url) => {
      calls.push(String(url));
      if (calls.length === 1) {
        return new Promise((resolve) => {
          resolveAlpha = () => resolve({ ok: true, json: async () => [{ type: "needs-you", refs: ["message:a/1"] }] });
        });
      }
      return Promise.resolve({ ok: true, json: async () => [{ type: "needs-you", refs: ["message:a/2"] }] });
    };

    mod.loadTeamLogs(["alpha", "alpha"]);
    mod.loadTeamLogs(["alpha"]);
    assert.deepEqual(calls, ["/__vibesquad/log?team=alpha"], "concurrent duplicate calls fetch once");
    resolveAlpha();
    await new Promise((r) => setTimeout(r, 20));

    mod.loadTeamLogs(["alpha"]);
    assert.equal(calls.length, 1, "already-fetched team is not refetched without force");

    mod.loadTeamLogs(["alpha"], { force: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls.length, 2, "force triggers a refresh");
  } finally {
    mod.resetClosedMirrorsForTest();
    globalThis.fetch = prevFetch;
    cleanup();
  }
});

test("loadTeamLogs: fetches first even with demoFallback, falls back on initial failure, and queues in-flight force refresh", async () => {
  const { mod, cleanup } = await loadClosedMirrors();
  const prevFetch = globalThis.fetch;
  const calls = [];
  let resolveFirst;
  try {
    mod.resetClosedMirrorsForTest();
    const demoRows = () => [{ type: "done", text: "demo row" }];
    // 1. Initial fetch fails with demoFallback -> falls back to demo rows without blocking future real fetch.
    globalThis.fetch = async (url) => {
      calls.push(["fail", String(url)]);
      return { ok: false, json: async () => [] };
    };
    mod.loadTeamLogs(["beta"], { demoFallback: demoRows });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls.length, 1, "fetch ran before demoFallback");

    // 2. Real fetch succeeds with demoFallback -> server data wins, and force during in-flight queues one more fetch.
    globalThis.fetch = (url) => {
      const n = calls.length;
      calls.push(["ok", String(url)]);
      if (n === 1) {
        return new Promise((resolve) => {
          resolveFirst = () => resolve({ ok: true, json: async () => [{ type: "done", text: "first" }] });
        });
      }
      return Promise.resolve({ ok: true, json: async () => [{ type: "done", text: "refreshed" }] });
    };
    mod.loadTeamLogs(["beta"], { demoFallback: demoRows });
    mod.loadTeamLogs(["beta"], { force: true, demoFallback: demoRows });
    resolveFirst();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(calls.length, 3, "in-flight force refresh triggered follow-up fetch");
  } finally {
    mod.resetClosedMirrorsForTest();
    globalThis.fetch = prevFetch;
    cleanup();
  }
});

test("item 2: closing one logged ask in a multi-ask message never hides an unanswered sibling", async () => {
  const { mod, cleanup } = await loadClosedMirrors();
  try {
    const seen = new Map();
    const refShared = "message:rn-worker-alpha/2026-12-23T10:00:00.000Z";

    // Pre-closed log entry for A only (message also contains unanswered ask B).
    const closedLog = mod.computeClosedMirrorRefs({
      decisionsKnown: true,
      openItems: [],
      seenByProject: seen,
      logsByTeam: {
        alpha: [{ type: "needs-you", refs: [refShared], summary: "Ship A?" }],
      },
    });
    assert.equal(
      mod.isClosedMirrorRef(closedLog, "alpha", refShared, { summary: "Ship B?", ambiguous: true }),
      false,
      "unanswered sibling B must stay visible when only A is logged and closed",
    );
    assert.equal(
      mod.isClosedMirrorRef(closedLog, "alpha", refShared, { summary: "Ship A?", ambiguous: true }),
      true,
      "logged ask A with matching unique summary is closed",
    );
    assert.equal(
      mod.isClosedMirrorRef(closedLog, "alpha", refShared, { summary: "Ship A?", ambiguous: true, duplicateSummary: true }),
      false,
      "duplicate summaries in the same message are ambiguous and must stay visible",
    );

    // Log entry with no text at all is ambiguous for a multi-ask message: keep both visible.
    const seenNoText = new Map();
    const closedNoText = mod.computeClosedMirrorRefs({
      decisionsKnown: true,
      openItems: [],
      seenByProject: seenNoText,
      logsByTeam: {
        alpha: [{ type: "needs-you", refs: [refShared] }],
      },
    });
    assert.equal(
      mod.isClosedMirrorRef(closedNoText, "alpha", refShared, { summary: "Ship B?", ambiguous: true }),
      false,
      "ambiguous closed log without text must not hide B",
    );

    // Seen-then-closed mirror for A with ask text must not hide B once A closes.
    const seenSession = new Map();
    mod.computeClosedMirrorRefs({
      decisionsKnown: true,
      openItems: [{ squad: "alpha", sourceRef: refShared, ask: "Ship A?" }],
      seenByProject: seenSession,
      logsByTeam: {},
    });
    const closedAfterSession = mod.computeClosedMirrorRefs({
      decisionsKnown: true,
      openItems: [],
      seenByProject: seenSession,
      logsByTeam: {},
    });
    assert.equal(
      mod.isClosedMirrorRef(closedAfterSession, "alpha", refShared, { summary: "Ship B?", ambiguous: true }),
      false,
      "seen-then-closed ask A must not hide sibling B",
    );
    assert.equal(
      mod.isClosedMirrorRef(closedAfterSession, "alpha", refShared, { summary: "Ship A?", ambiguous: true }),
      true,
      "seen-then-closed ask A itself stays closed",
    );
  } finally {
    cleanup();
  }
});
