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
