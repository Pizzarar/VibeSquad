// What a build served by branch-preview-serve.mjs gets when (and only when) it is opened inside a frame, as the Try page does.
// The frame is sandboxed with no origin of its own, so storage and service workers are stood in for. The script tells the Try page where
// the owner is (address and scroll), goes back there on request, holds the picture still while the owner draws on it,
// and forwards localStorage + IDBFS (/userfs) save data to the parent page via postMessage (vsTrySave: 1) without relaxing the sandbox.
function bridge(basePath) {
  if (window.parent === window) return;
  const base = typeof basePath === "string" && basePath.endsWith("/") ? basePath.slice(0, -1) : (basePath || "");
  const SAVE_KEY_RE = /^[A-Za-z0-9._/-]{1,120}$/;
  const validKey = k => typeof k === "string" && SAVE_KEY_RE.test(k) && !k.startsWith("/") && !k.endsWith("/") && !k.includes("..") && !k.includes("//") && !k.split("/").some(s => !s || s === "." || s === ".." || s === "__proto__" || s === "constructor" || s === "prototype");
  const savedKv = new Map();
  const idbDbs = new Map(); // dbName -> Map<path, { timestamp, mode, contents? }>
  let saveReadOnly = false;
  let flushTimer = null;
  let resolveHydrated;
  const hydratedReady = new Promise(resolve => { resolveHydrated = resolve; });
  let hydratedDone = false;
  const finishHydrate = () => {
    if (hydratedDone) return;
    hydratedDone = true;
    resolveHydrated();
  };
  // Never hang a game boot forever if the parent does not implement vsTrySave.
  setTimeout(finishHydrate, 1500);

  const ensureIdbMap = name => {
    const key = String(name || "/userfs");
    let map = idbDbs.get(key);
    if (!map) { map = new Map(); idbDbs.set(key, map); }
    return map;
  };
  const hydrateIdbFile = (relKey, buffer) => {
    if (!validKey(relKey)) return;
    const absPath = "/" + relKey;
    const mount = "/" + relKey.split("/")[0];
    const map = ensureIdbMap(mount);
    const parts = relKey.split("/");
    let cur = "";
    for (let i = 0; i < parts.length - 1; i++) {
      cur += "/" + parts[i];
      if (!map.has(cur)) map.set(cur, { timestamp: new Date(), mode: 16877 });
    }
    map.set(absPath, { timestamp: new Date(), mode: 33206, contents: new Uint8Array(buffer) });
  };
  const collectFiles = () => {
    const files = Object.create(null);
    for (const map of idbDbs.values()) {
      for (const [absPath, entry] of map.entries()) {
        if (!entry || !entry.contents || !(entry.contents instanceof Uint8Array)) continue;
        const rel = absPath.startsWith("/") ? absPath.slice(1) : absPath;
        if (!validKey(rel)) continue;
        files[rel] = entry.contents.slice(0).buffer;
      }
    }
    return files;
  };
  const sendSave = () => {
    if (flushTimer !== null) { clearTimeout(flushTimer); flushTimer = null; }
    if (saveReadOnly || !hydratedDone) return;
    const kv = Object.create(null);
    for (const [k, v] of savedKv.entries()) {
      if (validKey(k) && typeof v === "string") kv[k] = v;
    }
    const files = collectFiles();
    try {
      window.parent.postMessage({ vsTrySave: 1, op: "put", kv, files }, "*");
    } catch { /* Parent rejected or unavailable. */ }
  };
  const scheduleSave = () => {
    if (saveReadOnly || !hydratedDone) return;
    if (flushTimer !== null) return;
    flushTimer = setTimeout(sendSave, 500);
  };
  addEventListener("pagehide", sendSave);
  addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") sendSave(); });

  let localStorageShimmed = false;
  for (const name of ["localStorage", "sessionStorage"]) {
    try { void window[name]; } catch {
      const kept = name === "localStorage" ? savedKv : new Map();
      const touch = name === "localStorage" ? scheduleSave : () => {};
      if (name === "localStorage") localStorageShimmed = true;
      Object.defineProperty(window, name, { configurable: true, value: {
        getItem: k => kept.get(String(k)) ?? null,
        setItem: (k, v) => { kept.set(String(k), String(v)); touch(); },
        removeItem: k => { kept.delete(String(k)); touch(); },
        clear: () => { kept.clear(); touch(); },
        key: i => [...kept.keys()][i] ?? null,
        get length() { return kept.size; },
      } });
    }
  }

  // Minimal in-memory IndexedDB shim for Emscripten/Godot IDBFS inside opaque-origin sandboxed iframes.
  const makeRequest = () => {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
    return req;
  };
  const fire = (req, fn) => {
    setTimeout(() => { if (typeof req[fn] === "function") req[fn]({ target: req }); }, 0);
  };
  const makeFakeIdb = () => {
    const makeStore = (map, readOnly) => {
      const txRef = { current: null };
      const store = {
        indexNames: { contains: n => n === "timestamp" },
        createIndex: () => ({}),
        index: () => ({
          openKeyCursor: () => {
            const req = makeRequest();
            const keys = [...map.keys()];
            let i = 0;
            const step = () => {
              if (i >= keys.length) {
                req.result = null;
                if (typeof req.onsuccess === "function") req.onsuccess({ target: req });
                return;
              }
              const key = keys[i++];
              const entry = map.get(key);
              req.result = {
                primaryKey: key,
                key: entry?.timestamp instanceof Date ? entry.timestamp : new Date(),
                continue: () => setTimeout(step, 0),
              };
              if (typeof req.onsuccess === "function") req.onsuccess({ target: req });
            };
            setTimeout(step, 0);
            return req;
          },
        }),
        get: key => {
          const req = makeRequest();
          req.result = map.get(String(key));
          fire(req, "onsuccess");
          return req;
        },
        put: (value, key) => {
          const req = makeRequest();
          if (readOnly) { req.error = new Error("ReadOnlyError"); fire(req, "onerror"); return req; }
          let copy = value;
          if (value && typeof value === "object") {
            let bytes;
            if (value.contents !== undefined) {
              bytes = ArrayBuffer.isView(value.contents)
                ? new Uint8Array(value.contents.buffer.slice(value.contents.byteOffset, value.contents.byteOffset + value.contents.byteLength))
                : value.contents instanceof ArrayBuffer
                  ? new Uint8Array(value.contents.slice(0))
                  : new Uint8Array(value.contents);
            }
            copy = {
              timestamp: value.timestamp instanceof Date ? value.timestamp : new Date(),
              mode: Number(value.mode) || 33206,
              ...(bytes !== undefined ? { contents: bytes } : {}),
            };
          }
          map.set(String(key), copy);
          if (copy && copy.contents) scheduleSave();
          req.result = String(key);
          fire(req, "onsuccess");
          txRef.current?.__touch();
          return req;
        },
        delete: key => {
          const req = makeRequest();
          if (readOnly) { req.error = new Error("ReadOnlyError"); fire(req, "onerror"); return req; }
          map.delete(String(key));
          scheduleSave();
          fire(req, "onsuccess");
          txRef.current?.__touch();
          return req;
        },
      };
      return { store, txRef };
    };
    return {
      open: (name, version) => {
        const req = makeRequest();
        hydratedReady.then(() => {
          const map = ensureIdbMap(name);
          const makeTx = mode => {
            const { store, txRef } = makeStore(map, mode === "readonly");
            let completeScheduled = false;
            const tx = {
              onerror: null,
              oncomplete: null,
              onabort: null,
              objectStore: () => store,
              __touch: () => {
                if (completeScheduled) return;
                completeScheduled = true;
                setTimeout(() => { if (typeof tx.oncomplete === "function") tx.oncomplete({ target: tx }); }, 15);
              },
            };
            txRef.current = tx;
            setTimeout(() => { if (!completeScheduled && typeof tx.oncomplete === "function") tx.oncomplete({ target: tx }); }, 25);
            return tx;
          };
          const upgradeTx = makeTx("readwrite");
          const db = {
            name: String(name || "/userfs"),
            version: Number(version) || 1,
            objectStoreNames: { contains: n => n === "FILE_DATA" },
            createObjectStore: () => makeStore(map, false).store,
            close: () => {},
            transaction: (_stores, mode) => makeTx(mode),
          };
          req.result = db;
          req.transaction = upgradeTx;
          if (typeof req.onupgradeneeded === "function") req.onupgradeneeded({ target: req });
          if (typeof req.onsuccess === "function") req.onsuccess({ target: req });
        });
        return req;
      },
    };
  };
  let needsIdbShim = false;
  try {
    // In Chromium sandbox="allow-scripts" (no allow-same-origin), reading window.indexedDB succeeds
    // and only .open() rejects with SecurityError — so detect opaque origin ("null") explicitly.
    if (window.origin === "null" || (typeof location === "object" && location.origin === "null")) {
      needsIdbShim = true;
    } else {
      const idb = window.indexedDB;
      if (!idb || typeof idb.open !== "function") needsIdbShim = true;
    }
  } catch {
    needsIdbShim = true;
  }
  if (needsIdbShim) {
    Object.defineProperty(window, "indexedDB", { configurable: true, value: makeFakeIdb() });
  }
  // Ask parent for hydrated save snapshot before game code runs.
  try { window.parent.postMessage({ vsTrySave: 1, op: "load" }, "*"); } catch { finishHydrate(); }

  try { void navigator.serviceWorker; } catch {
    const none = { controller: null, ready: new Promise(() => {}), register: () => Promise.reject(new Error("Not available while trying a build")),
      getRegistration: async () => undefined, getRegistrations: async () => [], addEventListener() {}, removeEventListener() {} };
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: none });
  }
  const real = window.requestAnimationFrame.bind(window), cancel = window.cancelAnimationFrame.bind(window);
  const frames = new Map();
  let next = 0, frozen = false, paused = [];
  const ask = (id, run) => frames.set(id, { run, real: frozen ? null : real(at => { frames.delete(id); run(at); }) });
  window.requestAnimationFrame = run => { ask(++next, run); return next; };
  window.cancelAnimationFrame = id => { const frame = frames.get(id); frames.delete(id); if (frame?.real != null) cancel(frame.real); };
  function freeze(on) {
    if (on === frozen) return;
    frozen = on;
    if (on) {
      for (const frame of frames.values()) { if (frame.real !== null) cancel(frame.real); frame.real = null; }
      const media = [...document.querySelectorAll("audio, video")].filter(item => !item.paused);
      const moving = document.getAnimations().filter(item => item.playState === "running");
      paused = [...media, ...moving];
      for (const item of paused) item.pause();
    } else {
      for (const [id, frame] of [...frames]) ask(id, frame.run);
      for (const item of paused) { try { item.play()?.catch?.(() => {}); } catch { /* It ended meanwhile. */ } }
      paused = [];
    }
  }
  let last = "";
  const tell = () => {
    let p = location.pathname;
    if (base && (p === base || p.startsWith(base + "/"))) p = p.slice(base.length) || "/";
    const place = p + location.search + location.hash;
    const at = { vsTry: 1, place, scroll: [Math.round(scrollX), Math.round(scrollY)] };
    if (JSON.stringify(at) === last) return;
    last = JSON.stringify(at);
    window.parent.postMessage(at, "*");
  };
  addEventListener("message", event => {
    if (event.source !== window.parent) return;
    if (event.data?.vsTrySave === 1 && event.data.op === "hydrated" && !hydratedDone) {
      saveReadOnly = event.data.readOnly === true;
      if (event.data.kv && typeof event.data.kv === "object") {
        for (const [k, v] of Object.entries(event.data.kv)) {
          if (validKey(k) && typeof v === "string") savedKv.set(k, v);
        }
      }
      if (event.data.files && typeof event.data.files === "object") {
        for (const [k, v] of Object.entries(event.data.files)) {
          if (validKey(k) && (v instanceof ArrayBuffer || v instanceof Uint8Array)) hydrateIdbFile(k, v instanceof Uint8Array ? v.slice(0).buffer : v);
        }
      }
      finishHydrate();
      return;
    }
    if (event.data?.vsTry !== 1) return;
    if (typeof event.data.freeze === "boolean") freeze(event.data.freeze);
    if (Array.isArray(event.data.scroll)) {
      const [x, y] = event.data.scroll.map(Number);
      const until = Date.now() + 3000;
      // The page may still be growing, so keep trying until it is tall enough.
      const go = () => { scrollTo(x, y); if (Math.abs(scrollY - y) > 2 && Date.now() < until) setTimeout(go, 100); else tell(); };
      go();
    }
  });
  addEventListener("load", tell);
  setInterval(tell, 250);
  void localStorageShimmed;
}

/** Put the script ahead of everything else the page runs. */
export function withTryPlace(html, { basePath = "" } = {}) {
  const script = `<script>(${bridge})(${JSON.stringify(basePath)})</script>`;
  const head = /<head[^>]*>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  return head ? html.slice(0, head.index + head[0].length) + script + html.slice(head.index + head[0].length) : script + html;
}
