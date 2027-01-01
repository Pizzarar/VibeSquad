import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { transformSync } from "rolldown/utils";

const ROOT = resolve(import.meta.dirname, "..");
const reactUrl = import.meta.resolve("react");

function makeDir(prefix) {
  const base = join(homedir(), ".cache", "vs-test-tmp");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix));
}

async function loadWaitingModule(dir) {
  const stub = (name, body) => writeFileSync(join(dir, name), `import React from ${JSON.stringify(reactUrl)};\n${body}\n`);
  writeFileSync(join(dir, "react-hooks.mjs"), `
    export * from ${JSON.stringify(reactUrl)};
    let state = { refs: [], memos: [], effects: [], r: 0, m: 0, e: 0 };
    export const __resetRender = () => { state.r = 0; state.m = 0; state.e = 0; };
    export const __cleanupAll = () => {
      for (const eff of state.effects) if (typeof eff?.cleanup === "function") eff.cleanup();
      state = { refs: [], memos: [], effects: [], r: 0, m: 0, e: 0 };
    };
    export const useRef = (init) => {
      const i = state.r++;
      if (!(i in state.refs)) state.refs[i] = { current: init };
      return state.refs[i];
    };
    export const useMemo = (fn, deps) => {
      const i = state.m++;
      const prev = state.memos[i];
      if (prev && deps && prev.deps && deps.length === prev.deps.length && deps.every((d, j) => Object.is(d, prev.deps[j]))) {
        return prev.value;
      }
      const value = fn();
      state.memos[i] = { deps, value };
      return value;
    };
    export const useCallback = (fn) => fn;
    export const useState = (init) => [typeof init === "function" ? init() : init, () => {}];
    export const useContext = () => null;
    export const useSyncExternalStore = (_sub, get) => get();
    export const useEffect = (fn, deps) => {
      const i = state.e++;
      const prev = state.effects[i];
      const same = prev && deps && prev.deps && deps.length === prev.deps.length && deps.every((d, j) => Object.is(d, prev.deps[j]));
      if (same) return;
      if (prev && typeof prev.cleanup === "function") prev.cleanup();
      const cleanup = fn();
      state.effects[i] = { deps, cleanup };
    };
  `);
  const transpile = (name) => {
    const src = readFileSync(join(ROOT, "src", name), "utf8");
    const isTsx = name.endsWith(".tsx");
    const code = transformSync(name, src, { lang: isTsx ? "tsx" : "ts", ...(isTsx ? { jsx: { runtime: "classic" } } : {}) }).code
      .replace(/from "react"/g, 'from "./react-hooks.mjs"')
      .replace(/from "\.\/([A-Za-z0-9_-]+)(?:\.ts)?"/g, 'from "./$1.mjs"');
    writeFileSync(join(dir, name.replace(/\.tsx?$/, ".mjs")), (isTsx ? `import React from ${JSON.stringify(reactUrl)};\n` : "") + code);
  };
  transpile("proposalsWaiting.ts");
  transpile("proposalCounts.ts");
  stub("ChatProposalApplyCard.mjs", "export const ChatProposalApplyCard = () => null;");
  stub("ProposalApplyCard.mjs", "export const PhoneProposalApprovalContext = React.createContext(false);");
  stub("useSkin.mjs", "export const useSkin = () => false;");
  transpile("BoringProposalsWaiting.tsx");
  return {
    hooks: await import(pathToFileURL(join(dir, "react-hooks.mjs")).href),
    pc: await import(pathToFileURL(join(dir, "proposalCounts.mjs")).href),
    bpw: await import(pathToFileURL(join(dir, "BoringProposalsWaiting.mjs")).href),
  };
}

const flush = () => new Promise((r) => setTimeout(r, 15));

const WAITING_ITEM = (id) => ({
  laneId: "ui",
  authorizationState: "none",
  proposal: {
    id,
    title: `Proposal ${id}`,
    summary: "Waiting",
    status: "open",
    revision: 1,
    promise: { kind: "deliver", direction: "Do it", spendingLimit: { maxUnits: 1 } },
  },
});

test("usePendingProposalsPoll: fetches, avoids reorder churn, handles zero/partial/error/removal, disables cleanly", async (t) => {
  const dir = makeDir("classic-poll-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { hooks, pc, bpw } = await loadWaitingModule(dir);

  const prevFetch = globalThis.fetch;
  const prevWin = globalThis.window;
  let intervalCb = null;
  let intervals = 0;
  let clears = 0;
  globalThis.window = {
    setInterval: (fn) => { intervals++; intervalCb = fn; return intervals; },
    clearInterval: () => { clears++; intervalCb = null; },
  };
  const render = (ids, enabled) => {
    hooks.__resetRender();
    bpw.usePendingProposalsPoll(ids, enabled);
  };
  try {
    let calls = [];
    let responder = () => ({ ok: true, status: 200, json: async () => ({ ok: true, items: [], complete: true }) });
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), signal: init?.signal });
      return responder(String(url), init);
    };

    // 1. Disabled: no fetch, no fetcher registered.
    pc.resetProposalStoreForTest();
    render(["alpha", "beta"], false);
    await flush();
    assert.equal(calls.length, 0);
    assert.equal(pc.hasProposalFetcher(["alpha", "beta"]), false);
    assert.equal(pc.resolveProposalStatus(["alpha", "beta"]), "unknown");

    // 2. Enabled with complete zero -> settles ready with empty counts (never stuck unknown).
    render(["beta", "alpha"], true);
    assert.equal(pc.hasProposalFetcher(["alpha", "beta"]), true);
    assert.equal(pc.resolveProposalStatus(["alpha", "beta"]), "loading");
    await flush();
    assert.equal(calls.length, 2);
    assert.equal(pc.resolveProposalStatus(["alpha", "beta"]), "ready");
    assert.equal(pc.getProposalStatusForTeams(["alpha", "beta"]), "ready");
    assert.deepEqual(pc.useProposalCounts(), {});
    assert.ok(pc.getProposalLastCompleteAt(["alpha", "beta"]) !== null);

    // 3. Reordering project IDs does not abort or restart polling.
    render(["alpha", "beta"], true);
    await flush();
    assert.equal(calls.length, 2, "reorder must not trigger duplicate fetch");
    assert.equal(intervals, 1, "reorder must not restart interval");

    // 4. Waiting counts + partial response marks only the skipped project incomplete.
    calls = [];
    responder = (url) => {
      if (url.includes("teamId=alpha")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, items: [WAITING_ITEM("p1")], complete: false, skippedLanes: ["missing"] }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, items: [WAITING_ITEM("p2"), WAITING_ITEM("p3")], complete: true }) };
    };
    intervalCb();
    await flush();
    assert.equal(pc.getProposalStatusForTeams(["alpha", "beta"]), "incomplete");
    assert.deepEqual(pc.useProposalCounts(), { alpha: 1, beta: 2 });
    assert.deepEqual(pc.buildIncompleteProjectSet("incomplete", ["alpha", "beta"], pc.getUnreadyTeamIds(["alpha", "beta"]).join("|")), new Set(["alpha"]));
    assert.deepEqual(pc.getProposalIncompleteForTeams(["alpha", "beta"])?.skippedLanes, ["missing"]);

    // 5. Removing a project prunes its count and readiness immediately.
    calls = [];
    responder = () => ({ ok: true, status: 200, json: async () => ({ ok: true, items: [WAITING_ITEM("p2")], complete: true }) });
    render(["beta"], true);
    await flush();
    assert.deepEqual(pc.getProposalStatusForTeams(["beta"]), "ready");
    assert.deepEqual(pc.useProposalCounts(), { beta: 1 });
    assert.deepEqual(pc.getUnreadyTeamIds(["alpha"]), ["alpha"], "removed project readiness must be pruned");

    // 6. Failed fetch drops stale count and marks error (never keeps stale exact count).
    calls = [];
    responder = () => ({ ok: false, status: 500, json: async () => ({ ok: false, error: "boom" }) });
    intervalCb();
    await flush();
    assert.equal(pc.getProposalStatusForTeams(["beta"]), "error");
    assert.deepEqual(pc.useProposalCounts(), {});
    assert.deepEqual(pc.getUnreadyTeamIds(["beta"]), ["beta"]);

    // 7. Malformed JSON / ok:false on HTTP 200 also fails closed to error.
    calls = [];
    responder = () => ({ ok: true, status: 200, json: async () => ({ ok: true, items: [], complete: "bad" }) });
    intervalCb();
    await flush();
    assert.equal(pc.getProposalStatusForTeams(["beta"]), "error");

    // 8. Cleanup clears interval and unregisters fetcher.
    hooks.__cleanupAll();
    assert.equal(pc.hasProposalFetcher(["beta"]), false);
    assert.ok(clears >= 1);
  } finally {
    hooks.__cleanupAll();
    globalThis.fetch = prevFetch;
    globalThis.window = prevWin;
  }
});

test("usePendingProposalsPoll: malformed partial items keep usable counts and mark Squad incomplete (idea-4924)", async (t) => {
  const dir = makeDir("classic-poll-malformed-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { hooks, pc, bpw } = await loadWaitingModule(dir);

  const prevFetch = globalThis.fetch;
  const prevWin = globalThis.window;
  let intervalCb = null;
  let intervals = 0;
  globalThis.window = {
    setInterval: (fn) => { intervals++; intervalCb = fn; return intervals; },
    clearInterval: () => { intervalCb = null; },
  };
  const render = (ids, enabled) => {
    hooks.__resetRender();
    bpw.usePendingProposalsPoll(ids, enabled);
  };
  try {
    let responder = () => ({ ok: true, status: 200, json: async () => ({ ok: true, items: [], complete: true }) });
    globalThis.fetch = async () => responder();

    // 1. Healthy empty -> ready, count empty, lastCompleteAt recorded.
    pc.resetProposalStoreForTest();
    render(["alpha"], true);
    await flush();
    assert.equal(pc.getProposalStatusForTeams(["alpha"]), "ready");
    assert.deepEqual(pc.useProposalCounts(), {});
    const emptyCompleteAt = pc.getProposalLastCompleteAt(["alpha"]);
    assert.ok(emptyCompleteAt !== null);

    // 2. All-valid -> ready, exact count 2.
    responder = () => ({ ok: true, status: 200, json: async () => ({ ok: true, items: [WAITING_ITEM("p1"), WAITING_ITEM("p2")], complete: true }) });
    intervalCb();
    await flush();
    assert.equal(pc.getProposalStatusForTeams(["alpha"]), "ready");
    assert.deepEqual(pc.useProposalCounts(), { alpha: 2 });
    const allValidCompleteAt = pc.getProposalLastCompleteAt(["alpha"]);
    assert.ok(allValidCompleteAt !== null && allValidCompleteAt >= emptyCompleteAt);

    // 3. Mixed (valid + malformed with lane + malformed without lane) -> keeps usable count 1, marks incomplete, does NOT advance lastCompleteAt.
    responder = () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        items: [WAITING_ITEM("p3"), { laneId: "bad-lane", proposal: null }, null],
        complete: true,
      }),
    });
    intervalCb();
    await flush();
    assert.equal(pc.getProposalStatusForTeams(["alpha"]), "incomplete");
    assert.deepEqual(pc.useProposalCounts(), { alpha: 1 });
    assert.deepEqual(pc.getUnreadyTeamIds(["alpha"]), ["alpha"]);
    assert.deepEqual(pc.getProposalIncompleteForTeams(["alpha"])?.skippedLanes, ["bad-lane", "some lanes"]);
    assert.equal(pc.getProposalLastCompleteAt(["alpha"]), allValidCompleteAt);

    // 4. All-invalid -> keeps 0 items, marks incomplete (never false ready 0), does NOT advance lastCompleteAt.
    responder = () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        items: [null, {}, "bad", { laneId: "ui", proposal: { id: "missing-status" }, authorizationState: "none" }],
        complete: true,
      }),
    });
    intervalCb();
    await flush();
    assert.equal(pc.getProposalStatusForTeams(["alpha"]), "incomplete");
    assert.deepEqual(pc.useProposalCounts(), {});
    assert.deepEqual(pc.getUnreadyTeamIds(["alpha"]), ["alpha"]);
    assert.deepEqual(pc.getProposalIncompleteForTeams(["alpha"])?.skippedLanes, ["ui", "some lanes"]);
    assert.equal(pc.getProposalLastCompleteAt(["alpha"]), allValidCompleteAt);

    // 5. Recovery to healthy empty restores ready cleanly.
    responder = () => ({ ok: true, status: 200, json: async () => ({ ok: true, items: [], complete: true }) });
    intervalCb();
    await flush();
    assert.equal(pc.getProposalStatusForTeams(["alpha"]), "ready");
    assert.deepEqual(pc.useProposalCounts(), {});
    assert.equal(pc.getProposalIncompleteForTeams(["alpha"]), null);
  } finally {
    hooks.__cleanupAll();
    globalThis.fetch = prevFetch;
    globalThis.window = prevWin;
  }
});
