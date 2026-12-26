import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { registerHooks } from "node:module";

// src files import each other without extensions: resolve them to .ts for this file only.
registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith(".") && !/\.\w+$/.test(spec)) {
      try { return next(spec + ".ts", ctx); } catch { /* fall through */ }
    }
    return next(spec, ctx);
  },
});
const { draftIdeaInOneChat } = await import("../src/prefillOverlordChat.ts");
const { focusAtEnd, IDEA_STUB, prefillOverlordChat, focusOneChat, oneChatFocusPending } = await import("../src/prefillOverlordChat.ts");
const { getDraft, setDraft } = await import("../src/drafts.ts");

// D1 (idea-3240): the duplicate "park an idea" box is gone from both agent headers; an empty Park drafts `/idea ` in One Chat, or is off with no One Chat.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const src = (f) => readFileSync(resolve(ROOT, "src", f), "utf8");

function fakeDom({ withChat, visible = true, flash = false, value = "/idea " }) {
  const focused = [];
  const box = { dataset: {}, value, sel: null, setSelectionRange(a, z) { this.sel = [a, z]; }, offsetParent: visible ? {} : null, focus: () => { focused.push(true); globalThis.document.activeElement = box; }, getBoundingClientRect: () => ({ top: 10, bottom: 50 }) };
  globalThis.__box = box;
  const panel = {
    querySelector: (sel) => (sel === ".composer textarea" ? box : sel === "[data-target-id]" ? { dataset: { targetId: "ovl-1" } } : null),
  };
  globalThis.document = { activeElement: null, body: { tag: "body" }, querySelector: (sel) => (withChat && sel === "#shell-v2-overlord-chat" ? panel : null) };
  globalThis.window = { setTimeout, clearTimeout, innerHeight: 900 };
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  return focused;
}

test("empty Park with a One Chat composer on screen prefills /idea and focuses it", () => {
  setDraft("ovl-1:draft", "");
  const focused = fakeDom({ withChat: true });
  assert.equal(draftIdeaInOneChat(), true);
  assert.equal(getDraft("ovl-1:draft"), "/idea ");
  assert.equal(focused.length, 1);
});

test("an existing One Chat draft is kept, not overwritten", () => {
  setDraft("ovl-1:draft", "half a thought");
  fakeDom({ withChat: true, value: "half a thought" });
  assert.equal(draftIdeaInOneChat(), true);
  assert.equal(getDraft("ovl-1:draft"), "half a thought");
});

test("no One Chat composer (absent or hidden): nothing is drafted", () => {
  setDraft("ovl-1:draft", "");
  fakeDom({ withChat: false });
  assert.equal(draftIdeaInOneChat(), false);
  fakeDom({ withChat: true, visible: false });
  assert.equal(draftIdeaInOneChat(), false);
  assert.equal(getDraft("ovl-1:draft"), "");
});

test("fold flag off: empty Park has no host", () => {
  fakeDom({ withChat: true });
  globalThis.localStorage = { getItem: (k) => (k === "vs.onechat.fold.f11" ? "0" : null), setItem() {}, removeItem() {} };
  assert.equal(draftIdeaInOneChat(), false);
});

test("existing One Chat draft: focus gets a brief flash marker", () => {
  setDraft("ovl-1:draft", "half a thought");
  const focused = fakeDom({ withChat: true, flash: true, value: "half a thought" });
  assert.equal(draftIdeaInOneChat(), true);
  assert.equal(focused.length, 1);
  assert.equal(globalThis.__box.dataset.parkFlash, "1");
});

test("both headers dropped the popover box and its state", () => {
  for (const f of ["DrawerHeader.tsx", "BoringAgentHeader.tsx", "AgentDrawer.tsx", "Composer.tsx", "skyZonesLogic.ts", "styles.css"]) {
    const s = src(f);
    for (const gone of ["brainstorm-inbox-popover", "inboxPopoverOpen", "InboxPopoverOpen", "onToggleInboxPopover", "brainstorm-park-inbox-btn", "One idea per line"]) assert.ok(!s.includes(gone), `${f} still has ${gone}`);
  }
});

test("classic shell (default): empty Park is never dead; it drafts /idea in its own composer", () => {
  const shell = src("shellV2Logic.ts");
  assert.match(shell, /isPhoneShell\(isAndroidUserAgent\(\), window\.innerWidth\)/);
  assert.match(shell, /return isPhoneViewport\(\) && readSkinChoice\(\) \? "v2" : "classic";/);
  const comp = src("Composer.tsx");
  assert.ok(!comp.includes("useFoldReady"), "L7: no cached 400ms poll routes Park");
  assert.match(comp, /if \(isBs && draftIdeaInOneChat\(true\)\) return;\s*setDraft\(IDEA_STUB\);\s*setCaret\(IDEA_STUB\.length\);/);
  assert.match(comp, /ta\.value\.length < IDEA_STUB\.length/); // M1: caret waits for the commit
  assert.match(comp, /focusAtEnd\(ta, IDEA_STUB\.length\)/);
  assert.ok(!comp.includes("Type an idea first"));
  assert.ok(!comp.includes("parkOff"));
  assert.match(comp, /disabled: parkBusy/);
});

test("Park button: visible label, action-matching accessible name, focusable when busy", () => {
  const bar = src("BoringComposerBar.tsx");
  assert.match(bar, /<span className="boring-composer-park-label">Park<\/span>/);
  assert.match(bar, /aria-label=\{p\.parkAria \?\? "Park in Inbox"\}/);
  assert.match(bar, /aria-disabled=\{p\.inboxParking \|\| undefined\}/);
  assert.ok(!/data-testid="boring-composer-park-btn"[^>]*\sdisabled=/.test(bar));
  const comp = src("Composer.tsx");
  assert.match(comp, /"Park: draft an idea" : "Park in Inbox"/);
  assert.match(comp, /label: parkEmpty \? "📥 Draft an idea" : "📥 Park in Inbox"/);
});

test("caret lands after `/idea ` so typing appends (own composer and One Chat)", () => {
  const mk = () => { const b = { value: "/idea ", sel: null, focus() {}, setSelectionRange(a, z) { this.sel = [a, z]; } }; return b; };
  const own = mk(); focusAtEnd(own, IDEA_STUB.length);
  assert.deepEqual(own.sel, [6, 6]);
  const chat = mk(); focusAtEnd(chat);
  assert.deepEqual(chat.sel, [6, 6]);
});

test("One Chat caret waits for React to commit the value (box starts empty, fills later)", async () => {
  setDraft("ovl-1:draft", "");
  const focused = fakeDom({ withChat: true, value: "" });
  const box = globalThis.__box;
  assert.equal(draftIdeaInOneChat(), true);
  assert.equal(box.sel, null, "must not place the caret on a stale empty value");
  box.value = "/idea "; // the commit
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(box.sel, [6, 6]);
  assert.ok(focused.length >= 1, "focused early so keystrokes land");
});

test("prefillOverlordChat: caret waits for the appended context to commit over the old value", async () => {
  setDraft("ovl-1:draft", "half");
  const focused = fakeDom({ withChat: true, value: "half" });
  const box = globalThis.__box;
  prefillOverlordChat("ovl-1", "CTX");
  assert.equal(box.sel, null, "stale value: no caret yet");
  box.value = "half\nCTX"; // the commit
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(box.sel, [8, 8]);
  assert.equal(focused.length, 2, "once while waiting, once for the caret; not every poll");
});

test("Park flash ring survives the Normal-mode outline:none !important", () => {
  const css = readFileSync(resolve(ROOT, "src", "boring.css"), "utf8");
  assert.match(css, /html\[data-vibe="boring"\] \.composer textarea\[data-park-flash="1"\] \{ box-shadow:/);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("L1: focus moved elsewhere while waiting: the caret never steals it back", async () => {
  setDraft("ovl-1:draft", "");
  fakeDom({ withChat: true, value: "" });
  const box = globalThis.__box;
  draftIdeaInOneChat();
  const other = { name: "other" };
  globalThis.document.activeElement = other;
  box.value = "/idea ";
  await sleep(100);
  assert.equal(box.sel, null);
  assert.equal(globalThis.document.activeElement, other);
});

test("L2: giving up (value never commits) does not take focus or set a caret", async () => {
  fakeDom({ withChat: true, value: "" });
  const box = globalThis.__box;
  const real = Date.now; let t = real();
  Date.now = () => t;
  try {
    focusOneChat("ovl-1", { minLen: 6, atEnd: true });
    t += 2000;
    await sleep(60);
  } finally { Date.now = real; }
  box.value = "/idea ";
  await sleep(60);
  assert.equal(box.sel, null);
});

test("L3: box remounts while waiting: the new element gets the caret", async () => {
  const focused = fakeDom({ withChat: true, value: "" });
  const first = globalThis.__box;
  focusOneChat("ovl-1", { minLen: 6, atEnd: true });
  const second = { ...first, dataset: {}, value: "/idea ", sel: null, setSelectionRange(a, z) { this.sel = [a, z]; }, focus() { globalThis.document.activeElement = second; } };
  globalThis.document.querySelector = (sel) => (sel === "#shell-v2-overlord-chat" ? { querySelector: (q) => (q === ".composer textarea" ? second : { dataset: { targetId: "ovl-1" } }) } : null);
  globalThis.document.activeElement = globalThis.document.body; // the old node is gone, so focus fell to body
  await sleep(100);
  assert.deepEqual(second.sel, [6, 6]);
  assert.equal(first.sel, null);
  assert.ok(focused.length >= 1);
});

test("L4: plain focusOneChat (other callers) only focuses; end-caret is opt-in", () => {
  fakeDom({ withChat: true, value: "some text" });
  focusOneChat("ovl-1");
  assert.equal(globalThis.__box.sel, null);
  fakeDom({ withChat: true, value: "some text" });
  focusOneChat("ovl-1", { atEnd: true });
  assert.deepEqual(globalThis.__box.sel, [9, 9]);
});

test("L6: overlapping flashes: the first timer cannot clear the second ring", async () => {
  const real = setTimeout; const timers = [];
  fakeDom({ withChat: true, value: "x" });
  globalThis.window.setTimeout = (fn, ms) => { const h = real(fn, ms); timers.push(h); return h; };
  globalThis.window.clearTimeout = (h) => clearTimeout(h);
  const box = globalThis.__box;
  focusOneChat("ovl-1", { flash: true, atEnd: true });
  assert.equal(box.dataset.parkFlash, "1");
  const firstTimerCount = timers.length;
  focusOneChat("ovl-1", { flash: true, atEnd: true });
  assert.equal(box.dataset.parkFlash, "1");
  assert.ok(timers.length > firstTimerCount);
  const src_ = src("prefillOverlordChat.ts");
  assert.match(src_, /window\.clearTimeout\(flashTimer\)/);
});

test("focused once, user returns to where they started, draft commits before next tick: no steal back", async () => {
  const start = { name: "start" };
  fakeDom({ withChat: true, value: "" });
  globalThis.document.activeElement = start;
  const box = globalThis.__box;
  const real = Date.now; let t = real();
  Date.now = () => t;
  try {
    focusOneChat("ovl-1", { minLen: 6, atEnd: true }); // tick 1 takes focus (box still empty)
    assert.equal(globalThis.document.activeElement, box);
    globalThis.document.activeElement = start; // user goes back to the element they started on
    box.value = "/idea "; // commit lands before the next tick
    await sleep(100);
    assert.equal(box.sel, null);
    assert.equal(globalThis.document.activeElement, start);
    assert.equal(oneChatFocusPending(), true, "still polling within deadline for Tab-return or remount");
    t += 2000;
    await sleep(40);
    assert.equal(oneChatFocusPending(), false, "cleared once deadline expires");
  } finally { Date.now = real; }
});

test("oneChatFocusPending stays true while waiting for target/commit and clears once done or cancelled", async () => {
  const start = { name: "palette-input" };
  fakeDom({ withChat: true, targetId: "ovl-other", value: "" });
  globalThis.document.activeElement = start;
  focusOneChat("ovl-target", { minLen: 5, atEnd: true });
  assert.equal(oneChatFocusPending(), true, "pending while waiting for target project One Chat");
  // Swap to target with committed text: next tick focuses and clears pending.
  const box = globalThis.__box;
  globalThis.document.querySelector = (sel) => {
    if (sel === "#shell-v2-overlord-chat") {
      return {
        querySelector: (s) => (s === "[data-target-id]" ? { dataset: { targetId: "ovl-target" } } : box),
      };
    }
    return null;
  };
  box.value = "hello";
  globalThis.document.activeElement = globalThis.document.body;
  await sleep(100);
  assert.equal(globalThis.document.activeElement, box);
  assert.deepEqual(box.sel, [5, 5]);
  assert.equal(oneChatFocusPending(), false, "cleared after focus lands");

  // If user moves focus elsewhere while waiting, pending clears on bail-out.
  const other = { name: "other-field" };
  fakeDom({ withChat: true, targetId: "ovl-other", value: "" });
  globalThis.document.activeElement = start;
  focusOneChat("ovl-target", { minLen: 5, atEnd: true });
  assert.equal(oneChatFocusPending(), true);
  globalThis.document.activeElement = other;
  const box2 = globalThis.__box;
  globalThis.document.querySelector = (sel) => {
    if (sel === "#shell-v2-overlord-chat") {
      return {
        querySelector: (s) => (s === "[data-target-id]" ? { dataset: { targetId: "ovl-target" } } : box2),
      };
    }
    return null;
  };
  box2.value = "hello";
  await sleep(100);
  assert.equal(globalThis.document.activeElement, other);
  assert.equal(oneChatFocusPending(), false, "cleared after user moved focus away");
});

test("idea-3477: Tab-away then Tab-return after draft commits still places caret at end", async () => {
  const start = { name: "start" };
  fakeDom({ withChat: true, value: "" });
  globalThis.document.activeElement = start;
  const box = globalThis.__box;
  focusOneChat("ovl-1", { minLen: 6, atEnd: true });
  assert.equal(globalThis.document.activeElement, box);
  globalThis.document.activeElement = start; // user Tabs away
  box.value = "/idea "; // draft commits while away
  await sleep(60);
  assert.equal(box.sel, null, "must not steal focus while user is on start");
  assert.equal(globalThis.document.activeElement, start);
  globalThis.document.activeElement = box; // user Tabs back to the box
  await sleep(60);
  assert.deepEqual(box.sel, [6, 6], "Tab-return places caret at end of committed draft");
});

test("idea-3477: remount after focusing a third element respects third element, but focuses when unmount drops focus to body", async () => {
  const start = { name: "start" };
  const third = { name: "third" };
  fakeDom({ withChat: true, value: "" });
  globalThis.document.activeElement = start;
  const first = globalThis.__box;
  focusOneChat("ovl-1", { minLen: 6, atEnd: true });
  assert.equal(globalThis.document.activeElement, first);
  globalThis.document.activeElement = third;
  const second = { ...first, dataset: {}, value: "/idea ", sel: null, setSelectionRange(a, z) { this.sel = [a, z]; }, focus() { globalThis.document.activeElement = second; } };
  globalThis.document.querySelector = (sel) => (sel === "#shell-v2-overlord-chat" ? { querySelector: (q) => (q === ".composer textarea" ? second : { dataset: { targetId: "ovl-1" } }) } : null);
  await sleep(80);
  assert.equal(second.sel, null, "must not steal focus from an actively focused third element");
  assert.equal(globalThis.document.activeElement, third);

  // Separate case: third element was focused, then remount falls focus back to body -> new box gets focus and caret at end.
  fakeDom({ withChat: true, value: "" });
  globalThis.document.activeElement = start;
  const first2 = globalThis.__box;
  focusOneChat("ovl-1", { minLen: 6, atEnd: true });
  assert.equal(globalThis.document.activeElement, first2);
  globalThis.document.activeElement = third;
  await sleep(40); // tick sees user moved to third
  const second2 = { ...first2, dataset: {}, value: "/idea ", sel: null, setSelectionRange(a, z) { this.sel = [a, z]; }, focus() { globalThis.document.activeElement = second2; } };
  globalThis.document.querySelector = (sel) => (sel === "#shell-v2-overlord-chat" ? { querySelector: (q) => (q === ".composer textarea" ? second2 : { dataset: { targetId: "ovl-1" } }) } : null);
  globalThis.document.activeElement = globalThis.document.body;
  await sleep(80);
  assert.deepEqual(second2.sel, [6, 6], "remount after focus falls to body still focuses new box at end");
  assert.equal(globalThis.document.activeElement, second2);
});

test("narrow chat: hiding chat after it was shown never snaps it back over the page", async () => {
  let shown = 0;
  fakeDom({ withChat: true, value: "" });
  const box = globalThis.__box;
  let chatVisible = true;
  box.checkVisibility = () => chatVisible;
  globalThis.window.dispatchEvent = (e) => { if (e?.type === "vs:one-chat-show") shown++; return true; };
  focusOneChat("ovl-1", { minLen: 6, atEnd: true }); // tick 1: chat is visible, waits for draft commit
  assert.equal(shown, 0);
  chatVisible = false; // user pressed Enter (cleared draft) and clicked Back to page
  await sleep(80);
  assert.equal(shown, 0, "must not re-show chat once it was already visible and then hidden");
});
