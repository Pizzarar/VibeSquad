// idea-3578: decision page answer drafts (staged picks/replies, chat ask drafts, Note to all)
// must survive a page reload, clear immediately on send/dismiss, skip auto-staged leans,
// and treat storage errors as "no draft".
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { transformSync } from "rolldown/utils";

const ROOT = resolve(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "vs-bug-solid-3-decide-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const reactUrl = import.meta.resolve("react");

function makeStorage(initial = new Map()) {
  const data = new Map(initial);
  return {
    data,
    getItem(k) { return data.has(k) ? data.get(k) : null; },
    setItem(k, v) { data.set(k, String(v)); },
    removeItem(k) { data.delete(k); },
    clear() { data.clear(); },
  };
}

function makeWindow() {
  const listeners = new Map();
  return {
    addEventListener(ev, fn) {
      let s = listeners.get(ev);
      if (!s) listeners.set(ev, (s = new Set()));
      s.add(fn);
    },
    removeEventListener(ev, fn) { listeners.get(ev)?.delete(fn); },
    emit(ev, arg = { preventDefault() {} }) {
      for (const fn of listeners.get(ev) ?? []) fn(arg);
    },
  };
}

let loadSeq = 0;
async function loadDecisionDrafts(storage, win) {
  globalThis.localStorage = storage;
  globalThis.window = win;
  globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
  const sub = join(dir, `run-${++loadSeq}`);
  // Use dynamic import with separate compiled copy per reload so module-level memory resets cleanly.
  const { mkdirSync } = await import("node:fs");
  mkdirSync(sub, { recursive: true });
  const draftsCode = transformSync("drafts.ts", readFileSync(join(ROOT, "src", "drafts.ts"), "utf8"), { lang: "ts" }).code
    .replace(/from "react"/g, `from ${JSON.stringify(reactUrl)}`);
  writeFileSync(join(sub, "drafts.mjs"), draftsCode);
  const ddCode = transformSync("decisionDrafts.ts", readFileSync(join(ROOT, "src", "decisionDrafts.ts"), "utf8"), { lang: "ts" }).code
    .replace(/from "react"/g, `from ${JSON.stringify(reactUrl)}`)
    .replace(/from "\.\/drafts(?:\.ts)?"/g, 'from "./drafts.mjs"');
  writeFileSync(join(sub, "decisionDrafts.mjs"), ddCode);
  return import(pathToFileURL(join(sub, "decisionDrafts.mjs")).href);
}

test("idea-3578: owner decision drafts, chat ask drafts, and Note to all survive reload", async () => {
  const storage = makeStorage();
  const win1 = makeWindow();
  const d1 = await loadDecisionDrafts(storage, win1);

  d1.updateDecisionDrafts((cur) => ({
    ...cur,
    "ask-1": { choice: "reply", text: "Ship option B after Friday" },
    "ask-2": { choice: "alt:1", text: "Keep rollback ready" },
    "ask-auto": { choice: "lean" },
  }));
  // Auto-staged lean must NOT survive reload.
  d1.updateDecisionDrafts((cur) => ({ ...cur, "ask-auto": { choice: "lean" } }), { auto: true });
  d1.setChatAskDraft("chat-ask-1", "Hold until Monday");
  d1.setDecisionNote("Batch note for all teams");

  // Simulate reload flush (beforeunload / pagehide).
  win1.emit("pagehide");

  const win2 = makeWindow();
  const d2 = await loadDecisionDrafts(storage, win2);

  assert.deepEqual(d2.getDecisionDrafts().drafts["ask-1"], { choice: "reply", text: "Ship option B after Friday" });
  assert.deepEqual(d2.getDecisionDrafts().drafts["ask-2"], { choice: "alt:1", text: "Keep rollback ready" });
  assert.equal(d2.getDecisionDrafts().drafts["ask-auto"], undefined, "auto-staged lean must not persist across reload");
  assert.equal(d2.getChatAskDraft("chat-ask-1"), "Hold until Monday");
  assert.equal(d2.getDecisionNote(), "Batch note for all teams");
});

test("idea-3578: clearing drafts persists immediately so reload cannot resurrect sent or dismissed text", async () => {
  const storage = makeStorage();
  const win1 = makeWindow();
  const d1 = await loadDecisionDrafts(storage, win1);

  d1.updateDecisionDrafts(() => ({
    "ask-clear": { choice: "reply", text: "Temporary reply" },
    "ask-keep": { choice: "reply", text: "Still unsent" },
  }));
  d1.setChatAskDraft("chat-clear", "Temporary chat reply");
  d1.setDecisionNote("Temporary note");
  win1.emit("pagehide");

  // Clear without firing another pagehide (simulates immediate reload after send/dismiss).
  d1.clearDecisionDrafts(["ask-clear"]);
  d1.clearChatAskDraft("chat-clear");
  d1.setDecisionNote("");

  const win2 = makeWindow();
  const d2 = await loadDecisionDrafts(storage, win2);
  assert.equal(d2.getDecisionDrafts().drafts["ask-clear"], undefined, "cleared decision draft must not resurrect");
  assert.deepEqual(d2.getDecisionDrafts().drafts["ask-keep"], { choice: "reply", text: "Still unsent" });
  assert.equal(d2.getChatAskDraft("chat-clear"), "", "cleared chat ask draft must not resurrect");
  assert.equal(d2.getDecisionNote(), "", "cleared note must not resurrect");
});

test("idea-3578: storage errors are treated as no draft and never throw", async () => {
  const broken = {
    getItem() { throw new Error("SecurityError: storage denied"); },
    setItem() { throw new Error("QuotaExceededError"); },
    removeItem() { throw new Error("SecurityError: storage denied"); },
  };
  const win = makeWindow();
  const d = await loadDecisionDrafts(broken, win);

  assert.deepEqual(d.getDecisionDrafts().drafts, {});
  assert.equal(d.getChatAskDraft("any"), "");
  assert.equal(d.getDecisionNote(), "");

  assert.doesNotThrow(() => {
    d.updateDecisionDrafts(() => ({ "ask-err": { choice: "reply", text: "Still works in memory" } }));
    d.setChatAskDraft("chat-err", "In memory chat draft");
    d.setDecisionNote("In memory note");
    win.emit("pagehide");
    d.clearDecisionDrafts(["ask-err"]);
    d.clearChatAskDraft("chat-err");
    d.setDecisionNote("");
  });
});

test("idea-3578: persisted decision and chat drafts are bounded and prune stale index entries", async () => {
  const storage = makeStorage(new Map([
    ["vs.draft:decide.draft-keys", JSON.stringify(["missing-1", "corrupt-1", "keep-1"])],
    ["vs.draft:decide.draft:corrupt-1", "{bad-json"],
    ["vs.draft:decide.draft:keep-1", JSON.stringify({ choice: "reply", text: "Kept" })],
  ]));
  const win1 = makeWindow();
  const d1 = await loadDecisionDrafts(storage, win1);

  assert.deepEqual(d1.getDecisionDrafts().drafts, { "keep-1": { choice: "reply", text: "Kept" } });
  win1.emit("pagehide");
  assert.deepEqual(JSON.parse(storage.getItem("vs.draft:decide.draft-keys")), ["keep-1"]);
  assert.equal(storage.getItem("vs.draft:decide.draft:corrupt-1"), null);

  for (let i = 0; i < 120; i++) {
    d1.updateDecisionDrafts((cur) => ({ ...cur, [`ask-${i}`]: { choice: "reply", text: `r${i}` } }));
    d1.setChatAskDraft(`chat-${i}`, `c${i}`);
  }
  win1.emit("pagehide");

  const draftKeys = JSON.parse(storage.getItem("vs.draft:decide.draft-keys"));
  const chatKeys = JSON.parse(storage.getItem("vs.draft:decide.chat-keys"));
  assert.equal(draftKeys.length, 100, "decision draft storage must be capped at 100 entries");
  assert.equal(chatKeys.length, 100, "chat draft storage must be capped at 100 entries");
  assert.equal(storage.getItem("vs.draft:decide.draft:ask-0"), null, "oldest decision draft evicted");
  assert.equal(storage.getItem("vs.draft:decide.chat:chat-0"), null, "oldest chat draft evicted");
  assert.ok(storage.getItem("vs.draft:decide.draft:ask-119"), "newest decision draft kept");
  assert.ok(storage.getItem("vs.draft:decide.chat:chat-119"), "newest chat draft kept");
});

test("idea-3578: pruneDecisionDrafts removes closed pick-only drafts and orphaned typed drafts clear on notice dismiss", async () => {
  const storage = makeStorage();
  const win1 = makeWindow();
  const d1 = await loadDecisionDrafts(storage, win1);

  d1.updateDecisionDrafts(() => ({
    "open-1": { choice: "reply", text: "Still open" },
    "closed-pick": { choice: "alt:1" },
    "closed-typed": { choice: "reply", text: "Typed before close" },
  }));
  win1.emit("pagehide");

  d1.pruneDecisionDrafts(new Set(["open-1"]));
  assert.equal(storage.getItem("vs.draft:decide.draft:closed-pick"), null, "closed pick-only draft dropped from storage");
  const goneNotice = d1.getAnswerNotices().find((n) => n.id === "gone:closed-typed");
  assert.ok(goneNotice, "closed typed draft keeps notice");
  d1.dismissAnswerNotice(goneNotice.key);
  assert.equal(storage.getItem("vs.draft:decide.draft:closed-typed"), null, "dismissing gone notice clears stored draft");
  assert.ok(storage.getItem("vs.draft:decide.draft:open-1"), "open draft stays stored");
});

test("trimIndex never evicts a decision draft that is locked mid-send", async () => {
  const storage = makeStorage();
  const win = makeWindow();
  const d = await loadDecisionDrafts(storage, win);

  for (let i = 0; i < 100; i++) {
    d.updateDecisionDrafts((cur) => ({ ...cur, [`ask-${i}`]: { choice: "reply", text: `r${i}` } }));
  }
  assert.equal(d.lockDecisionAsks(["ask-0"]), true, "oldest draft locked mid-send");
  d.updateDecisionDrafts((cur) => ({ ...cur, "ask-100": { choice: "reply", text: "r100" } }));
  win.emit("pagehide");

  const keysAfterOne = JSON.parse(storage.getItem("vs.draft:decide.draft-keys"));
  assert.equal(keysAfterOne.length, 100, "cap still trims unlocked entries to 100");
  assert.ok(keysAfterOne.includes("ask-0"), "locked oldest draft must stay in index");
  assert.ok(storage.getItem("vs.draft:decide.draft:ask-0"), "locked oldest draft must stay in storage");
  assert.equal(storage.getItem("vs.draft:decide.draft:ask-1"), null, "oldest unlocked draft is evicted instead");
  assert.ok(storage.getItem("vs.draft:decide.draft:ask-100"), "newest draft is kept");

  // Even when every entry is locked, trimIndex terminates and evicts none of them.
  d.lockDecisionAsks(keysAfterOne.filter((id) => id !== "ask-0"));
  d.updateDecisionDrafts((cur) => ({ ...cur, "ask-101": { choice: "reply", text: "r101" } }));
  win.emit("pagehide");
  const keysAllLocked = JSON.parse(storage.getItem("vs.draft:decide.draft-keys"));
  assert.equal(keysAllLocked.length, 101, "when all prior drafts are locked, none are evicted");
  assert.ok(storage.getItem("vs.draft:decide.draft:ask-0"), "locked draft still preserved");
  assert.ok(storage.getItem("vs.draft:decide.draft:ask-101"), "new draft also preserved");
});

test("idea-3541(5): shown-notice keys are pruned once their notices are gone", async () => {
  const d = await loadDecisionDrafts(makeStorage(), makeWindow());
  d.resetDecisionDraftsForTest?.();
  for (let i = 0; i < 5; i++) {
    d.pushAnswerNotice(`n${i}`, "text");
    d.takeUnshownNotices(d.getAnswerNotices());
  }
  const first = d.getAnswerNotices()[0];
  d.dismissAnswerNotice(first.key);
  // Replacing a notice (same id, new key) must not leave the old key behind either.
  const activeN1 = d.getAnswerNotices().find((n) => n.id === "n1");
  assert.ok(activeN1, "n1 is still live (never dismissed)");
  assert.equal(d.takeUnshownNotices([activeN1]).length, 0, "the live, non-dismissed n1 key is held in shownNotices");
  d.pushAnswerNotice("n1", "again");
  // n1's old key was dropped by replacement (not dismissed): it must be pruned from shownNotices.
  assert.equal(d.takeUnshownNotices([activeN1]).length, 1, "a replaced (not dismissed) key is pruned from shownNotices");
  const live = d.getAnswerNotices();
  assert.equal(d.takeUnshownNotices(live).length, 1, "only the replacement is new");
  assert.equal(d.takeUnshownNotices(live).length, 0, "nothing is shown twice");
  d.pushAnswerNotice("n9", "x");
  for (const n of d.getAnswerNotices()) d.dismissAnswerNotice(n.key);
  assert.equal(d.getAnswerNotices().length, 0);
  assert.equal(d.takeUnshownNotices([first]).length, 1, "a pruned key is forgotten");
});
