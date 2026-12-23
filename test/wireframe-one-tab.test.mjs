// L4 one-tab Wireframe tests: link persistence, Mock/Boxes/Diff switch, default view selection, and mounted preservation.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";

const tmpRoot = process.env.VS_TEST_TMPDIR || path.join(homedir(), ".cache", "vs-test-tmp", "wire-l4");
mkdirSync(tmpRoot, { recursive: true });
const dir = mkdtempSync(path.join(tmpRoot, "wf-one-tab-"));
const src = (n) => fileURLToPath(new URL(`../src/${n}`, import.meta.url));
const reactUrl = JSON.stringify(import.meta.resolve("react"));

const MODS = [
  ["wireframeGrid", "../server/wireframe-grid.ts", "ts"],
  ["wireframeSamples", "wireframeSamples.ts", "ts"],
  ["wireframeStationLogic", "wireframeStationLogic.ts", "ts"],
  ["wireframeApi", "wireframeApi.ts", "ts"],
  ["wireframeDiff", "wireframeDiff.ts", "ts"],
  ["WireframeCanvas", "WireframeCanvas.tsx", "tsx"],
  ["WireframeStation", "WireframeStation.tsx", "tsx"],
  ["mockStationLogic", "mockStationLogic.ts", "ts"],
  ["mockArtifactView", "mockArtifactView.ts", "ts"],
  ["mockApi", "mockApi.ts", "ts"],
  ["mockPin", "mockPin.ts", "ts"],
  ["wireframeRoute", "stations/wireframeRoute.ts", "ts"],
  ["wireframeMockTab", "stations/wireframeMockTab.ts", "ts"],
  ["WireframeBody", "stations/WireframeBody.tsx", "tsx"],
];

for (const [name, rel, lang] of MODS) {
  const full = rel.startsWith("..") ? fileURLToPath(new URL(rel, import.meta.url)) : src(rel);
  let code = transformSync(rel, readFileSync(full, "utf8"), { lang, jsx: { runtime: "classic" } }).code;
  code = `import React from ${reactUrl};\n` + code.replace(/import "\.\/wireframeStation\.css";\n?/, "").replace(/from "react"/g, `from ${reactUrl}`);
  for (const [dep] of MODS) {
    code = code.replace(new RegExp(`from "(?:\\.\\.?/)+(?:stations/)?${dep}(?:\\.ts)?"`, "g"), `from "./${dep}.mjs"`);
  }
  code = code.replace(/from "\.\.\/MockStation"/g, 'from "./MockStation.mjs"');
  writeFileSync(path.join(dir, `${name}.mjs`), code);
}
writeFileSync(
  path.join(dir, "MockStation.mjs"),
  `import React from ${reactUrl};\nexport default function MockStation({ project, artifactId }) { return React.createElement("div", { "data-testid": "mock-station", "data-project": project, "data-artifact": artifactId || "" }, artifactId ? "Mock:" + artifactId : "Mock:empty"); }\n`,
);

const imp = (n) => import(pathToFileURL(path.join(dir, `${n}.mjs`)).href);
const L = await imp("wireframeStationLogic");
const Body = (await imp("WireframeBody")).default;

const renderBody = (props) => renderToStaticMarkup(React.createElement(Body, { project: "p1", ...props }));

function memStore() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
}

test("linkScreenMock persists screen<->artifactId without touching ScreenData", () => {
  const store = memStore();
  assert.equal(L.linkedArtifactForScreen("p1", "decide", store), undefined);
  assert.equal(L.linkScreenMock("p1", "decide", "mock_123", store), true);
  assert.equal(L.linkedArtifactForScreen("p1", "decide", store), "mock_123");
  assert.equal(L.linkedScreenForArtifact("p1", "mock_123", store), "decide");
  // Invalid ids rejected
  assert.equal(L.linkScreenMock("p1", "../bad", "mock_123", store), false);
  assert.equal(L.linkScreenMock("p1", "decide", "../bad", store), false);
});

test("WireframeBody: screen with only boxes defaults to Boxes view and keeps Mock panel mounted", () => {
  const h = renderBody({ screenId: "cockpit" });
  assert.match(h, /data-testid="wireframe-unified"/);
  assert.match(h, /data-screen="cockpit"/);
  assert.match(h, /data-view="boxes"/);
  assert.match(h, /role="tablist"[^>]*aria-label="Screen view"/);
  assert.match(h, /aria-selected="true"[^>]*data-testid="wf-view-boxes"/);
  assert.match(h, /aria-selected="false"[^>]*data-testid="wf-view-mock"/);
  assert.match(h, /aria-selected="false"[^>]*data-testid="wf-view-diff"/);
  // Both panels stay mounted so switching views preserves edits
  assert.match(h, /hidden=""[^>]*data-testid="wf-panel-mock"/);
  assert.match(h, /data-testid="mock-station"/);
  assert.match(h, /data-testid="wireframe-station"/);
});

test("WireframeBody: screen with only a mock (legacy wireframe:mock:<id>) defaults to Mock view", () => {
  const h = renderBody({ artifactId: "mock_abc" });
  assert.match(h, /data-screen="settings"/);
  assert.match(h, /data-artifact="mock_abc"/);
  assert.match(h, /data-view="mock"/);
  assert.match(h, /aria-selected="true"[^>]*data-testid="wf-view-mock"/);
  assert.match(h, /Mock:mock_abc/);
  assert.match(h, /hidden=""[^>]*data-testid="wf-panel-boxes"/);
});

test("WireframeBody: screen with both linked mock and boxes opens on Mock view on the linked screen", (t) => {
  const store = memStore();
  L.linkScreenMock("p1", "cockpit", "mock_linked", store);
  const desc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: store });
  t.after(() => {
    if (desc) Object.defineProperty(globalThis, "localStorage", desc);
    else delete globalThis.localStorage;
  });

  const h = renderBody({ screenId: "cockpit" });
  assert.match(h, /data-screen="cockpit"/);
  assert.match(h, /data-artifact="mock_linked"/);
  assert.match(h, /data-view="mock"/);
  assert.match(h, /Mock:mock_linked/);
  assert.match(h, /data-testid="wireframe-station"/);
  // No lane pickers or second chat box
  assert.doesNotMatch(h, /lane-picker|second-chat/i);
});

test.after(() => {
  rmSync(dir, { recursive: true, force: true });
});
