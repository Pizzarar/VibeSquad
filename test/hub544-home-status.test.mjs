import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { transformSync } from "rolldown/utils";

const root = resolve(import.meta.dirname, "..");
const srcRoot = process.env.HUB544_TEST_ROOT ? resolve(process.env.HUB544_TEST_ROOT) : root;
const dir = mkdtempSync(join(tmpdir(), "vs-hub544-home-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function createHarness() {
  let slotIdx = 0;
  const slots = [];
  const stateUpdates = [];
  let state = new Map();
  let rafSeq = 1;
  const rafs = new Map();
  let timerSeq = 1;
  const timers = new Map();
  const intervals = new Map();
  const winListeners = new Map();
  const docListeners = new Map();
  let visibilityState = "visible";
  const fetches = [];

  globalThis.__hub544React = {
    useState(init) {
      const k = slotIdx++;
      if (!(k in slots)) slots[k] = typeof init === "function" ? init() : init;
      state = slots[k];
      return [
        slots[k],
        (updater) => {
          const prev = slots[k];
          const next = typeof updater === "function" ? updater(prev) : updater;
          slots[k] = next;
          state = next;
          if (next !== prev) stateUpdates.push(next);
        },
      ];
    },
    useRef(init) {
      const k = slotIdx++;
      if (!slots[k]) slots[k] = { current: init };
      return slots[k];
    },
    useMemo(fn) {
      return fn();
    },
    useCallback(fn) {
      return fn;
    },
    useEffect(fn, deps) {
      const k = slotIdx++;
      const prev = slots[k];
      const same = prev && deps && prev.deps && deps.length === prev.deps.length && deps.every((d, j) => Object.is(d, prev.deps[j]));
      if (same) return;
      if (prev?.cleanup) prev.cleanup();
      slots[k] = { deps, cleanup: fn() };
    },
  };

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevFetch = globalThis.fetch;

  const makeEvents = (store) => ({
    addEventListener(name, fn) {
      if (!store.has(name)) store.set(name, new Set());
      store.get(name).add(fn);
    },
    removeEventListener(name, fn) {
      store.get(name)?.delete(fn);
    },
  });

  globalThis.window = {
    ...makeEvents(winListeners),
    requestAnimationFrame(cb) {
      const id = rafSeq++;
      rafs.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      rafs.delete(id);
    },
    setTimeout(cb, ms) {
      const id = timerSeq++;
      timers.set(id, { cb, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    setInterval(cb, ms) {
      const id = timerSeq++;
      intervals.set(id, { cb, ms });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
  };

  globalThis.document = {
    ...makeEvents(docListeners),
    get visibilityState() {
      return visibilityState;
    },
  };

  globalThis.fetch = (url, init) => {
    const u = new URL(url, "http://localhost");
    const project = u.searchParams.get("project");
    let resolveFetch;
    let rejectFetch;
    const promise = new Promise((res, rej) => {
      resolveFetch = res;
      rejectFetch = rej;
    });
    const entry = { project, url, signal: init?.signal, resolve: resolveFetch, reject: rejectFetch, promise };
    fetches.push(entry);
    return promise;
  };

  const resolveProject = (entry, payload = { projects: {}, work: [] }) => {
    entry.resolve({ ok: true, json: async () => payload });
  };
  const failProject = (entry, status = 500) => {
    entry.resolve({ ok: false, status, json: async () => ({}) });
  };
  const flushMicrotasks = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  };
  const runRafs = () => {
    const cbs = [...rafs.entries()];
    rafs.clear();
    for (const [, cb] of cbs) cb(16);
  };
  const runTimers = () => {
    const entries = [...timers.entries()];
    timers.clear();
    for (const [, t] of entries) t.cb();
  };
  const cleanupAll = () => {
    for (const s of slots) if (s && typeof s.cleanup === "function") s.cleanup();
  };
  const restore = () => {
    cleanupAll();
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.fetch = prevFetch;
  };

  return {
    render(hook, projectIds) {
      slotIdx = 0;
      return hook(projectIds);
    },
    setVisibility(v) {
      visibilityState = v;
    },
    get state() {
      return state;
    },
    stateUpdates,
    fetches,
    rafs,
    timers,
    intervals,
    resolveProject,
    failProject,
    flushMicrotasks,
    runRafs,
    runTimers,
    unmount: cleanupAll,
    restore,
  };
}

let hookMod;
async function loadHook() {
  if (hookMod) return hookMod;
  const tabReturnCode = transformSync("tabReturn.ts", readFileSync(resolve(srcRoot, "src/tabReturn.ts"), "utf8"), { lang: "ts" }).code;
  writeFileSync(join(dir, "tabReturn.mjs"), tabReturnCode);
  writeFileSync(
    join(dir, "shellV2Logic.mjs"),
    `export const SCHEDULER_STATUS_PATH = "/api/scheduler/status";
export const SCHEDULER_CHANGED_EVENT = "vs:scheduler-changed";
export const parseSchedulerStatus = (v) => (v && typeof v === "object" ? v : null);`,
  );
  const src = readFileSync(resolve(srcRoot, "src/homeFeatureStatus.ts"), "utf8")
    .replace('from "react";', 'from "./react-shim.mjs";')
    .replace('from "./shellV2Logic";', 'from "./shellV2Logic.mjs";')
    .replace('from "./tabReturn";', 'from "./tabReturn.mjs";');
  writeFileSync(
    join(dir, "react-shim.mjs"),
    `export const useState = (...a) => globalThis.__hub544React.useState(...a);
export const useRef = (...a) => globalThis.__hub544React.useRef(...a);
export const useMemo = (...a) => globalThis.__hub544React.useMemo(...a);
export const useCallback = (...a) => globalThis.__hub544React.useCallback(...a);
export const useEffect = (...a) => globalThis.__hub544React.useEffect(...a);`,
  );
  writeFileSync(join(dir, "homeFeatureStatus.mjs"), transformSync("homeFeatureStatus.ts", src, { lang: "ts" }).code);
  hookMod = await import(pathToFileURL(join(dir, "homeFeatureStatus.mjs")).href);
  return hookMod;
}

test("one request that never resolves does not delay the other projects", async () => {
  const { useHomeProjectStatuses } = await loadHook();
  const h = createHarness();
  try {
    h.render(useHomeProjectStatuses, ["slow", "fast-a", "fast-b"]);
    assert.equal(h.fetches.length, 3);
    const byId = new Map(h.fetches.map((f) => [f.project, f]));

    // Only fast-a and fast-b resolve; slow hangs forever.
    h.resolveProject(byId.get("fast-a"), { projects: {}, work: [{ workId: "w-a" }] });
    h.resolveProject(byId.get("fast-b"), { projects: {}, work: [{ workId: "w-b" }] });
    await h.flushMicrotasks();

    // Flush the animation frame (without resolving slow).
    h.runRafs();
    assert.equal(h.state.has("fast-a"), true);
    assert.equal(h.state.has("fast-b"), true);
    assert.equal(h.state.has("slow"), false);
    assert.equal(h.state.get("fast-a").error, false);
    assert.equal(h.state.get("fast-b").error, false);
    assert.equal(h.state.get("fast-a").status.work[0].workId, "w-a");
    assert.equal(h.state.get("fast-b").status.work[0].workId, "w-b");
    assert.equal(h.stateUpdates.length, 1);
  } finally {
    h.restore();
  }
});

test("several project results arriving together cause one update", async () => {
  const { useHomeProjectStatuses } = await loadHook();
  const h = createHarness();
  try {
    h.render(useHomeProjectStatuses, ["p1", "p2", "p3"]);
    for (const f of h.fetches) h.resolveProject(f, { projects: {}, work: [{ workId: `w-${f.project}` }] });
    await h.flushMicrotasks();

    // Before the frame fires, nothing has flushed yet.
    assert.equal(h.stateUpdates.length, 0);
    assert.equal(h.rafs.size, 1);

    h.runRafs();
    assert.equal(h.stateUpdates.length, 1);
    assert.deepEqual([...h.state.keys()].sort(), ["p1", "p2", "p3"]);
    // Timer fallback was cancelled by the rAF flush.
    assert.equal(h.timers.size, 0);
  } finally {
    h.restore();
  }
});

test("nothing is applied after unmount (pending flush and late responses)", async () => {
  const { useHomeProjectStatuses } = await loadHook();
  const h = createHarness();
  try {
    h.render(useHomeProjectStatuses, ["a", "b"]);
    const [fa, fb] = h.fetches;
    h.resolveProject(fa, { projects: {}, work: [{ workId: "wa" }] });
    await h.flushMicrotasks();
    assert.equal(h.rafs.size, 1);

    // Unmount before flush fires and before b resolves.
    h.unmount();
    assert.equal(fa.signal.aborted, true);
    assert.equal(h.rafs.size, 0);
    assert.equal(h.timers.size, 0);

    // Late resolution of b + running any stray callbacks must not apply updates.
    h.resolveProject(fb, { projects: {}, work: [{ workId: "wb" }] });
    await h.flushMicrotasks();
    h.runRafs();
    h.runTimers();
    assert.equal(h.stateUpdates.length, 0);
    assert.equal(h.state.size, 0);
  } finally {
    h.restore();
  }
});

test("arrived result is not dropped when a reload hangs; newer arrival supersedes and slow older response is dropped", async () => {
  const { useHomeProjectStatuses } = await loadHook();
  const h = createHarness();
  try {
    const api = h.render(useHomeProjectStatuses, ["a"]);
    const first = h.fetches[0];
    h.resolveProject(first, { projects: {}, work: [{ workId: "rev1" }] });
    await h.flushMicrotasks();
    assert.equal(h.rafs.size, 1);

    // Start a reload (rev 2) that hangs before the first flush fires.
    api.refresh();
    assert.equal(h.fetches.length, 2);
    h.runRafs();
    assert.equal(h.stateUpdates.length, 1, "already-arrived rev 1 must still be drawn when rev 2 hangs");
    assert.equal(h.state.get("a").status.work[0].workId, "rev1");

    // Rev 2 eventually resolves and applies cleanly.
    h.resolveProject(h.fetches[1], { projects: {}, work: [{ workId: "rev2" }] });
    await h.flushMicrotasks();
    h.runRafs();
    assert.equal(h.stateUpdates.length, 2);
    assert.equal(h.state.get("a").status.work[0].workId, "rev2");

    // Rev 3 arrives before flush, then rev 4 also arrives before flush -> only rev 4 draws.
    api.refresh();
    api.refresh();
    h.resolveProject(h.fetches[2], { projects: {}, work: [{ workId: "rev3-late" }] });
    h.resolveProject(h.fetches[3], { projects: {}, work: [{ workId: "rev4" }] });
    await h.flushMicrotasks();
    h.runRafs();
    assert.equal(h.stateUpdates.length, 3);
    assert.equal(h.state.get("a").status.work[0].workId, "rev4");
  } finally {
    h.restore();
  }
});

test("hidden tab uses timer fallback instead of waiting for requestAnimationFrame", async () => {
  const { useHomeProjectStatuses } = await loadHook();
  const h = createHarness();
  try {
    h.setVisibility("hidden");
    h.render(useHomeProjectStatuses, ["a", "b"]);
    for (const f of h.fetches) h.resolveProject(f, { projects: {}, work: [{ workId: `w-${f.project}` }] });
    await h.flushMicrotasks();

    assert.equal(h.rafs.size, 0);
    assert.equal(h.timers.size, 1);
    h.runTimers();
    assert.equal(h.stateUpdates.length, 1);
    assert.deepEqual([...h.state.keys()].sort(), ["a", "b"]);
  } finally {
    h.restore();
  }
});

test("failed refresh keeps the last good status with error=true", async () => {
  const { useHomeProjectStatuses } = await loadHook();
  const h = createHarness();
  try {
    const api = h.render(useHomeProjectStatuses, ["a"]);
    h.resolveProject(h.fetches[0], { projects: {}, work: [{ workId: "good" }] });
    await h.flushMicrotasks();
    h.runRafs();
    assert.equal(h.state.get("a").error, false);

    api.refresh();
    h.failProject(h.fetches[1], 503);
    await h.flushMicrotasks();
    h.runRafs();
    assert.equal(h.state.get("a").error, true);
    assert.equal(h.state.get("a").status.work[0].workId, "good");
  } finally {
    h.restore();
  }
});
