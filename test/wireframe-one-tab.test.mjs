// L4 one-tab Wireframe tests: link persistence, Mock/Boxes/Diff switch, ARIA tabpanels,
// and real DOM-mounted WireframeBody tests covering items 1-5.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { rolldown } from "rolldown";
import { transformSync } from "rolldown/utils";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const tmpRoot = process.env.VS_TEST_TMPDIR || path.join(homedir(), ".cache", "vs-test-tmp", "wire-fix");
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
  code = code.replace(/from "\.\.\/ShellV2StationFrame"/g, 'from "data:text/javascript,export const useStationMockFrame=()=>false;export const useStationFrameTitle=()=>{};export const StationSubbar=()=>null"');
  code = code.replace(/from "\.\.\/panes"/g, 'from "data:text/javascript,export const openAgent=()=>{}"');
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

test("linkScreenMock and unlinkScreenMock persist screen<->artifactId without touching ScreenData", () => {
  const store = memStore();
  assert.equal(L.linkedArtifactForScreen("p1", "decide", store), undefined);
  assert.equal(L.linkScreenMock("p1", "decide", "mock_123", store), true);
  assert.equal(L.linkedArtifactForScreen("p1", "decide", store), "mock_123");
  assert.equal(L.linkedScreenForArtifact("p1", "mock_123", store), "decide");
  assert.equal(L.unlinkScreenMock("p1", "decide", store), true);
  assert.equal(L.linkedArtifactForScreen("p1", "decide", store), undefined);
  // Invalid ids rejected
  assert.equal(L.linkScreenMock("p1", "../bad", "mock_123", store), false);
  assert.equal(L.linkScreenMock("p1", "decide", "../bad", store), false);
});

test("WireframeBody SSR: Boxes and Diff have distinct tabpanel aria-controls, screen picker in viewbar, no duplicate Diff toggle", () => {
  const h = renderBody({ screenId: "cockpit" });
  assert.match(h, /data-testid="wireframe-unified"/);
  assert.match(h, /data-screen="cockpit"/);
  assert.match(h, /data-view="boxes"/);
  assert.match(h, /data-testid="wf-screen-picker"/);
  assert.match(h, /role="tablist"[^>]*aria-label="Screen view"/);
  assert.doesNotMatch(h, /data-testid="wf-diff"/, "duplicate Diff vs built toggle removed");
  // Boxes and Diff point to distinct tabpanels
  const boxesCtrl = h.match(/aria-controls="([^"]+)"[^>]*data-testid="wf-view-boxes"/)?.[1];
  const diffCtrl = h.match(/aria-controls="([^"]+)"[^>]*data-testid="wf-view-diff"/)?.[1];
  assert.ok(boxesCtrl && diffCtrl && boxesCtrl !== diffCtrl, `expected distinct tabpanel ids, got ${boxesCtrl} and ${diffCtrl}`);
  assert.match(h, new RegExp(`id="${boxesCtrl}"[^>]*role="tabpanel"`));
  assert.match(h, new RegExp(`id="${diffCtrl}"[^>]*role="tabpanel"`));
});

test("WireframeBody SSR: unlinked mock opens in Mock view without attaching to settings", () => {
  const h = renderBody({ artifactId: "mock_abc" });
  assert.doesNotMatch(h, /data-screen="settings"/);
  assert.match(h, /data-artifact="mock_abc"/);
  assert.match(h, /data-view="mock"/);
  assert.match(h, /Unlinked mock/);
});

// ---- Mounted WireframeBody browser tests (items 1-5) ----
async function buildWireframeBundle() {
  const entry = fileURLToPath(new URL("../src/__wf_mounted_entry.tsx", import.meta.url));
  const mockApiStub = `
    export async function listMockVersions(project, id) {
      return globalThis.__wfStub.listMockVersions(project, id);
    }
    export async function getMock(project, id, version) {
      return globalThis.__wfStub.getMock(project, id, version);
    }
    export async function listUiPackScreens(project) {
      return globalThis.__wfStub.listUiPackScreens(project);
    }
    export async function createMockFromScreen(project, screenEntryId) {
      return globalThis.__wfStub.createMockFromScreen(project, screenEntryId);
    }
    export async function createMock(project, html) {
      return globalThis.__wfStub.createMock(project, html);
    }
    export async function createMockFromSpec(project, spec) {
      return globalThis.__wfStub.createMockFromSpec(project, spec);
    }
    export async function addMockVersion(project, id, html) {
      return globalThis.__wfStub.addMockVersion(project, id, html);
    }
    export async function riffMock(project, id, instruction) {
      return globalThis.__wfStub.riffMock(project, id, instruction);
    }
    export async function pinMock(project, id, version, spec) {
      return globalThis.__wfStub.pinMock(project, id, version, spec);
    }
  `;
  const wfApiStub = `
    export async function getWireframe(project, screenId) {
      return globalThis.__wfStub.getWireframe(project, screenId);
    }
    export async function putWireframe(project, screenId, data, opts) {
      return globalThis.__wfStub.putWireframe(project, screenId, data, opts);
    }
  `;
  const bundle = await rolldown({
    input: entry,
    platform: "browser",
    transform: { define: { "process.env.NODE_ENV": '"development"' } },
    plugins: [{
      name: "wf-mounted-fixture",
      resolveId(source) {
        if (source === entry) return entry;
        if (source.endsWith("/mockApi") || source === "./mockApi") return "\0stub:mockApi";
        if (source.endsWith("/wireframeApi") || source === "./wireframeApi") return "\0stub:wireframeApi";
        if (source.endsWith("/ShellV2StationFrame")) return "\0stub:frame"; // skin off: no shared frame around the page
        if (source.endsWith(".css")) return "\0stub:css";
      },
      load(id) {
        if (id === "\0stub:mockApi") return mockApiStub;
        if (id === "\0stub:wireframeApi") return wfApiStub;
        if (id === "\0stub:frame") return `export const useStationMockFrame = () => false; export const useStationFrameTitle = () => {}; export const StationSubbar = ({ children }) => children;`;
        if (id === "\0stub:css") return "";
        if (id !== entry) return;
        return `
          import React from "react";
          import { createRoot } from "react-dom/client";
          import { flushSync } from "react-dom";
          import WireframeBody from ${JSON.stringify(src("stations/WireframeBody.tsx"))};
          import { linkScreenMock, loadMockLinks } from ${JSON.stringify(src("wireframeStationLogic.ts"))};
          const host = document.body.appendChild(document.createElement("div"));
          host.id = "wf-mount";
          const root = createRoot(host);
          globalThis.__mountBody = (props) => flushSync(() => root.render(React.createElement(WireframeBody, props)));
          globalThis.__linkScreenMock = linkScreenMock;
          globalThis.__loadMockLinks = loadMockLinks;
        `;
      },
    }],
  });
  try {
    const { output } = await bundle.generate({ format: "iife" });
    return output[0].code;
  } finally {
    await bundle.close();
  }
}

// withBrowserSession starts workTimeoutMs after bundle build and browser-slot acquisition so neither consumes the test budget (idea-4522 / idea-4688).
// workTimeoutMs: 90_000 keeps launch headroom (DEFAULT_LAUNCH_TIMEOUT_MS is 45_000) under parallel load.
test("mounted WireframeBody: items 1-5 (unlinked mocks, hidden views, screen A->B->A, pin & missing link, pick captured screen)", async (t) => {
  const pw = resolvePlaywright({ npx: false });
  const exe = findBrowser();
  const skip = browserSkipReason({ pw, exe });
  if (skip) {
    if (process.env.VS_ALLOW_E2E_SKIP !== "1") assert.fail(`browser e2e unavailable: ${skip}`);
    return t.skip(skip);
  }

  const code = await buildWireframeBundle();
  const srv = createServer((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end("<!doctype html><html><head><title>wf-test</title></head><body></body></html>");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => srv.close(r)));
  const testUrl = `http://127.0.0.1:${srv.address().port}/`;
  await withBrowserSession({ chromium: pw.chromium, exe, signal: t.signal, workTimeoutMs: 90_000, ensure: null, serve: null }, async ({ openPage }) => {
    const { page } = await openPage({ url: testUrl, routes: null });
    await page.addScriptTag({ content: code });

    // Install deterministic in-page API stubs
    await page.evaluate(() => {
      const artifacts = {
        mock_a: [
          { version: 1, title: "Mock A", createdBy: "import", html: "<!doctype html><html><body><h1>A v1</h1></body></html>" },
        ],
        mock_b: [
          { version: 1, title: "Mock B", createdBy: "import", html: "<!doctype html><html><body><h1>B v1</h1></body></html>" },
        ],
        mock_screen_a: [
          { version: 1, title: "Screen A", createdBy: "seat", html: "<p>Screen A v1</p>" },
          { version: 2, title: "Screen A", createdBy: "seat", html: "<p>Screen A v2</p>" },
        ],
        mock_home_1: [
          { version: 1, title: "Home", createdBy: "snapshot", html: "<!doctype html><html><body><h1>Home</h1></body></html>" },
        ],
      };
      globalThis.__wfCalls = { getWireframe: 0, putWireframe: 0 };
      globalThis.__wfStub = {
        async listMockVersions(_p, id) {
          if (!artifacts[id]) throw new Error("Unknown mock artifact");
          return artifacts[id].map(({ html: _h, ...rest }) => rest);
        },
        async getMock(_p, id, version) {
          const row = artifacts[id]?.find((v) => v.version === version);
          if (!row) throw new Error("Unknown mock artifact or version");
          return row;
        },
        async listUiPackScreens() {
          return [
            { id: "home-dark", screenId: "home", name: "Home", theme: "dark", capturedAt: "2026-12-23T02:03:00.000Z", pngUrl: "data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=" },
          ];
        },
        async createMockFromScreen(_p, entryId) {
          if (entryId === "home-dark") return { artifactId: "mock_home_1", version: 1, screenId: "home" };
          throw new Error("Unknown captured screen");
        },
        async createMock() { return { artifactId: "mock_a", version: 1 }; },
        async createMockFromSpec() { return { artifactId: "mock_a", version: 1 }; },
        async addMockVersion() { return { artifactId: "mock_a", version: 2 }; },
        async riffMock() { return { artifactId: "mock_a", version: 2 }; },
        async pinMock(_p, _id, version) { return { file: `pin-v${version}.json`, version }; },
        async getWireframe() { globalThis.__wfCalls.getWireframe++; return null; },
        async putWireframe(_p, screenId, data) {
          globalThis.__wfCalls.putWireframe++;
          return { screenId, version: 1, etag: "e1", updatedAt: new Date().toISOString(), data };
        },
      };
    });

    // --- ITEM 1: Unlinked mocks open in Mock view without attaching to "settings" and without writing a link ---
    await page.evaluate(() => {
      localStorage.clear();
      globalThis.__mountBody({ project: "p1", artifactId: "mock_a" });
    });
    await page.locator('[data-testid="mock-pane"]').first().waitFor();
    let state1 = await page.evaluate(() => ({
      screen: document.querySelector('[data-testid="wireframe-unified"]')?.getAttribute("data-screen"),
      artifact: document.querySelector('[data-testid="wireframe-unified"]')?.getAttribute("data-artifact"),
      view: document.querySelector('[data-testid="wireframe-unified"]')?.getAttribute("data-view"),
      links: globalThis.__loadMockLinks("p1"),
      getWfCalls: globalThis.__wfCalls.getWireframe,
    }));
    assert.equal(state1.screen, null, "unlinked mock_a must not attach to settings");
    assert.equal(state1.artifact, "mock_a");
    assert.equal(state1.view, "mock");
    assert.deepEqual(state1.links, {}, "unlinked mock_a must write no link");
    assert.equal(state1.getWfCalls, 0, "Item 2: hidden Boxes must not call getWireframe on Mock-only mount");

    // Open a second unlinked mock_b: still no links written, nothing overwritten
    await page.evaluate(() => globalThis.__mountBody({ project: "p1", artifactId: "mock_b" }));
    await page.locator('[data-testid="wireframe-unified"][data-artifact="mock_b"]').waitFor();
    await page.locator('[data-slot="unlinked:mock_b"] [data-testid="mock-pane"]').waitFor();
    const linksAfterB = await page.evaluate(() => globalThis.__loadMockLinks("p1"));
    assert.deepEqual(linksAfterB, {}, "opening two unlinked mocks must not write or overwrite any link");

    // --- ITEM 2: Hidden Boxes ignores Ctrl+Z and keeps unsaved edits across view switch ---
    await page.evaluate(() => {
      localStorage.clear();
      globalThis.__mountBody({ project: "p1", screenId: "cockpit" });
    });
    await page.locator('[data-testid="wf-view-boxes"][aria-selected="true"]').waitFor();
    // Add a box by clicking the first stamp button in Boxes
    await page.locator('[data-grid-slot="cockpit"] .wf-stamp').first().click();
    const boxCountAfterAdd = await page.locator('[data-grid-slot="cockpit"] .wf-box').count();
    assert.equal(boxCountAfterAdd, 1, "added 1 box in Boxes");

    // Switch to Mock view and fire Ctrl+Z on document.body
    await page.getByTestId("wf-view-mock").click();
    await page.locator('[data-testid="wireframe-unified"][data-view="mock"]').waitFor();
    await page.evaluate(() => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    // Switch back to Boxes: box must still be there (Ctrl+Z while hidden did nothing, and unsaved edit survived)
    await page.getByTestId("wf-view-boxes").click();
    const boxCountAfterSwitch = await page.locator('[data-grid-slot="cockpit"] .wf-box').count();
    assert.equal(boxCountAfterSwitch, 1, "Ctrl+Z while Boxes is hidden must not undo, and edits must survive switch");

    // --- ITEM 3: Going from screen A -> B -> A keeps A's mock, chosen version, and unsaved text ---
    await page.evaluate(() => {
      localStorage.clear();
      globalThis.__linkScreenMock("p1", "settings", "mock_screen_a");
      globalThis.__mountBody({ project: "p1", screenId: "settings" });
    });
    await page.locator('[data-slot="screen:settings"] [data-testid="mock-version-picker"]').waitFor();
    // Switch version on Settings from v2 -> v1
    await page.locator('[data-slot="screen:settings"] [data-testid="mock-version-picker"]').selectOption("1");
    assert.equal(await page.locator('[data-slot="screen:settings"] [data-testid="mock-version-picker"]').inputValue(), "1");
    // Switch to Cockpit (screen B) and type unsaved paste text there
    await page.getByTestId("wf-screen-picker").selectOption("cockpit");
    await page.locator('[data-slot="screen:cockpit"] [data-testid="mock-spec-input"]').waitFor();
    await page.locator('[data-slot="screen:cockpit"] [data-testid="mock-spec-input"]').fill("unsaved cockpit draft");
    // Switch back to Settings (screen A): version 1 is STILL selected!
    await page.getByTestId("wf-screen-picker").selectOption("settings");
    assert.equal(await page.locator('[data-slot="screen:settings"] [data-testid="mock-version-picker"]').inputValue(), "1", "screen A keeps chosen version after A->B->A");
    // Switch back to Cockpit (screen B): unsaved paste text is STILL there!
    await page.getByTestId("wf-screen-picker").selectOption("cockpit");
    assert.equal(await page.locator('[data-slot="screen:cockpit"] [data-testid="mock-spec-input"]').inputValue(), "unsaved cockpit draft", "screen B keeps unsaved text after switching away and back");

    // --- ITEM 4a: Pinning in Boxes never throws the user out of Boxes ---
    await page.getByTestId("wf-screen-picker").selectOption("settings");
    await page.getByTestId("wf-view-boxes").click();
    await page.locator('[data-testid="wireframe-unified"][data-view="boxes"]').waitFor();
    await page.locator('[data-grid-slot="settings"] .wf-bar button.primary').click();
    await page.locator('[data-grid-slot="settings"] .wf-bar button.primary', { hasText: "Unpin" }).waitFor();
    assert.equal(
      await page.locator('[data-testid="wireframe-unified"]').getAttribute("data-view"),
      "boxes",
      "pinning in Boxes must not yank the user to Mock",
    );

    // --- ITEM 4b: Missing mock link shows plain message + Start fresh clears stale link ---
    await page.evaluate(() => {
      localStorage.clear();
      globalThis.__linkScreenMock("p1", "blank", "mock_deleted_999");
      globalThis.__mountBody({ project: "p1", screenId: "blank" });
    });
    await page.locator('[data-slot="screen:blank"] [data-testid="mock-missing-link"]').waitFor();
    await page.locator('[data-slot="screen:blank"] [data-testid="mock-clear-missing"]').click();
    const linksAfterClear = await page.evaluate(() => globalThis.__loadMockLinks("p1"));
    assert.equal(linksAfterClear.blank, undefined, "Start fresh clears stale link from localStorage");

    // The page is taken down and put back (Project overview and back): a link that was cleared stays cleared.
    const cleared = { project: "p1", screenId: "blank", artifactId: "mock_deleted_998" };
    await page.evaluate((props) => globalThis.__mountBody({ ...props, key: "before" }), cleared);
    await page.locator('[data-slot="screen:blank"] [data-testid="mock-clear-missing"]').click();
    await page.locator('[data-testid="wireframe-unified"]:not([data-artifact])').waitFor();
    await page.evaluate((props) => globalThis.__mountBody({ ...props, key: "after" }), cleared);
    assert.equal(await page.locator('[data-testid="wireframe-unified"]').getAttribute("data-artifact"), null, "the cleared mock must not come back");

    // Another project in the same open page and back: the first one is as it was left.
    const body = page.locator('[data-testid="wireframe-unified"]');
    const show = (props) => page.evaluate((p) => globalThis.__mountBody({ key: "stay", ...p }), props);
    const left = { project: "p1", screenId: "blank", artifactId: "mock_deleted_997" };
    await show(left);
    await page.locator('[data-slot="screen:blank"] [data-testid="mock-clear-missing"]').click();
    await page.getByTestId("wf-screen-picker").selectOption("cockpit");
    await show({ project: "other", screenId: "blank" });
    await page.locator('[data-testid="wireframe-unified"][data-project="other"][data-screen="blank"]').waitFor();
    await show(left);
    await page.locator('[data-testid="wireframe-unified"][data-project="p1"]').waitFor();
    assert.equal(await body.getAttribute("data-screen"), "cockpit", "back on the screen that was open");
    await page.getByTestId("wf-screen-picker").selectOption("blank");
    assert.equal(await body.getAttribute("data-artifact"), null, "the cleared mock stays cleared after a project switch");

    // The captured screens in the picker are this project's, also when its own list does not load.
    const hasHome = () => page.getByTestId("wf-screen-picker").locator('option[value="home"]').count();
    await page.locator('[data-testid="wf-screen-picker"] option[value="home"]').waitFor({ state: "attached" });
    await page.evaluate(() => {
      const { listUiPackScreens } = globalThis.__wfStub;
      globalThis.__wfStub.listUiPackScreens = async (p) => { if (p === "no-pictures") throw new Error("offline"); return listUiPackScreens(p); };
    });
    await show({ project: "no-pictures", screenId: "blank" });
    await page.locator('[data-testid="wireframe-unified"][data-project="no-pictures"]').waitFor();
    assert.equal(await hasHome(), 0, "no screens of the project we came from");

    // --- ITEM 5: Picking a captured screen opens/links that screen's tab (not Settings) ---
    await page.evaluate(() => {
      localStorage.clear();
      globalThis.__mountBody({ project: "p2", screenId: "settings" });
    });
    await page.getByTestId("wf-view-mock").click();
    await page.locator('[data-slot="screen:settings"] [data-testid="mock-screen-home-dark"]').waitFor();
    await page.locator('[data-slot="screen:settings"] [data-testid="mock-screen-home-dark"]').click();
    await page.locator('[data-testid="wireframe-unified"][data-screen="home"]').waitFor();
    const afterPick = await page.evaluate(() => ({
      screen: document.querySelector('[data-testid="wireframe-unified"]')?.getAttribute("data-screen"),
      pickerValue: document.querySelector('[data-testid="wf-screen-picker"]')?.value,
      pickerText: document.querySelector('[data-testid="wf-screen-picker"]')?.selectedOptions?.[0]?.textContent,
      links: globalThis.__loadMockLinks("p2"),
    }));
    assert.equal(afterPick.screen, "home", "picking Home opens the home screen tab");
    assert.equal(afterPick.pickerValue, "home");
    assert.equal(afterPick.pickerText, "Home");
    assert.equal(afterPick.links.home, "mock_home_1", "home screen is linked to the created mock");
    assert.equal(afterPick.links.settings, undefined, "settings must remain unlinked");
  });
});

test.after(() => {
  rmSync(dir, { recursive: true, force: true });
});
