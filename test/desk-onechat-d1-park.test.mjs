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
const { getDraft, setDraft } = await import("../src/drafts.ts");

// D1 (idea-3240): the duplicate "park an idea" box is gone from both agent headers; an empty Park drafts `/idea ` in One Chat, or is off with no One Chat.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const src = (f) => readFileSync(resolve(ROOT, "src", f), "utf8");

function fakeDom({ withChat, visible = true, flash = false }) {
  const focused = [];
  const box = { dataset: {}, offsetParent: visible ? {} : null, focus: () => focused.push(true), getBoundingClientRect: () => ({ top: 10, bottom: 50 }) };
  globalThis.__box = box;
  const panel = {
    querySelector: (sel) => (sel === ".composer textarea" ? box : sel === "[data-target-id]" ? { dataset: { targetId: "ovl-1" } } : null),
  };
  globalThis.document = { querySelector: (sel) => (withChat && sel === "#shell-v2-overlord-chat" ? panel : null) };
  globalThis.window = { setTimeout, innerHeight: 900 };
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
  fakeDom({ withChat: true });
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
  const focused = fakeDom({ withChat: true, flash: true });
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
  assert.match(src("shellV2Logic.ts"), /getItem\(SHELL_KEY\) === "v2" \? "v2" : "classic"/);
  const comp = src("Composer.tsx");
  assert.match(comp, /useFoldReady\("f11", isBs\)/);
  assert.match(comp, /if \(oneChatReady && draftIdeaInOneChat\(\)\) return;\s*setDraft\("\/idea "\);\s*window\.setTimeout\(\(\) => taRef\.current\?\.focus\(\), 0\);/);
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
  assert.match(comp, /Draft an idea/);
});
