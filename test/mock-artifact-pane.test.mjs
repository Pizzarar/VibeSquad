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
import { formatCapturedAt, isOutsideVersion } from "../src/mockArtifactView.ts";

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
compile("MockArtifactPane.tsx", "Pane.mjs", {
  MockFrame: pathToFileURL(path.join(dir, "MockFrame.mjs")).href,
  mockArtifactView: tsUrl("mockArtifactView.ts"),
  prefillOverlordChat: "data:text/javascript,export const focusOneChat=()=>{}",
  openOneChat: "data:text/javascript,export const openOneChat=async()=>null",
  oneChatPrefill: tsUrl("oneChatPrefill.ts"),
  mockRiffChip: tsUrl("mockRiffChip.ts"),
});
const { default: Pane } = await import(pathToFileURL(path.join(dir, "Pane.mjs")).href);
rmSync(dir, { recursive: true, force: true });

const noop = () => {};
const render = p => renderToStaticMarkup(React.createElement(Pane, { versions: [], selectedVersion: null, onCreate: noop, onRiff: noop, onPin: noop, onSelect: noop, ...p }));

test("empty state shows paste-spec box, disabled Start, and plain intro", () => {
  const h = render({});
  assert.match(h, /data-testid="mock-spec-input"/);
  assert.match(h, /data-testid="mock-create"[^>]*disabled/);
  assert.match(h, /data-testid="mock-empty-intro"/);
  assert.doesNotMatch(h, /mock-frame/);
});

test("with versions: renders selected version in MockFrame, toolbar, undo, save as layout, and no second chat box", () => {
  const versions = [{ version: 1, html: "<p>one</p>", createdBy: "seat" }, { version: 2, html: "<p>two</p>", createdBy: "seat" }];
  const h = render({ versions, selectedVersion: 2 });
  assert.match(h, /role="toolbar"/);
  assert.match(h, /data-testid="mock-frame"/);
  assert.match(h, /two/);
  assert.doesNotMatch(h, /one<\/p>/);
  assert.match(h, /<option value="1">v1<\/option>/);
  assert.match(h, /Save as layout/);
  assert.doesNotMatch(h, /data-testid="mock-undo"[^>]*disabled/);
  assert.match(render({ versions, selectedVersion: 1 }), /data-testid="mock-undo"[^>]*disabled/);
  // No second chat box: offers Open chat to riff when One Chat is not on screen.
  assert.doesNotMatch(h, /mock-riff-input/);
  assert.match(h, /data-testid="mock-open-chat"/);
});

test("busy disables pin, open-chat, and Previous mocks picker; error shown; missingLink shows plain banner with Start fresh", () => {
  const h = render({
    versions: [{ version: 1, html: "<p>x</p>", createdBy: "seat" }],
    selectedVersion: 1,
    currentArtifactId: "mock_a",
    mockHistory: ["mock_a", "mock_b"],
    onSelectHistoryMock: noop,
    busy: true,
    error: "boom",
  });
  assert.match(h, /data-testid="mock-pin"[^>]*disabled/);
  assert.match(h, /data-testid="mock-open-chat"[^>]*disabled/);
  assert.match(h, /data-testid="mock-history-picker"[^>]*disabled/);
  assert.match(h, /boom/);
  const idle = render({
    versions: [{ version: 1, html: "<p>x</p>", createdBy: "seat" }],
    selectedVersion: 1,
    currentArtifactId: "mock_a",
    mockHistory: ["mock_a", "mock_b"],
    onSelectHistoryMock: noop,
    busy: false,
  });
  assert.doesNotMatch(idle, /data-testid="mock-history-picker"[^>]*disabled/);
  const missing = render({ missingLink: true, onClearMissingLink: noop });
  assert.match(missing, /data-testid="mock-missing-link"/);
  assert.match(missing, /data-testid="mock-clear-missing"/);
  assert.match(missing, /Start fresh/);
});

// @Dra seat fix H2: a model-written version renders script-less until the owner runs it (the station decides per version).
test("H2: scriptsAllowed=false renders a script-less frame and a Run scripts button; true runs scripts; default fails closed", () => {
  const versions = [{ version: 1, html: "<p>s</p><script>x()</script>", createdBy: "seat" }];
  const off = render({ versions, selectedVersion: 1, scriptsAllowed: false, onRunScripts: noop });
  assert.match(off, /data-scripts="off"/); assert.match(off, /data-testid="mock-run-scripts"/);
  assert.match(off, /<iframe[^>]*sandbox=""/); assert.doesNotMatch(off, /allow-scripts/);
  const on = render({ versions, selectedVersion: 1, scriptsAllowed: true, onRunScripts: noop });
  assert.match(on, /data-scripts="on"/); assert.doesNotMatch(on, /mock-run-scripts/); assert.match(on, /sandbox="allow-scripts"/);
  assert.match(render({ versions, selectedVersion: 1 }), /data-scripts="off"/, "no prop: fail closed");
  assert.doesNotMatch(off, /data-testid="mock-origin-label"/, "seat version is not labeled From outside");
  assert.match(off, /Generated mock \(v1\) — scripts paused\./);
});

test("L2: import, legacy owner, and older records with no createdBy show From outside label and keep scripts off until Run scripts", () => {
  for (const createdBy of ["import", "owner", null, undefined]) {
    assert.equal(isOutsideVersion({ createdBy }), true, String(createdBy));
    const versions = [{ version: 1, html: "<!doctype html><html><body><p>ext</p><script>x()</script></body></html>", createdBy }];
    const off = render({ versions, selectedVersion: 1, scriptsAllowed: false, onRunScripts: noop });
    assert.match(off, /data-testid="mock-origin-label">From outside<\/span>/, String(createdBy));
    assert.match(off, /Imported page \(v1\) — scripts paused\./, String(createdBy));
    assert.match(off, /data-testid="mock-run-scripts"/, String(createdBy));
    assert.match(off, /data-scripts="off"/, String(createdBy));
    assert.doesNotMatch(off, /allow-scripts/, String(createdBy));
    // Full-page HTML gets the 1440px fit/actual size toggle
    assert.match(off, /data-scale-mode="fit"/, String(createdBy));
    assert.match(off, /data-testid="mock-scale-toggle"/, String(createdBy));
    const on = render({ versions, selectedVersion: 1, scriptsAllowed: true, onRunScripts: noop });
    assert.match(on, /data-testid="mock-origin-label">From outside<\/span>/, "label stays visible after Run scripts");
    assert.match(on, /data-scripts="on"/, String(createdBy));
    assert.doesNotMatch(on, /mock-run-scripts/, String(createdBy));
  }
});

test("formatCapturedAt renders US Eastern time with ET", () => {
  // 2026-12-23T02:03:00Z is Dec 22, 9:03 PM EST (US Eastern)
  const label = formatCapturedAt("2026-12-23T02:03:00.000Z");
  assert.match(label, /Dec 22, 9:03 PM ET/);
});
