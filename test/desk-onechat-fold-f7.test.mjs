// idea-3240 F7: the riff box folds into One Chat (chip "Riffing: <artifact>"); the spec intake stays.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";
import { armRiffChip, clearRiffChip, makeRiffChip, oneChatOnScreen, riffChipLabel } from "../src/mockRiffChip.ts";
import { getOneChatArmed, oneChatFoldOn, setOneChatChip } from "../src/oneChatPrefill.ts";

// Real localStorage + document stand-ins (the hermetic env has neither).
const store = new Map();
globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
let composer = null; // null = no One Chat; otherwise { minimized }
globalThis.document = { querySelector: sel => (sel.includes("#shell-v2-overlord-chat") && composer ? { closest: () => (composer.minimized ? {} : null) } : null) };

const tmpRoot = process.env.VS_TEST_TMPDIR || path.join(homedir(), ".cache", "vs-test-tmp");
mkdirSync(tmpRoot, { recursive: true });
const dir = mkdtempSync(path.join(tmpRoot, "f7-pane-"));
const srcPath = n => fileURLToPath(new URL(`../src/${n}`, import.meta.url));
const reactUrl = JSON.stringify(import.meta.resolve("react"));
const tsUrl = n => new URL(`../src/${n}`, import.meta.url).href;
const compile = (name, outName, map) => {
  let code = `import React from ${reactUrl};\n` + transformSync(name, readFileSync(srcPath(name), "utf8"), { lang: name.endsWith("x") ? "tsx" : "ts", jsx: { runtime: "classic" } }).code;
  code = code.replace(/from "react"/g, `from ${reactUrl}`);
  for (const [k, v] of Object.entries(map)) code = code.replace(new RegExp(`from "\\./${k}"`, "g"), `from ${JSON.stringify(v)}`);
  writeFileSync(path.join(dir, outName), code);
};
compile("MockFrame.tsx", "MockFrame.mjs", { mockFrameDoc: tsUrl("mockFrameDoc.ts") });
compile("MockArtifactPane.tsx", "Pane.mjs", { MockFrame: pathToFileURL(path.join(dir, "MockFrame.mjs")).href, mockArtifactView: tsUrl("mockArtifactView.ts"), prefillOverlordChat: "data:text/javascript,export const focusOneChat=()=>{}", openOneChat: "data:text/javascript,export const openOneChat=async()=>null", oneChatPrefill: tsUrl("oneChatPrefill.ts"), mockRiffChip: tsUrl("mockRiffChip.ts") });
const { default: Pane } = await import(pathToFileURL(path.join(dir, "Pane.mjs")).href);
rmSync(dir, { recursive: true, force: true });

const noop = () => {};
const versions = [{ version: 2, title: "Landing", html: "<p>x</p>" }];
const render = p => renderToStaticMarkup(React.createElement(Pane, { versions, selectedVersion: 2, onCreate: noop, onRiff: noop, onPin: noop, onSelect: noop, ...p }));

test("chip label names the artifact, falling back to the version", () => {
  assert.equal(riffChipLabel("Landing page", 3), "Riffing: Landing page");
  assert.equal(riffChipLabel(undefined, 2), "Riffing: Mock v2");
  assert.equal(riffChipLabel("  ", 1), "Riffing: Mock v1");
});

test("flag f7 defaults ON; 'off' and '0' restore the old input", () => {
  assert.equal(oneChatFoldOn("f7"), true);
  for (const v of ["off", "0"]) { localStorage.setItem("vs.onechat.fold.f7", v); assert.equal(oneChatFoldOn("f7"), false); }
  localStorage.removeItem("vs.onechat.fold.f7");
  assert.equal(oneChatFoldOn("f7"), true);
});

test("oneChatOnScreen: absent, present, minimized", () => {
  composer = null; assert.equal(oneChatOnScreen(), false);
  composer = { minimized: false }; assert.equal(oneChatOnScreen(), true);
  composer = { minimized: true }; assert.equal(oneChatOnScreen(), false);
});

test("render: One Chat on screen shows the arm button and no riff input; spec intake untouched", () => {
  composer = { minimized: false };
  const h = render({});
  assert.match(h, /data-testid="mock-riff-arm"/);
  assert.doesNotMatch(h, /data-testid="mock-riff-arm"[^>]*disabled/);
  assert.match(render({ busy: true }), /data-testid="mock-riff-arm"[^>]*disabled/);
  assert.doesNotMatch(h, /data-testid="mock-riff-input"/);
  assert.match(render({ versions: [], selectedVersion: null }), /data-testid="mock-spec-input"/);
});

test("render: no One Chat, minimized One Chat, or flag off shows open-chat button and no riff input", () => {
  for (const setup of [
    () => { composer = null; },
    () => { composer = { minimized: true }; },
    () => { composer = { minimized: false }; localStorage.setItem("vs.onechat.fold.f7", "off"); },
  ]) {
    setup();
    const idle = render({});
    assert.doesNotMatch(idle, /data-testid="mock-riff-input"/);
    assert.doesNotMatch(idle, /data-testid="mock-riff-arm"/);
    assert.match(idle, /data-testid="mock-open-chat"/);
    assert.doesNotMatch(idle, /data-testid="mock-open-chat"[^>]*disabled/);
    assert.match(render({ busy: true }), /data-testid="mock-open-chat"[^>]*disabled/);
  }
  localStorage.removeItem("vs.onechat.fold.f7");
});

test("render: busy disables the arm button", () => {
  composer = { minimized: false };
  assert.match(render({ busy: true }), /data-testid="mock-riff-arm"[^>]*disabled/);
  assert.doesNotMatch(render({ busy: false }), /data-testid="mock-riff-arm"[^>]*disabled/);
});

test("arm click -> chip: armed with label, send trims, ignores blank, routes to onRiff", async () => {
  const got = [];
  const chip = armRiffChip(makeRiffChip("Riffing: Landing", () => false, t => got.push(t)), () => true);
  assert.ok(chip); assert.equal(getOneChatArmed().chip, chip); assert.equal(chip.label, "Riffing: Landing");
  assert.notEqual(chip.tone, "blocking", "a riff is the owner's own: no needs-you amber");
  await chip.payload.send("  make it blue ");
  await chip.payload.send("   ");
  assert.deepEqual(got, ["make it blue"]);
  clearRiffChip(chip); assert.equal(getOneChatArmed().chip, null);
});

test("busy: chip send refuses visibly (throws) and does not fire onRiff", () => {
  let busy = true; const got = [];
  const chip = makeRiffChip("Riffing: A", () => busy, t => got.push(t));
  assert.throws(() => chip.payload.send("go"), /Still working/);
  assert.deepEqual(got, []);
  busy = false; chip.payload.send("go"); assert.deepEqual(got, ["go"]);
});

test("click-time check: composer gone -> nothing armed", () => {
  setOneChatChip(null);
  assert.equal(armRiffChip(makeRiffChip("Riffing: A", () => false, noop), () => false), null);
  assert.equal(getOneChatArmed().chip, null);
});

test("unmount clear is by identity: a newer chip from someone else survives", () => {
  const mine = armRiffChip(makeRiffChip("Riffing: A", () => false, noop), () => true);
  const other = { label: "Riffing: A", payload: { send: noop } }; // same label prefix, different owner
  setOneChatChip(other);
  clearRiffChip(mine);
  assert.equal(getOneChatArmed().chip, other);
  setOneChatChip(null);
  const m2 = armRiffChip(makeRiffChip("Riffing: A", () => false, noop), () => true);
  clearRiffChip(m2); assert.equal(getOneChatArmed().chip, null);
});
