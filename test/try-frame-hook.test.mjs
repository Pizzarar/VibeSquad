import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { transformSync } from "rolldown/utils";

/**
 * Minimal deterministic React hook driver so we can execute the REAL
 * `useTryFrameHref` from `src/TryFrameStage.tsx` (state, callbacks, effects,
 * cleanups, abort signals, async fetches, and re-renders) in Node without JSDOM.
 */
function createHookRuntime() {
  const slots = [];
  let cursor = 0;
  let pendingEffects = [];
  let dirty = false;

  const sameDeps = (a, b) =>
    Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

  const hooks = {
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = { value: typeof initial === "function" ? initial() : initial };
      const setState = (next) => {
        const value = typeof next === "function" ? next(slots[i].value) : next;
        if (!Object.is(value, slots[i].value)) {
          slots[i].value = value;
          dirty = true;
        }
      };
      return [slots[i].value, setState];
    },
    useCallback(fn, deps) {
      const i = cursor++;
      if (!(i in slots) || !sameDeps(slots[i].deps, deps)) {
        slots[i] = { fn, deps };
      }
      return slots[i].fn;
    },
    useMemo(factory, deps) {
      const i = cursor++;
      if (!(i in slots) || !sameDeps(slots[i].deps, deps)) {
        slots[i] = { value: factory(), deps };
      }
      return slots[i].value;
    },
    useEffect(effect, deps) {
      const i = cursor++;
      const prev = slots[i];
      if (!prev || !sameDeps(prev.deps, deps)) {
        pendingEffects.push({ i, effect, deps });
      }
    },
  };

  function flush(run) {
    let last;
    for (let pass = 0; pass < 20; pass++) {
      cursor = 0;
      dirty = false;
      pendingEffects = [];
      last = run();
      const effects = pendingEffects;
      pendingEffects = [];
      for (const { i, effect, deps } of effects) {
        slots[i]?.cleanup?.();
        const cleanup = effect();
        slots[i] = { deps, cleanup: typeof cleanup === "function" ? cleanup : undefined };
      }
      if (!dirty) return last;
    }
    throw new Error("useTryFrameHref exceeded 20 render/effect passes (possible loop)");
  }

  function unmount() {
    for (const slot of slots) {
      slot?.cleanup?.();
      if (slot) slot.cleanup = undefined;
    }
  }

  return { hooks, flush, unmount };
}

const source = readFileSync(new URL("../src/TryFrameStage.tsx", import.meta.url), "utf8");
const { code } = transformSync("TryFrameStage.tsx", source, { lang: "tsx", jsx: { runtime: "automatic" } });
const logicHref = new URL("../src/shellV2TryMonitorLogic.ts", import.meta.url).href;

async function loadTryFrameStage(runtime) {
  const reactStub = `
    const rt = globalThis.__vsTryFrameHookRuntime;
    export const useState = (...a) => rt.hooks.useState(...a);
    export const useCallback = (...a) => rt.hooks.useCallback(...a);
    export const useMemo = (...a) => rt.hooks.useMemo(...a);
    export const useEffect = (...a) => rt.hooks.useEffect(...a);
    export const useLayoutEffect = (...a) => rt.hooks.useEffect(...a);
    export const useRef = (v) => ({ current: v });
  `;
  const relayStub = `
    export const isRelaySessionActive = () => Boolean(globalThis.__vsTryFrameRelay);
    export const hadRelaySession = () => Boolean(globalThis.__vsTryFrameRelaySeen);
    export const isTryFrameUrl = (input, base) => {
      try {
        const u = new URL(String(input), base || "http://localhost/");
        return /^\\/(?:__vibesquad\\/)?try-frame(?:\\/|$)/i.test(u.pathname.replace(/\\/{2,}/g, "/"));
      } catch { return false; }
    };
  `;
  const remoteSessionStub = `export const isRemote = () => Boolean(globalThis.__vsTryFrameRemote);`;
  const bridgeStub = `export const createTryRelayBridge = () => ({ destroy: () => {}, getStats: () => ({}) });`;
  const fetchStub = `export const DEFAULT_MAX_RELAY_REQUESTS = 6; export const createTryRelayRequestQueue = () => ({ acquire: async () => () => {}, run: (_k, _s, fn) => fn(), getStats: () => ({ active: 0, queued: 0, maxConcurrent: 6, maxObservedActive: 0 }) }); export const createTryRelayFetch = () => async () => ({ status: 200, headers: {}, body: null });`;
  const vaultStub = `
    export const createIndexedDbTrySaveStore = () => ({ delete: async () => {} });
    export const createTrySaveHandler = () => ({
      handleMessage: async () => {},
      resetRateLimit: () => {},
      resetForReload: () => {},
      beginReset: () => ({ commit: () => {}, rollback: () => {} }),
    });
  `;

  globalThis.__vsTryFrameHookRuntime = runtime;
  globalThis.__vsTryFrameRelay = false;
  globalThis.__vsTryFrameRelaySeen = false;
  globalThis.__vsTryFrameRemote = false;

  const moduleCode = code
    .replace(/^\s*import\s+["']\.\/tryFrameStage\.css["'];?\s*$/m, "")
    .replace(/from "([^"]+)"/g, (_, specifier) => {
      if (specifier === "react") return `from ${JSON.stringify("data:text/javascript," + encodeURIComponent(reactStub))}`;
      if (specifier === "./relayFetchShim") return `from ${JSON.stringify("data:text/javascript," + encodeURIComponent(relayStub))}`;
      if (specifier === "./remoteSession") return `from ${JSON.stringify("data:text/javascript," + encodeURIComponent(remoteSessionStub))}`;
      if (specifier === "./tryRelayBridge") return `from ${JSON.stringify("data:text/javascript," + encodeURIComponent(bridgeStub))}`;
      if (specifier === "./tryRelayFetch") return `from ${JSON.stringify("data:text/javascript," + encodeURIComponent(fetchStub))}`;
      if (specifier === "./trySaveVault") return `from ${JSON.stringify("data:text/javascript," + encodeURIComponent(vaultStub))}`;
      if (specifier === "./shellV2TryMonitorLogic") return `from ${JSON.stringify(logicHref)}`;
      return `from ${JSON.stringify(import.meta.resolve(specifier))}`;
    });
  return await import(`data:text/javascript,${encodeURIComponent(moduleCode)}#${Math.random()}`);
}

async function loadUseTryFrameHref(runtime) {
  return (await loadTryFrameStage(runtime)).useTryFrameHref;
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test("useTryFrameHref keeps playing href mounted past expiry, refreshes on refreshKey/reopen, and recovers from failures without looping", async (t) => {
  const realNow = Date.now;
  const realFetch = globalThis.fetch;
  const realWindow = globalThis.window;

  let now = Date.parse("2026-12-26T03:00:00Z");
  const ttlMs = 2 * 60 * 60_000;
  Date.now = () => now;
  globalThis.window = { location: { hostname: "phone.example" } };

  const queue = [];
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body), signal: init.signal });
    const next = queue.shift();
    if (!next) throw new Error("unexpected fetch");
    return next(init.signal);
  };

  const runtime = createHookRuntime();
  t.after(() => {
    runtime.unmount();
    Date.now = realNow;
    globalThis.fetch = realFetch;
    globalThis.window = realWindow;
    delete globalThis.__vsTryFrameHookRuntime;
    delete globalThis.__vsTryFrameRelay;
  });

  const useTryFrameHref = await loadUseTryFrameHref(runtime);
  const build = { versionId: "pv_hook1", label: "Build 1", href: "http://127.0.0.1:4199/" };
  let props = { enabled: true, refreshKey: 0 };
  const render = () => runtime.flush(() => useTryFrameHref("Studio", build, props.enabled, props.refreshKey));

  // 1. Initial fetch resolves -> returns href with pending: false.
  queue.push(() => Response.json({
    ok: true,
    url: "/__vibesquad/try-frame/tok-1/",
    expiresAt: new Date(now + ttlMs).toISOString(),
  }));
  let out = render();
  assert.equal(out.href, null);
  assert.equal(out.pending, true);
  assert.equal(calls.length, 1);

  await settle();
  out = render();
  assert.equal(out.href, "/__vibesquad/try-frame/tok-1/");
  assert.equal(out.pending, false);
  assert.equal(out.relay, false);

  // 2. Restart while token is still valid -> reuses tok-1 without refetching.
  now += 60_000;
  props = { enabled: true, refreshKey: 1 };
  out = render();
  assert.equal(out.href, "/__vibesquad/try-frame/tok-1/");
  assert.equal(out.pending, false);
  assert.equal(calls.length, 1);

  // 3. Time advances past expiresAt - margin and polling re-renders (even after the Restart in step 2).
  //    The playing iframe MUST stay mounted (no null href, no stuck pending spinner, no fetch storm).
  now += ttlMs;
  out = render();
  assert.equal(out.href, "/__vibesquad/try-frame/tok-1/");
  assert.equal(out.pending, false);
  assert.equal(calls.length, 1);

  // 4. Next refreshKey (Restart / Reset save) while expired -> pending during fetch, then fresh link.
  queue.push(() => Response.json({
    ok: true,
    url: "/__vibesquad/try-frame/tok-2/",
    expiresAt: new Date(now + ttlMs).toISOString(),
  }));
  props = { enabled: true, refreshKey: 2 };
  out = render();
  assert.equal(out.href, null);
  assert.equal(out.pending, true);
  assert.equal(calls.length, 2);

  await settle();
  out = render();
  assert.equal(out.href, "/__vibesquad/try-frame/tok-2/");
  assert.equal(out.pending, false);

  // 5. Close (enabled=false), advance past expiry, reopen (enabled=true) -> fetches fresh link.
  props = { enabled: false, refreshKey: 2 };
  out = render();
  assert.equal(out.href, null);
  assert.equal(out.pending, false);

  now += ttlMs;
  queue.push(() => Response.json({
    ok: true,
    url: "/__vibesquad/try-frame/tok-3/",
    expiresAt: new Date(now + ttlMs).toISOString(),
  }));
  props = { enabled: true, refreshKey: 2 };
  out = render();
  assert.equal(out.href, null);
  assert.equal(out.pending, true);
  assert.equal(calls.length, 3);

  await settle();
  out = render();
  assert.equal(out.href, "/__vibesquad/try-frame/tok-3/");
  assert.equal(out.pending, false);

  // 6. Failed fetch after expiry does NOT loop; retry() and refreshKey bump both trigger a fresh fetch.
  now += ttlMs;
  queue.push(() => new Response(null, { status: 503 }));
  props = { enabled: true, refreshKey: 3 };
  out = render();
  assert.equal(out.pending, true);
  assert.equal(calls.length, 4);

  await settle();
  out = render();
  assert.equal(out.href, null);
  assert.equal(out.pending, false);
  // Extra polling re-renders must NOT re-fetch the failed attemptKey.
  out = render();
  out = render();
  assert.equal(calls.length, 4);

  queue.push(() => new Response(null, { status: 503 }));
  out.retry();
  out = render();
  assert.equal(out.pending, true);
  assert.equal(calls.length, 5);
  await settle();
  out = render();
  assert.equal(out.href, null);
  assert.equal(out.pending, false);

  queue.push(() => Response.json({
    ok: true,
    url: "/__vibesquad/try-frame/tok-4/",
    expiresAt: new Date(now + ttlMs).toISOString(),
  }));
  props = { enabled: true, refreshKey: 4 };
  out = render();
  assert.equal(out.pending, true);
  assert.equal(calls.length, 6);
  await settle();
  out = render();
  assert.equal(out.href, "/__vibesquad/try-frame/tok-4/");
  assert.equal(out.pending, false);

  // 7. In relay mode, mints a try-frame link and never falls back to loopback on error.
  globalThis.__vsTryFrameRelay = true;
  now += ttlMs;
  queue.push(() => Response.json({
    ok: true,
    url: "/__vibesquad/try-frame/tok-relay/",
    expiresAt: new Date(now + ttlMs).toISOString(),
  }));
  props = { enabled: true, refreshKey: 5 };
  out = render();
  assert.equal(out.pending, true);
  assert.equal(out.relay, true);
  await settle();
  out = render();
  assert.equal(out.href, "/__vibesquad/try-frame/tok-relay/");
  assert.equal(out.pending, false);
  assert.equal(out.relay, true);
  assert.equal(out.expiresAt, now + ttlMs);

  now += ttlMs;
  globalThis.window = { location: { hostname: "127.0.0.1" } };
  queue.push(() => new Response(null, { status: 502 }));
  props = { enabled: true, refreshKey: 6 };
  out = render();
  assert.equal(out.pending, true);
  await settle();
  out = render();
  assert.equal(out.href, null);
  assert.equal(out.pending, false);
  assert.equal(out.relay, true);
});

test("Hub828 L4: TrySandboxedFrame fails closed (no iframe) if relay shim is missing/removed on a relay origin", async (t) => {
  const realWindow = globalThis.window;
  globalThis.window = { location: { href: "https://relay.example/", hostname: "relay.example" } };
  const runtime = createHookRuntime();
  t.after(() => {
    runtime.unmount();
    globalThis.window = realWindow;
    delete globalThis.__vsTryFrameHookRuntime;
    delete globalThis.__vsTryFrameRelay;
    delete globalThis.__vsTryFrameRelaySeen;
    delete globalThis.__vsTryFrameRemote;
  });

  const { shouldFailClosedTryFrame, TrySandboxedFrame } = await loadTryFrameStage(runtime);
  const src = `/__vibesquad/try-frame/${"A".repeat(32)}/`;

  // Pure decision helper checks
  assert.equal(shouldFailClosedTryFrame({ src, relayActive: false, isRemoteBuild: true, relaySessionSeen: false, pageHref: "https://relay.example/" }), true);
  assert.equal(shouldFailClosedTryFrame({ src, relayActive: false, isRemoteBuild: false, relaySessionSeen: true, pageHref: "https://relay.example/" }), true);
  assert.equal(shouldFailClosedTryFrame({ src: "/__vibesquad/try-frame/short/", relayActive: true, isRemoteBuild: true, relaySessionSeen: true, pageHref: "https://relay.example/" }), true);
  assert.equal(shouldFailClosedTryFrame({ src, relayActive: true, isRemoteBuild: true, relaySessionSeen: true, pageHref: "https://relay.example/" }), false);
  assert.equal(shouldFailClosedTryFrame({ src, relayActive: false, isRemoteBuild: false, relaySessionSeen: false, pageHref: "http://127.0.0.1:4180/" }), false);
  assert.equal(shouldFailClosedTryFrame({ src: "http://127.0.0.1:5173/", relayActive: false, isRemoteBuild: true, relaySessionSeen: true, pageHref: "https://relay.example/" }), false);

  // Rendered element: remote build with shim missing -> unavailable div, NO iframe.
  globalThis.__vsTryFrameRelay = false;
  globalThis.__vsTryFrameRemote = true;
  globalThis.__vsTryFrameRelaySeen = false;
  const remoteNoShim = TrySandboxedFrame({ src, title: "Build" });
  assert.equal(remoteNoShim.type, "div");
  assert.equal(remoteNoShim.props["data-relay-state"], "unavailable");

  // Rendered element: non-remote build after shim was uninstalled -> unavailable div, NO iframe.
  globalThis.__vsTryFrameRemote = false;
  globalThis.__vsTryFrameRelaySeen = true;
  const uninstalledShim = TrySandboxedFrame({ src, title: "Build" });
  assert.equal(uninstalledShim.type, "div");
  assert.equal(uninstalledShim.props["data-relay-state"], "unavailable");

  // Rendered element: normal LAN session (never remote, never had relay shim) -> renders DirectTrySandboxedFrame.
  globalThis.__vsTryFrameRemote = false;
  globalThis.__vsTryFrameRelaySeen = false;
  const lanFrame = TrySandboxedFrame({ src, title: "Build" });
  assert.equal(typeof lanFrame.type, "function");
  assert.equal(lanFrame.type.name, "DirectTrySandboxedFrame");
});
