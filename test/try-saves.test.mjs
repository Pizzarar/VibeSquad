import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { withTryPlace } from "../server/try-place.mjs";
import {
  buildHydratedMessage,
  createTrySaveHandler,
  isValidSaveKey,
  TRY_SAVE_LIMITS,
  validateTrySavePayload,
} from "../src/trySaveVault.ts";

function makeMemoryStore() {
  const data = new Map();
  return {
    data,
    async get(key) {
      return data.get(key) ?? null;
    },
    async put(key, snapshot) {
      data.set(key, snapshot);
    },
    async delete(key) {
      data.delete(key);
    },
  };
}

function makeFakeWindow() {
  const sent = [];
  return {
    sent,
    postMessage(msg, targetOrigin) {
      sent.push({ msg, targetOrigin });
    },
  };
}

test("isValidSaveKey allows clean relative keys and rejects traversal, slashes, prototype keys, and odd names", () => {
  for (const good of ["slot1", "userfs/app_userdata/My-Game/save.json", "a_b.c/d-1.bin", "k"]) {
    assert.equal(isValidSaveKey(good), true, `expected valid: ${good}`);
  }
  for (const bad of [
    "",
    "/leading/slash",
    "trailing/",
    "a//b",
    "../escape",
    "userfs/../secret",
    "__proto__",
    "userfs/__proto__/x",
    "constructor",
    "prototype",
    "has space",
    "<script>alert(1)</script>",
    "a\0b",
    "a\\b",
    "x".repeat(TRY_SAVE_LIMITS.maxKeyLen + 1),
    null,
    123,
  ]) {
    assert.equal(isValidSaveKey(bad), false, `expected invalid: ${String(bad)}`);
  }
});

test("hostile-build defense: wrong source, oversized, too many entries, odd names, wrong types, another project, rate limit, compare read-only", async () => {
  const store = makeMemoryStore();
  // Seed another project's save to verify strict isolation.
  await store.put("other-project", {
    updatedAt: 1,
    kv: { secret: "other-project-data" },
    files: { "userfs/other.bin": new Uint8Array([9, 8, 7]) },
  });

  const mainWin = makeFakeWindow();
  const compareWin = makeFakeWindow();
  const attackerWin = makeFakeWindow();
  let clock = 10_000;

  const handler = createTrySaveHandler({
    projectId: "Demo-Proj",
    store,
    getMainWindow: () => mainWin,
    getCompareWindow: () => compareWin,
    now: () => clock,
  });

  // 1. Wrong event.source (attacker / popup / unrelated window) is ignored completely.
  assert.equal(await handler.handleMessage({ source: attackerWin, data: { vsTrySave: 1, op: "load" } }), "ignored");
  assert.equal(attackerWin.sent.length, 0, "wrong source must never receive hydrated data");
  assert.equal(await handler.handleMessage({ source: attackerWin, data: { vsTrySave: 1, op: "put", kv: { a: "1" } } }), "ignored");
  assert.equal(store.data.has("demo-proj"), false);

  // 2. Hydration isolates per project (ignores spoofed projectId in message).
  assert.equal(await handler.handleMessage({ source: mainWin, data: { vsTrySave: 1, op: "load", projectId: "other-project", project: "other-project" } }), "hydrated");
  assert.equal(mainWin.sent.length, 1);
  assert.deepEqual(mainWin.sent[0].msg.kv, {});
  assert.deepEqual(mainWin.sent[0].msg.files, {});
  assert.equal(mainWin.sent[0].msg.readOnly, false);

  // 3. Put with spoofed projectId writes strictly under parent's project key, never other-project.
  const saveBytes = new Uint8Array([1, 2, 3, 4]).buffer;
  assert.equal(await handler.handleMessage({
    source: mainWin,
    data: { vsTrySave: 1, op: "put", projectId: "other-project", kv: { slot: "ok" }, files: { "userfs/save.bin": saveBytes } },
  }), "saved");
  assert.equal(store.data.get("other-project").kv.secret, "other-project-data", "other project untouched");
  assert.equal(store.data.get("demo-proj").kv.slot, "ok");
  assert.deepEqual([...store.data.get("demo-proj").files["userfs/save.bin"]], [1, 2, 3, 4]);

  // 4. Rate limit drops rapid writes within 500 ms.
  clock += 100;
  assert.equal(await handler.handleMessage({ source: mainWin, data: { vsTrySave: 1, op: "put", kv: { slot: "spam" } } }), "dropped");
  assert.equal(store.data.get("demo-proj").kv.slot, "ok");

  // 5. Compare iframe can load (read-only) but NEVER write.
  assert.equal(await handler.handleMessage({ source: compareWin, data: { vsTrySave: 1, op: "load" } }), "hydrated");
  assert.equal(compareWin.sent[0].msg.readOnly, true);
  assert.equal(compareWin.sent[0].msg.kv.slot, "ok");
  clock += 1000;
  assert.equal(await handler.handleMessage({ source: compareWin, data: { vsTrySave: 1, op: "put", kv: { slot: "corrupted" } } }), "dropped");
  assert.equal(store.data.get("demo-proj").kv.slot, "ok", "compare view cannot overwrite save");

  // 6. Oversized single entry (>512 KiB) dropped.
  clock += 1000;
  assert.equal(await handler.handleMessage({
    source: mainWin,
    data: { vsTrySave: 1, op: "put", kv: { big: "a".repeat(TRY_SAVE_LIMITS.maxEntryBytes + 1) } },
  }), "dropped");
  assert.equal(validateTrySavePayload({ files: { "userfs/big.bin": new Uint8Array(TRY_SAVE_LIMITS.maxEntryBytes + 1) } }).ok, false);

  // 7. Oversized total payload (>2 MiB across entries) dropped.
  const five12k = new Uint8Array(TRY_SAVE_LIMITS.maxEntryBytes);
  assert.equal(validateTrySavePayload({
    files: { a: five12k, b: five12k, c: five12k, d: five12k, e: new Uint8Array(1) },
  }).ok, false);

  // 8. Too many entries (>64) dropped.
  const tooMany = {};
  for (let i = 0; i <= TRY_SAVE_LIMITS.maxEntries; i++) tooMany[`k${i}`] = "x";
  assert.equal(validateTrySavePayload({ kv: tooMany }).reason, "too-many-entries");

  // 9. Odd/dangerous keys and non-string/non-binary values dropped.
  assert.equal(validateTrySavePayload({ kv: { "../evil": "1" } }).reason, "bad-key");
  assert.equal(validateTrySavePayload({ kv: { "<img src=x>": "1" } }).reason, "bad-key");
  assert.equal(validateTrySavePayload({ kv: JSON.parse('{"__proto__":"1"}') }).reason, "bad-key");
  assert.equal(validateTrySavePayload({ kv: { ok: { nested: true } } }).reason, "bad-kv-value");
  assert.equal(validateTrySavePayload({ kv: { ok: 42 } }).reason, "bad-kv-value");
  assert.equal(validateTrySavePayload({ files: { "a.bin": "not-binary" } }).reason, "bad-file-value");
  assert.equal(validateTrySavePayload({ files: { "a.bin": () => {} } }).reason, "bad-file-value");
  assert.equal(validateTrySavePayload("not-an-object").reason, "bad-payload");

  // 10. Hydrated message sanitizes snapshots and clones ArrayBuffers cleanly.
  const hydrated = buildHydratedMessage({
    updatedAt: 2,
    kv: { good: "yes", "../bad": "no" },
    files: { "userfs/a.bin": new Uint8Array([7, 8]) },
  });
  assert.deepEqual(Object.keys(hydrated.kv), ["good"]);
  assert.ok(hydrated.files["userfs/a.bin"] instanceof ArrayBuffer);
  assert.deepEqual([...new Uint8Array(hydrated.files["userfs/a.bin"])], [7, 8]);
});

test("rapid switch drops trailing put before load and stale saveToken on reused WindowProxy", async () => {
  const store = makeMemoryStore();
  const sharedWin = makeFakeWindow();
  let clock = 50_000;

  // Build A loads and receives saveToken A.
  const handlerA = createTrySaveHandler({
    projectId: "proj-a",
    store,
    getMainWindow: () => sharedWin,
    requireSaveToken: true,
    now: () => clock,
  });
  assert.equal(await handlerA.handleMessage({ source: sharedWin, data: { vsTrySave: 1, op: "load" } }), "hydrated");
  const tokenA = sharedWin.sent.at(-1).msg.saveToken;
  assert.ok(typeof tokenA === "string" && tokenA.length > 0);

  // Switch rapidly to Build B on the exact same WindowProxy.
  const handlerB = createTrySaveHandler({
    projectId: "proj-b",
    store,
    getMainWindow: () => sharedWin,
    requireSaveToken: true,
    now: () => clock,
  });
  // Trailing put from A BEFORE B sends load must be dropped.
  clock += 1000;
  assert.equal(await handlerB.handleMessage({ source: sharedWin, data: { vsTrySave: 1, op: "put", saveToken: tokenA, kv: { leaked: "1" } } }), "dropped");
  assert.equal(store.data.has("proj-b"), false);

  // Build B loads and gets a fresh saveToken B.
  assert.equal(await handlerB.handleMessage({ source: sharedWin, data: { vsTrySave: 1, op: "load" } }), "hydrated");
  const tokenB = sharedWin.sent.at(-1).msg.saveToken;
  assert.notEqual(tokenB, tokenA);

  // Delayed trailing put from A (with tokenA) AFTER B loaded must still be dropped!
  clock += 1000;
  assert.equal(await handlerB.handleMessage({ source: sharedWin, data: { vsTrySave: 1, op: "put", saveToken: tokenA, kv: { leaked: "2" } } }), "dropped");
  assert.equal(store.data.has("proj-b"), false);

  // Put missing saveToken is dropped when requireSaveToken is true.
  clock += 1000;
  assert.equal(await handlerB.handleMessage({ source: sharedWin, data: { vsTrySave: 1, op: "put", kv: { leaked: "3" } } }), "dropped");
  assert.equal(store.data.has("proj-b"), false);

  // Legitimate put with tokenB succeeds.
  clock += 1000;
  assert.equal(await handlerB.handleMessage({ source: sharedWin, data: { vsTrySave: 1, op: "put", saveToken: tokenB, kv: { own: "yes" } } }), "saved");
  assert.equal(store.data.get("proj-b").kv.own, "yes");
  assert.equal(store.data.get("proj-b").kv.leaked, undefined);
});

test("isSaveAllowed stops both save reads and writes on self-navigation/teardown (including mid-flight load)", async () => {
  const baseStore = makeMemoryStore();
  let releaseGet;
  let blockNextGet = false;
  const store = {
    get: async (k) => {
      if (blockNextGet) {
        blockNextGet = false;
        await new Promise((resolve) => { releaseGet = resolve; });
      }
      return baseStore.get(k);
    },
    put: (k, v) => baseStore.put(k, v),
    delete: (k) => baseStore.delete(k),
  };
  const win = makeFakeWindow();
  let allowed = true;
  const handler = createTrySaveHandler({
    projectId: "proj-gate",
    store,
    getMainWindow: () => win,
    isSaveAllowed: () => allowed,
    requireSaveToken: true,
  });

  // Normal load succeeds while allowed.
  assert.equal(await handler.handleMessage({ source: win, data: { vsTrySave: 1, op: "load" } }), "hydrated");
  const token = win.sent.at(-1).msg.saveToken;

  // Frame reloads itself -> allowed flips false -> both load and put are dropped.
  allowed = false;
  const sentBefore = win.sent.length;
  assert.equal(await handler.handleMessage({ source: win, data: { vsTrySave: 1, op: "load" } }), "dropped");
  assert.equal(await handler.handleMessage({ source: win, data: { vsTrySave: 1, op: "put", saveToken: token, kv: { bad: "1" } } }), "dropped");
  assert.equal(win.sent.length, sentBefore, "dropped load must not post hydrated back to frame");
  assert.equal(baseStore.data.has("proj-gate"), false);

  // Mid-flight load that was allowed when sent must still be dropped if frame reloads before store.get resolves.
  allowed = true;
  blockNextGet = true;
  const pendingLoad = handler.handleMessage({ source: win, data: { vsTrySave: 1, op: "load" } });
  allowed = false;
  releaseGet();
  assert.equal(await pendingLoad, "dropped");
  assert.equal(win.sent.length, sentBefore, "mid-flight revoked load must not post hydrated");
});

test("try-place bridge checks event.source, hydrates localStorage + IDBFS, and flushes writes back to parent", async () => {
  const html = withTryPlace("<head></head><body></body>", { basePath: "/__vibesquad/try-frame/tok/" });
  const match = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(match, "bridge script injected");

  const posted = [];
  const listeners = new Map();
  const parentWin = {
    postMessage(msg) { posted.push(msg); },
  };
  const timers = [];
  const trackTimeout = (fn, ms) => { const id = setTimeout(fn, ms); timers.push(id); return id; };
  const win = {
    parent: parentWin,
    location: { pathname: "/__vibesquad/try-frame/tok/", search: "", hash: "" },
    scrollX: 0,
    scrollY: 0,
    scrollTo() {},
    document: { visibilityState: "visible", querySelectorAll: () => [], getAnimations: () => [] },
    requestAnimationFrame: cb => trackTimeout(() => cb(0), 1000),
    cancelAnimationFrame: id => clearTimeout(id),
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    setTimeout: trackTimeout,
    clearTimeout,
    setInterval: () => 0,
    Date,
    Object,
    Array,
    Map,
    Set,
    Promise,
    Uint8Array,
    ArrayBuffer,
    Number,
    String,
    Boolean,
    JSON,
    Math,
    Error,
  };
  Object.defineProperty(win, "localStorage", { get() { throw new Error("SecurityError"); }, configurable: true });
  Object.defineProperty(win, "sessionStorage", { get() { throw new Error("SecurityError"); }, configurable: true });
  Object.defineProperty(win, "indexedDB", { get() { throw new Error("SecurityError"); }, configurable: true });
  win.window = win;
  win.addEventListener = win.addEventListener;
  win.navigator = {};
  Object.defineProperty(win.navigator, "serviceWorker", { get() { throw new Error("SecurityError"); }, configurable: true });

  vm.runInNewContext(match[1], { ...win, addEventListener: win.addEventListener, location: win.location, document: win.document, navigator: win.navigator });

  // Bridge requests load on boot.
  assert.deepEqual({ ...posted[0] }, { vsTrySave: 1, op: "load" });

  // Message from WRONG source is ignored.
  for (const fn of listeners.get("message") ?? []) {
    fn({ source: {}, data: { vsTrySave: 1, op: "hydrated", kv: { hacked: "1" }, files: {} } });
  }
  assert.equal(win.localStorage.getItem("hacked"), null);

  // Hydrated message from parent populates both localStorage and IDBFS shim.
  const seeded = new Uint8Array([10, 20, 30]).buffer;
  for (const fn of listeners.get("message") ?? []) {
    fn({
      source: parentWin,
      data: { vsTrySave: 1, op: "hydrated", readOnly: false, kv: { score: "42" }, files: { "userfs/app_userdata/Demo/save.dat": seeded } },
    });
  }
  assert.equal(win.localStorage.getItem("score"), "42");

  // Open shimmed IndexedDB like Godot's IDBFS does, read hydrated file, write a new save, flush on pagehide.
  const db = await new Promise((resolve, reject) => {
    const req = win.indexedDB.open("/userfs", 21);
    req.onsuccess = e => resolve(e.target.result);
    req.onerror = e => reject(e.target.error);
  });
  const readEntry = await new Promise(resolve => {
    const store = db.transaction(["FILE_DATA"], "readonly").objectStore("FILE_DATA");
    const req = store.get("/userfs/app_userdata/Demo/save.dat");
    req.onsuccess = e => resolve(e.target.result);
  });
  assert.deepEqual([...readEntry.contents], [10, 20, 30]);

  // Write updated file through IDBFS store.put and flush via pagehide.
  await new Promise(resolve => {
    const store = db.transaction(["FILE_DATA"], "readwrite").objectStore("FILE_DATA");
    const req = store.put({ timestamp: new Date(), mode: 33206, contents: new Uint8Array([99, 100]) }, "/userfs/app_userdata/Demo/save.dat");
    req.onsuccess = () => resolve();
  });
  win.localStorage.setItem("score", "100");
  for (const fn of listeners.get("pagehide") ?? []) fn();

  const puts = posted.filter(m => m.vsTrySave === 1 && m.op === "put");
  assert.equal(puts.length >= 1, true, "pagehide flushes save put to parent");
  const lastPut = puts.at(-1);
  assert.equal(lastPut.kv.score, "100");
  assert.deepEqual([...new Uint8Array(lastPut.files["userfs/app_userdata/Demo/save.dat"])], [99, 100]);
  for (const id of timers) clearTimeout(id);
});

test("try-place installs IDB shim when opaque origin (Chromium sandbox where indexedDB property is readable but open() denies)", async () => {
  const html = withTryPlace("<head></head><body></body>", { basePath: "/__vibesquad/try-frame/tok/" });
  const match = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(match);
  const posted = [];
  const timers = [];
  const trackTimeout = (fn, ms) => { const id = setTimeout(fn, ms); timers.push(id); return id; };
  const parentWin = { postMessage(msg) { posted.push(msg); } };
  const win = {
    parent: parentWin,
    origin: "null",
    location: { pathname: "/__vibesquad/try-frame/tok/", search: "", hash: "", origin: "null" },
    scrollX: 0, scrollY: 0, scrollTo() {},
    document: { visibilityState: "visible", querySelectorAll: () => [], getAnimations: () => [] },
    requestAnimationFrame: cb => trackTimeout(() => cb(0), 1000),
    cancelAnimationFrame: id => clearTimeout(id),
    addEventListener: () => {},
    setTimeout: trackTimeout,
    clearTimeout,
    setInterval: () => 0,
    // Simulate Chromium: reading window.indexedDB succeeds, calling .open() throws SecurityError.
    indexedDB: { open() { throw new Error("SecurityError: access to the Indexed Database API is denied in this context."); } },
    Date, Object, Array, Map, Set, Promise, Uint8Array, ArrayBuffer, Number, String, Boolean, JSON, Math, Error,
  };
  win.window = win;
  win.navigator = {};
  vm.runInNewContext(match[1], win);

  const db = await new Promise((resolve, reject) => {
    const req = win.indexedDB.open("/userfs", 21);
    req.onsuccess = e => resolve(e.target.result);
    req.onerror = e => reject(e.target.error);
  });
  assert.equal(db.name, "/userfs");
  for (const id of timers) clearTimeout(id);
});
