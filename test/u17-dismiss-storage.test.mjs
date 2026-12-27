import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  SESSION_ONLY_DISMISS_NOTICE,
  attentionStorageStatus,
  clearUnreadLocal,
  dismissLocal,
  dismissManyLocal,
  isAttentionStorageUnavailable,
  isLocallyHidden,
  loadAttentionLocal,
  markUnreadLocal,
  resetAttentionLocal,
  snapshotAttentionLocal,
  snoozeLocal,
  subscribeAttentionLocal,
  subscribeAttentionStorageFailure,
} from "../src/attentionLocal.ts";

function withLocalStorage(storage, fn) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  if (storage === undefined) {
    Object.defineProperty(globalThis, "localStorage", { value: undefined, configurable: true, writable: true });
  } else {
    Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
  }
  try {
    return fn();
  } finally {
    if (prev) Object.defineProperty(globalThis, "localStorage", prev);
    else delete globalThis.localStorage;
  }
}

function memoryStorage() {
  const data = new Map();
  return {
    data,
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => void data.set(k, String(v)),
    removeItem: (k) => void data.delete(k),
  };
}

function throwingStorage(errName, errMessage) {
  return {
    getItem: () => null,
    setItem: () => {
      const err = new Error(errMessage);
      err.name = errName;
      throw err;
    },
    removeItem: () => {},
  };
}

test("idea-3509: normal localStorage persists dismissLocal/snoozeLocal with no unavailable warning", () => {
  resetAttentionLocal();
  const storage = memoryStorage();
  const failures = [];
  subscribeAttentionStorageFailure((kind) => failures.push(kind));

  withLocalStorage(storage, () => {
    const r1 = dismissLocal("err-1", "boom");
    assert.deepEqual(r1, { persisted: true });
    assert.equal(isLocallyHidden("err-1", "boom"), true);
    assert.equal(isAttentionStorageUnavailable(), false);
    assert.equal(attentionStorageStatus(), "ok");

    const future = Date.now() + 60_000;
    const r2 = snoozeLocal("err-2", future);
    assert.deepEqual(r2, { persisted: true });
    assert.equal(isLocallyHidden("err-2", "anything"), true);
    assert.equal(isAttentionStorageUnavailable(), false);
    assert.equal(attentionStorageStatus(), "ok");
    assert.deepEqual(failures, []);

    const saved = JSON.parse(storage.getItem("vs.attention-local.v1"));
    assert.equal(saved.dismissed["err-1"], "boom");
    assert.equal(saved.snoozed["err-2"], future);
  });
});

test("idea-3509: missing localStorage still hides in-memory and flags storage unavailable", () => {
  resetAttentionLocal();
  const failures = [];
  let updates = 0;
  subscribeAttentionStorageFailure((kind) => failures.push(kind));
  subscribeAttentionLocal(() => updates++);

  withLocalStorage(undefined, () => {
    const res = dismissLocal("err-miss", "boom");
    assert.deepEqual(res, { persisted: false });
    assert.equal(isLocallyHidden("err-miss", "boom"), true);
    assert.equal(isAttentionStorageUnavailable(), true);
    assert.equal(attentionStorageStatus(), "unavailable");
    assert.deepEqual(failures, ["hide"]);
    assert.equal(updates, 1);

    const snoozeRes = snoozeLocal("err-snooze", Date.now() + 60_000);
    assert.deepEqual(snoozeRes, { persisted: false });
    assert.equal(isLocallyHidden("err-snooze", "x"), true);
    assert.deepEqual(failures, ["hide", "hide"]);
  });
});

for (const [name, msg] of [
  ["QuotaExceededError", "quota exceeded"],
  ["SecurityError", "storage blocked"],
]) {
  test(`idea-3509: setItem throwing ${name} still hides in-memory and flags unavailable`, () => {
    resetAttentionLocal();
    const failures = [];
    subscribeAttentionStorageFailure((kind) => failures.push(kind));

    withLocalStorage(throwingStorage(name, msg), () => {
      const res = dismissLocal("err-throw", "crash");
      assert.deepEqual(res, { persisted: false });
      assert.equal(isLocallyHidden("err-throw", "crash"), true);
      assert.equal(isAttentionStorageUnavailable(), true);
      assert.equal(attentionStorageStatus(), "unavailable");
      assert.deepEqual(failures, ["hide"]);

      markUnreadLocal("u-1");
      assert.deepEqual(failures, ["hide", "update"], "markUnreadLocal should not emit a 'hide' failure");
    });
  });
}

test("idea-3509: recovery clears unavailable flag when a later save() succeeds", () => {
  resetAttentionLocal();
  let updates = 0;
  subscribeAttentionLocal(() => updates++);

  withLocalStorage(throwingStorage("QuotaExceededError", "full"), () => {
    assert.deepEqual(dismissLocal("err-a", "boom"), { persisted: false });
    assert.equal(isAttentionStorageUnavailable(), true);
    assert.equal(attentionStorageStatus(), "unavailable");
  });

  const storage = memoryStorage();
  withLocalStorage(storage, () => {
    const prevUpdates = updates;
    const res = dismissLocal("err-b", "boom2");
    assert.deepEqual(res, { persisted: true });
    assert.equal(isAttentionStorageUnavailable(), false);
    assert.equal(attentionStorageStatus(), "ok");
    assert.ok(updates > prevUpdates, "subscribers notified on recovery");

    const saved = JSON.parse(storage.getItem("vs.attention-local.v1"));
    assert.equal(saved.dismissed["err-a"], "boom");
    assert.equal(saved.dismissed["err-b"], "boom2");

    // Also verify clearUnreadLocal recovery path
    markUnreadLocal("u-rec");
    assert.equal(isAttentionStorageUnavailable(), false);
    clearUnreadLocal("u-rec");
    assert.equal(isAttentionStorageUnavailable(), false);
  });
});

test("idea-3509: throwing getItem at module load does not crash and marks storage unavailable", () => {
  const modUrl = new URL("../src/attentionLocal.ts", import.meta.url).href;
  const script = `
    Object.defineProperty(globalThis, "localStorage", {
      value: {
        getItem() { const e = new Error("blocked"); e.name = "SecurityError"; throw e; },
        setItem() { const e = new Error("blocked"); e.name = "SecurityError"; throw e; },
      },
      configurable: true,
    });
    const m = await import(${JSON.stringify(modUrl)});
    if (!m.isAttentionStorageUnavailable()) process.exit(2);
    if (m.attentionStorageStatus() !== "unavailable") process.exit(3);
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", script], { stdio: "pipe" });
});

test("idea-3509: UI callers surface session-only notice via global toast and inline banners", () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  assert.match(SESSION_ONLY_DISMISS_NOTICE, /session only/i);
  assert.match(SESSION_ONLY_DISMISS_NOTICE, /storage/i);
  assert.match(SESSION_ONLY_DISMISS_NOTICE, /reload/i);

  const app = read("src/App.tsx");
  assert.match(app, /subscribeAttentionStorageFailure/);
  assert.match(app, /showPinToast\(SESSION_ONLY_DISMISS_NOTICE/);

  for (const file of [
    "src/FeatureTimelineView.tsx",
    "src/BoringInbox.tsx",
    "src/AttentionList.tsx",
    "src/SquadQueue.tsx",
  ]) {
    const src = read(file);
    assert.match(src, /isAttentionStorageUnavailable/, file);
    assert.match(src, /SESSION_ONLY_DISMISS_NOTICE/, file);
  }
});

test("round 13 M3: dismissManyLocal saves once, moves re-dismissed entries to newest, and caps dismissed at 2000 (snoozed/unread at 200)", () => {
  resetAttentionLocal();
  let writes = 0;
  const st = memoryStorage();
  const countingStorage = {
    ...st,
    setItem: (k, v) => { writes++; st.setItem(k, v); },
  };
  withLocalStorage(countingStorage, () => {
    const now = Date.now();
    // Seed 2000 dismissed entries with "old-a" first (oldest) and "old-b" second.
    const seeded = {};
    seeded["old-a"] = "s1";
    for (let i = 1; i < 2000; i++) seeded[`fill-${i}`] = "s";
    loadAttentionLocal(JSON.stringify({ snoozed: {}, dismissed: seeded, unread: [] }), now);
    // Re-dismiss old-a together with brand new new-b in ONE call -> single save, old-a moves to newest and is NOT evicted.
    writes = 0;
    const res = dismissManyLocal([
      { id: "old-a", signature: "s1" },
      { id: "new-b", signature: "s2" },
    ]);
    assert.equal(res.persisted, true);
    assert.equal(writes, 1, "dismissManyLocal must persist in exactly one save");
    const snap = snapshotAttentionLocal(now);
    assert.equal(Object.keys(snap.dismissed).length, 2000);
    assert.equal(snap.dismissed["old-a"], "s1", "re-dismissed entry must not be evicted");
    assert.equal(snap.dismissed["new-b"], "s2");
    assert.equal(snap.dismissed["fill-1"], undefined, "oldest untouched entry should be evicted instead");

    // Verify snoozed and unread still cap at 200.
    const snoozedSeed = {};
    for (let i = 0; i < 250; i++) snoozedSeed[`sn-${i}`] = now + 60_000;
    loadAttentionLocal(JSON.stringify({ snoozed: snoozedSeed, dismissed: {}, unread: Array.from({ length: 250 }, (_, i) => `un-${i}`) }), now);
    const snapCaps = snapshotAttentionLocal(now);
    assert.equal(Object.keys(snapCaps.snoozed).length, 200);
    assert.equal(snapCaps.unread.length, 200);
  });
  resetAttentionLocal();
});
