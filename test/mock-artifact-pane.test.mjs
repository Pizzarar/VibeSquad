// Compiles the real MockArtifactPane.tsx (same pattern as mock-frame-sandbox-e2e) and server-renders it.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";

const tmpRoot = process.env.VS_TEST_TMPDIR || path.join(homedir(), ".cache", "vs-test-tmp");
mkdirSync(tmpRoot, { recursive: true });
const dir = mkdtempSync(path.join(tmpRoot, "mock-pane-"));
const src = n => fileURLToPath(new URL(`../src/${n}`, import.meta.url));
const reactUrl = JSON.stringify(import.meta.resolve("react"));
const compile = (name, outName, map) => {
  let code = `import React from ${reactUrl};\n` + transformSync(name, readFileSync(src(name), "utf8"), { lang: name.endsWith("x") ? "tsx" : "ts", jsx: { runtime: "classic" } }).code;
  code = code.replace(/from "react"/g, `from ${reactUrl}`);
  for (const [k, v] of Object.entries(map)) code = code.replace(new RegExp(`from "\\./${k}"`, "g"), `from ${JSON.stringify(v)}`);
  writeFileSync(path.join(dir, outName), code);
};
const tsUrl = n => new URL(`../src/${n}`, import.meta.url).href;
compile("MockFrame.tsx", "MockFrame.mjs", { mockFrameDoc: tsUrl("mockFrameDoc.ts") });
compile("MockArtifactPane.tsx", "Pane.mjs", { MockFrame: pathToFileURL(path.join(dir, "MockFrame.mjs")).href, mockArtifactView: tsUrl("mockArtifactView.ts"), prefillOverlordChat: "data:text/javascript,export const focusOneChat=()=>{}", oneChatPrefill: tsUrl("oneChatPrefill.ts"), mockRiffChip: tsUrl("mockRiffChip.ts") });
const { default: Pane } = await import(pathToFileURL(path.join(dir, "Pane.mjs")).href);
rmSync(dir, { recursive: true, force: true });

const noop = () => {};
const render = p => renderToStaticMarkup(React.createElement(Pane, { versions: [], selectedVersion: null, onCreate: noop, onRiff: noop, onPin: noop, onSelect: noop, ...p }));

test("empty state shows paste-spec box, disabled Start", () => {
  const h = render({});
  assert.match(h, /data-testid="mock-spec-input"/); assert.match(h, /data-testid="mock-create"[^>]*disabled/);
  assert.doesNotMatch(h, /mock-frame/);
});
test("with versions: renders selected version in MockFrame, picker, undo, pin, riff", () => {
  const versions = [{ version: 1, html: "<p>one</p>" }, { version: 2, html: "<p>two</p>" }];
  const h = render({ versions, selectedVersion: 2 });
  assert.match(h, /data-testid="mock-frame"/); assert.match(h, /two/); assert.doesNotMatch(h, /one<\/p>/);
  assert.match(h, /<option value="1">v1<\/option>/); assert.match(h, /Pin as layout spec/);
  assert.doesNotMatch(h, /data-testid="mock-undo"[^>]*disabled/);
  assert.match(render({ versions, selectedVersion: 1 }), /data-testid="mock-undo"[^>]*disabled/);
});
test("busy disables send/pin; error shown", () => {
  const h = render({ versions: [{ version: 1, html: "<p>x</p>" }], selectedVersion: 1, busy: true, error: "boom" });
  assert.match(h, /data-testid="mock-pin"[^>]*disabled/); assert.match(h, /boom/);
  const v = { versions: [{ version: 1, html: "<p>x</p>" }], selectedVersion: 1, initialRiff: "make it blue" };
  assert.match(render({ ...v, busy: true }), /data-testid="mock-riff-send"[^>]*disabled/);
  assert.doesNotMatch(render({ ...v, busy: false }), /data-testid="mock-riff-send"[^>]*disabled/);
});
// @Dra seat fix H2: a model-written version renders script-less until the owner runs it (the station decides per version).
test("H2: scriptsAllowed=false renders a script-less frame and a Run it button; true runs scripts; default fails closed", () => {
  const versions = [{ version: 1, html: "<p>s</p><script>x()</script>", createdBy: "seat" }];
  const off = render({ versions, selectedVersion: 1, scriptsAllowed: false, onRunScripts: noop });
  assert.match(off, /data-scripts="off"/); assert.match(off, /data-testid="mock-run-scripts"/);
  assert.match(off, /<iframe[^>]*sandbox=""/); assert.doesNotMatch(off, /allow-scripts/);
  const on = render({ versions, selectedVersion: 1, scriptsAllowed: true, onRunScripts: noop });
  assert.match(on, /data-scripts="on"/); assert.doesNotMatch(on, /mock-run-scripts/); assert.match(on, /sandbox="allow-scripts"/);
  assert.match(render({ versions, selectedVersion: 1 }), /data-scripts="off"/, "no prop: fail closed");
  assert.doesNotMatch(off, /data-testid="mock-origin-label"/, "seat version is not labeled From outside");
  assert.match(off, /Model-written v1/);
});
test("L2: import and legacy owner versions show From outside label and keep scripts off until Run it", () => {
  for (const createdBy of ["import", "owner"]) {
    const versions = [{ version: 1, html: "<!doctype html><html><body><p>ext</p><script>x()</script></body></html>", createdBy }];
    const off = render({ versions, selectedVersion: 1, scriptsAllowed: false, onRunScripts: noop });
    assert.match(off, /data-testid="mock-origin-label">From outside<\/span>/, createdBy);
    assert.match(off, /From outside v1: preview without scripts\./, createdBy);
    assert.match(off, /data-testid="mock-run-scripts"/, createdBy);
    assert.match(off, /data-scripts="off"/, createdBy);
    assert.doesNotMatch(off, /allow-scripts/, createdBy);
    const on = render({ versions, selectedVersion: 1, scriptsAllowed: true, onRunScripts: noop });
    assert.match(on, /data-testid="mock-origin-label">From outside<\/span>/, "label stays visible after Run it");
    assert.match(on, /data-scripts="on"/, createdBy);
    assert.doesNotMatch(on, /mock-run-scripts/, createdBy);
  }
});
