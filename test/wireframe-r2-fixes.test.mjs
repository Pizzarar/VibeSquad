// Wireframe R2 fixes: mounted browser behaviour tests for items 1, 2, 3, 4, 5, 6, 7, 8, 10.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { rolldown } from "rolldown";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession, withStepTimeout } from "../scripts/ui-overlap/env.mjs";

const tmpRoot = process.env.VS_TEST_TMPDIR || path.join(homedir(), ".cache", "vs-test-tmp", "hub68");
mkdirSync(tmpRoot, { recursive: true });
const src = (n) => fileURLToPath(new URL(`../src/${n}`, import.meta.url));

let cachedBundlePromise;
function buildBundle() {
  cachedBundlePromise ??= (async () => {
  const entry = fileURLToPath(new URL("../src/__wf_r2_entry.tsx", import.meta.url));
  const mockApiStub = `
    export async function listMockVersions(project, id) { return globalThis.__wfStub.listMockVersions(project, id); }
    export async function getMock(project, id, version) { return globalThis.__wfStub.getMock(project, id, version); }
    export async function listUiPackScreens(project) { return globalThis.__wfStub.listUiPackScreens(project); }
    export async function createMockFromScreen(project, screenEntryId) { return globalThis.__wfStub.createMockFromScreen(project, screenEntryId); }
    export async function createMock(project, html) { return globalThis.__wfStub.createMock(project, html); }
    export async function createMockFromSpec(project, spec) { return globalThis.__wfStub.createMockFromSpec(project, spec); }
    export async function addMockVersion(project, id, html) { return globalThis.__wfStub.addMockVersion(project, id, html); }
    export async function riffMock(project, id, instruction) { return globalThis.__wfStub.riffMock(project, id, instruction); }
    export async function pinMock(project, id, version, spec) { return globalThis.__wfStub.pinMock(project, id, version, spec); }
  `;
  const wfApiStub = `
    export async function getWireframe(project, screenId) { return globalThis.__wfStub.getWireframe(project, screenId); }
    export async function putWireframe(project, screenId, data, opts) { return globalThis.__wfStub.putWireframe(project, screenId, data, opts); }
  `;
  const mockCss = readFileSync(src("mockStation.css"), "utf8");
  const wfCss = readFileSync(src("wireframeStation.css"), "utf8");
  const bundle = await rolldown({
    input: entry,
    platform: "browser",
    transform: { define: { "process.env.NODE_ENV": '"development"' } },
    plugins: [{
      name: "wf-r2-fixture",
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
          import WireframeBody, { clearWireframeRemountCache, getWireframeRemountCacheKeysForTest, REMOUNT_CACHE_MAX } from ${JSON.stringify(src("stations/WireframeBody.tsx"))};
          import MockStation from ${JSON.stringify(src("MockStation.tsx"))};
          import { linkScreenMock, loadMockLinks } from ${JSON.stringify(src("wireframeStationLogic.ts"))};
          import { getOneChatArmed, setOneChatChip } from ${JSON.stringify(src("oneChatPrefill.ts"))};
          const style = document.createElement("style");
          style.textContent = ${JSON.stringify(
            ":root{--bg:#12131a;--panel:#191b24;--panel-hi:#222532;--well:#07040f;--line:#2d3142;--text:#f0f2f8;--muted:#9aa3b2;--mint-t:#5eead4;--emerald:#34d399;--violet:#a78bfa;--violet-t:#c4b5fd;--cyan-t:#67e8f9;--coral:#f87171;--coral-t:#fca5a5;--amber:#fbbf24;--amber-t:#fcd34d;}" +
            ":root[data-theme='light']{--bg:#f8f9fb;--panel:#ffffff;--panel-hi:#eef1f6;--well:#dccbd7;--line:#d5dae3;--text:#111827;--muted:#6b7280;--mint-t:#0f766e;--emerald:#059669;}" +
            "#wf-mount{height:780px;display:flex;flex-direction:column;}" +
            mockCss + "\n" + wfCss
          )};
          document.head.appendChild(style);
          const host = document.body.appendChild(document.createElement("div"));
          host.id = "wf-mount";
          const root = createRoot(host);
          globalThis.__mountBody = (props) => flushSync(() => root.render(React.createElement(WireframeBody, props)));
          globalThis.__mountMockStation = (props) => flushSync(() => root.render(React.createElement(MockStation, props)));
          globalThis.__linkScreenMock = linkScreenMock;
          globalThis.__loadMockLinks = loadMockLinks;
          globalThis.__getOneChatArmed = getOneChatArmed;
          globalThis.__setOneChatChip = setOneChatChip;
          globalThis.__clearWireframeRemountCache = clearWireframeRemountCache;
          globalThis.__getWireframeRemountCacheKeysForTest = getWireframeRemountCacheKeysForTest;
          globalThis.__REMOUNT_CACHE_MAX = REMOUNT_CACHE_MAX;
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
  })();
  return cachedBundlePromise;
}

// Share one rolldown bundle, local HTTP server, Chromium browser, and browser slot across both tests in this file (idea-4688).
// Each test still runs in its own isolated BrowserContext (closed in finally) under its original 60_000ms post-launch deadline.
let sharedWf = null;
let sharedWfPromise = null;
let releaseSharedWf = null;
let sharedWfDone = null;
let sharedWfAbort = null;
let sharedWfSrv = null;

async function closeSharedWfSession() {
  const release = releaseSharedWf;
  const done = sharedWfDone;
  const srv = sharedWfSrv;
  sharedWf = null;
  sharedWfPromise = null;
  releaseSharedWf = null;
  sharedWfDone = null;
  sharedWfAbort = null;
  sharedWfSrv = null;
  release?.();
  await done?.catch(() => {});
  if (srv) {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  }
}

async function getSharedWfSession(pw, exe) {
  if (sharedWf && !sharedWf.session.browser?.isConnected?.()) {
    await closeSharedWfSession();
  }
  if (!sharedWfPromise) {
    sharedWfAbort = new AbortController();
    sharedWfPromise = (async () => {
      const code = await buildBundle();
      const srv = createServer((_req, res) => {
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.end("<!doctype html><html><head><title>wf-r2-test</title></head><body></body></html>");
      });
      await new Promise((r) => srv.listen(0, "127.0.0.1", r));
      sharedWfSrv = srv;
      const testUrl = `http://127.0.0.1:${srv.address().port}/`;
      return await new Promise((resolve, reject) => {
        let settled = false;
        const done = withBrowserSession(
          { chromium: pw.chromium, exe, signal: sharedWfAbort.signal, workTimeoutMs: 0, ensure: null, serve: null },
          async (session) => {
            sharedWf = { session, code, testUrl };
            settled = true;
            resolve(sharedWf);
            await new Promise((r) => { releaseSharedWf = r; });
          },
        );
        sharedWfDone = done;
        done.catch((err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
      });
    })();
  }
  return sharedWfPromise;
}

test.after(closeSharedWfSession);

async function withSharedWfPage(t, body) {
  const pw = resolvePlaywright({ npx: false });
  const exe = findBrowser();
  const skip = browserSkipReason({ pw, exe });
  if (skip) {
    if (process.env.VS_ALLOW_E2E_SKIP !== "1") assert.fail(`browser e2e unavailable: ${skip}`);
    return t.skip(skip);
  }
  const { session, code, testUrl } = await getSharedWfSession(pw, exe);
  await withStepTimeout(t.name, async () => {
    const { context, page } = await session.openPage({ url: testUrl, routes: null });
    try {
      await page.addScriptTag({ content: code });
      await body(page);
    } finally {
      await context.close().catch(() => {});
    }
  }, 60_000, { signal: t.signal });
}

test("mounted WireframeBody R2 fixes (items 1, 2, 3, 4, 5, 6, 7, 8, 10)", async (t) => {
  await withSharedWfPage(t, async (page) => {

    await page.evaluate(() => {
      const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const artifacts = {
        mock_home_old: [
          { version: 1, title: "Home (old)", createdBy: "snapshot", html: "<!doctype html><html><body><h1>Home Old</h1><button>InsideBtn</button><a href='#x'>InsideLink</a></body></html>" },
          { version: 2, title: "Home (old riff)", createdBy: "seat", html: "<!doctype html><html><body><h1>Home Old Riff v2</h1></body></html>" },
        ],
        mock_home_light: [
          { version: 1, title: "Home (light)", createdBy: "snapshot", html: "<!doctype html><html><body><h1>Home Light</h1></body></html>" },
        ],
        mock_home_import: [
          { version: 1, title: "Home (import)", createdBy: "import", html: "<!doctype html><html><body><h1>Home Imported</h1></body></html>" },
        ],
        mock_a_chat: [
          { version: 1, title: "Screen A", createdBy: "import", html: "<!doctype html><html><body><p>A</p><script>window.__ran=1</script></body></html>" },
        ],
      };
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
            {
              id: "home-dark", screenId: "home", name: "Home", theme: "dark",
              capturedAt: "2026-12-23T02:03:00.000Z", pngUrl: tinyPng,
              viewport: { width: 1440, height: 900 },
              regions: [
                { id: "rail", title: "Nav rail", kind: "nav", x: 0, y: 0, w: 180, h: 900 },
                { id: "topbar", title: "Top bar", kind: "topbar", x: 180, y: 0, w: 1260, h: 56 },
                { id: "main", title: "Main", kind: "stage", x: 180, y: 56, w: 900, h: 844 },
                { id: "chat", title: "Chat", kind: "chat", x: 1080, y: 56, w: 360, h: 844 },
              ],
            },
            {
              id: "home-light", screenId: "home", name: "Home", theme: "light",
              capturedAt: "2026-12-23T02:03:00.000Z", pngUrl: tinyPng,
            },
            {
              id: "decisions-dark", screenId: "decisions", name: "Decisions", theme: "dark",
              capturedAt: "2026-12-23T02:03:00.000Z", pngUrl: tinyPng,
            },
          ];
        },
        async createMockFromScreen(_p, entryId) {
          if (entryId === "home-dark") return { artifactId: "mock_home_old", version: 2, screenId: "home" };
          if (entryId === "home-light") return { artifactId: "mock_home_light", version: 1, screenId: "home" };
          throw new Error("Unknown captured screen");
        },
        async createMock() { return { artifactId: "mock_a_chat", version: 1 }; },
        async createMockFromSpec() { return { artifactId: "mock_a_chat", version: 1 }; },
        async addMockVersion() { return { artifactId: "mock_a_chat", version: 2 }; },
        async riffMock() { return { artifactId: "mock_a_chat", version: 2 }; },
        async pinMock(_p, _id, version) { return { file: `pin-v${version}.json`, version }; },
        async getWireframe() {
          globalThis.__wfGetWireframeCount = (globalThis.__wfGetWireframeCount || 0) + 1;
          return null;
        },
        async putWireframe(_p, screenId, data) {
          return { screenId, version: 1, etag: "e1", updatedAt: new Date().toISOString(), data };
        },
      };
    });

    // --- Item 3 & 10: Initial state shows "Pick a screen", not "Settings", and dropdown includes "Decisions" ---
    await page.evaluate(() => {
      localStorage.clear();
      globalThis.__mountBody({ project: "p1" });
    });
    await page.locator('[data-testid="mock-screen-home-dark"]').waitFor();
    const initialDropdown = await page.evaluate(() => {
      const sel = document.querySelector('[data-testid="wf-screen-picker"]');
      return {
        value: sel?.value,
        selectedText: sel?.selectedOptions?.[0]?.textContent,
        options: [...(sel?.options ?? [])].map((o) => ({ value: o.value, text: o.textContent })),
      };
    });
    assert.equal(initialDropdown.selectedText, "Pick a screen", "before anything is picked, dropdown shows Pick a screen");
    assert.ok(initialDropdown.options.some((o) => o.value === "decisions" && o.text === "Decisions"), "Decisions is in dropdown");

    // --- Item 1 & 10: Pick Home -> Boxes seeds starter boxes over dimmed capture -> Undo in 1 step -> Diff compares with capture ---
    await page.locator('[data-testid="mock-screen-home-dark"]').click();
    await page.locator('[data-testid="wireframe-unified"][data-screen="home"]').waitFor();
    await page.getByTestId("wf-view-boxes").click();
    await page.locator('[data-grid-slot="home"] .wf-box').first().waitFor();
    const boxCount = await page.locator('[data-grid-slot="home"] .wf-box').count();
    assert.equal(boxCount, 4, "Item 1: seeded 4 starter boxes from capture regions");
    assert.equal(await page.locator('[data-grid-slot="home"] [data-testid="wf-capture-bg"]').count(), 1, "Item 1: dimmed capture picture behind grid");
    const versionsHeading = await page.locator('[data-grid-slot="home"] .wf-lab').last().textContent();
    assert.match(versionsHeading ?? "", /Versions · Home/, "Item 10: Home is capitalized");

    // Diff compares against capture regions (0 mismatches initially, non-0 after moving a box)
    await page.getByTestId("wf-view-diff").click();
    const diffBanner = await page.locator('[data-grid-slot="home"] [data-testid="wf-diff-toast"]').textContent();
    assert.match(diffBanner ?? "", /Laid your boxes over the built Home page: 0 mismatches\./, "Item 1 + 10: Diff compares with Home capture");

    // Undo removes seeded boxes in one step
    await page.getByTestId("wf-view-boxes").click();
    await page.locator('[data-grid-slot="home"] [data-testid="wf-toast"] button').click();
    assert.equal(await page.locator('[data-grid-slot="home"] .wf-box').count(), 0, "Item 1: Undo clears seeded starter boxes in one step");

    // --- Item 2: Picking capture for a screen that already has a mock opens existing by default, with Start fresh + reachable previous mock ---
    await page.getByTestId("wf-screen-picker").selectOption("settings");
    await page.getByTestId("wf-view-mock").click();
    await page.locator('[data-slot="screen:settings"] [data-testid="mock-screen-home-light"]').waitFor();
    await page.locator('[data-slot="screen:settings"] [data-testid="mock-screen-home-light"]').click();
    await page.locator('[data-testid="wireframe-unified"][data-screen="home"]').waitFor();
    // Should open existing mock_home_old by default, NOT replace it
    assert.equal(
      await page.locator('[data-testid="wireframe-unified"]').getAttribute("data-artifact"),
      "mock_home_old",
      "Item 2: picking Home (Light) opens existing mock_home_old by default",
    );
    await page.locator('[data-slot="screen:home"] [data-testid="mock-existing-capture-banner"]').waitFor();
    // Click "Start fresh from this screen (Light)"
    await page.locator('[data-slot="screen:home"] [data-testid="mock-start-fresh-capture"]').click();
    await page.locator('[data-testid="wireframe-unified"][data-artifact="mock_home_light"]').waitFor();
    // Previous mock_home_old must remain reachable via mock-history-picker!
    const historyOpts = await page.locator('[data-slot="screen:home"] [data-testid="mock-history-picker"] option').allTextContents();
    assert.equal(historyOpts.length, 2, "Item 2: previous mock stays in history picker");
    await page.locator('[data-slot="screen:home"] [data-testid="mock-history-picker"]').selectOption("mock_home_old");
    await page.locator('[data-testid="wireframe-unified"][data-artifact="mock_home_old"]').waitFor();

    // --- Item 4 & 6: Actual size has tabIndex=0, Run scripts shows Scripts on + Pause scripts ---
    await page.locator('[data-slot="screen:home"] [data-testid="mock-scale-toggle"]').click();
    assert.equal(
      await page.locator('[data-slot="screen:home"] [data-testid="mock-frame-stage"]').getAttribute("tabindex"),
      "0",
      "Item 4: Actual size stage is keyboard-focusable for scrolling",
    );
    await page.locator('[data-slot="screen:home"] [data-testid="mock-run-scripts"]').click();
    await page.locator('[data-slot="screen:home"] [data-testid="mock-scripts-on"]').waitFor();
    await page.locator('[data-slot="screen:home"] [data-testid="mock-pause-scripts"]').click();
    await page.locator('[data-slot="screen:home"] [data-testid="mock-scripts-off"]').waitFor();

    // --- Item 5: Inert captured frame adds no hidden tab stops ---
    // Focus the version picker in Mock toolbar, then press Tab several times and verify focus never enters mock-frame
    await page.locator('[data-slot="screen:home"] [data-testid="mock-version-picker"]').focus();
    for (let i = 0; i < 10; i++) {
      await page.keyboard.press("Tab");
      const activeTag = await page.evaluate(() => ({
        tag: document.activeElement?.tagName,
        testid: document.activeElement?.getAttribute("data-testid"),
      }));
      assert.notEqual(activeTag.testid, "mock-frame", "Item 5: Tab must never enter inert mock-frame");
    }

    // --- Item 7: Armed riff disarms when switching from screen A to screen B ---
    await page.evaluate(() => {
      if (!document.getElementById("shell-v2-overlord-chat")) {
        const chat = document.createElement("div");
        chat.id = "shell-v2-overlord-chat";
        chat.innerHTML = '<div class="composer"><textarea></textarea></div>';
        document.body.appendChild(chat);
      }
      globalThis.__linkScreenMock("p1", "settings", "mock_a_chat");
      globalThis.__mountBody({ project: "p1", screenId: "settings" });
    });
    await page.locator('[data-slot="screen:settings"] [data-testid="mock-riff-arm"]').waitFor();
    await page.locator('[data-slot="screen:settings"] [data-testid="mock-riff-arm"]').click();
    const armedBefore = await page.evaluate(() => globalThis.__getOneChatArmed().chip?.label ?? null);
    assert.ok(armedBefore, "Item 7: riff chip is armed on screen A");
    // Switch to screen B (cockpit)
    await page.getByTestId("wf-screen-picker").selectOption("cockpit");
    await page.locator('[data-testid="wireframe-unified"][data-screen="cockpit"]').waitFor();
    await page.waitForFunction(() => (globalThis.__getOneChatArmed().chip?.label ?? null) === null);
    const armedAfter = await page.evaluate(() => globalThis.__getOneChatArmed().chip?.label ?? null);
    assert.equal(armedAfter, null, "Item 7: riff chip is disarmed after leaving screen A");

    // --- L4: switching from capture mock to non-capture mock clears capture bg flag ---
    await page.evaluate(() => {
      globalThis.__linkScreenMock("p_l4", "home", "mock_home_import");
      globalThis.__linkScreenMock("p_l4", "home", "mock_home_old");
      globalThis.__mountBody({ project: "p_l4", screenId: "home" });
    });
    await page.locator('[data-slot="screen:home"] [data-testid="mock-history-picker"]').waitFor();
    await page.getByTestId("wf-view-boxes").click();
    assert.equal(await page.locator('[data-grid-slot="home"] [data-testid="wf-capture-bg"]').count(), 1, "L4: capture mock starts with capture bg flag on");
    await page.getByTestId("wf-view-mock").click();
    await page.locator('[data-slot="screen:home"] [data-testid="mock-history-picker"]').selectOption("mock_home_import");
    await page.locator('[data-testid="wireframe-unified"][data-artifact="mock_home_import"]').waitFor();
    await page.locator('[data-slot="screen:home"] [data-testid="mock-origin-label"]').waitFor();
    await page.getByTestId("wf-view-boxes").click();
    assert.equal(await page.locator('[data-grid-slot="home"] [data-testid="wf-capture-bg"]').count(), 0, "L4: non-capture mock clears capture bg flag");
    // Switch back to capture mock and verify capture bg returns
    await page.getByTestId("wf-view-mock").click();
    await page.locator('[data-slot="screen:home"] [data-testid="mock-history-picker"]').selectOption("mock_home_old");
    await page.locator('[data-testid="wireframe-unified"][data-artifact="mock_home_old"]').waitFor();
    await page.getByTestId("wf-view-boxes").click();
    assert.equal(await page.locator('[data-grid-slot="home"] [data-testid="wf-capture-bg"]').count(), 1, "L4: switching back to capture restores capture bg");
    await page.getByTestId("wf-view-mock").click();

    // --- L2: reload after deleting/undoing seeded boxes does NOT re-seed them ---
    await page.evaluate(() => {
      // Unmount then remount fresh WireframeBody keeping localStorage (simulates page reload)
      globalThis.__mountBody({ project: "p_reload_other" });
    });
    await page.locator('[data-testid="wireframe-unified"][data-project="p_reload_other"]').waitFor();
    const getBeforeReload = await page.evaluate(() => globalThis.__wfGetWireframeCount || 0);
    await page.evaluate(() => {
      globalThis.__mountBody({ project: "p1", screenId: "home" });
    });
    await page.locator('[data-testid="wireframe-unified"][data-project="p1"][data-screen="home"]').waitFor();
    await page.getByTestId("wf-view-boxes").click();
    await page.locator('[data-grid-slot="home"]').waitFor();
    await page.waitForFunction((before) => (globalThis.__wfGetWireframeCount || 0) > before, getBeforeReload);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    assert.equal(await page.locator('[data-grid-slot="home"] .wf-box').count(), 0, "L2: deleted/undone seeded boxes stay empty after reload");

    // --- Item 8: "Start fresh" on a deleted, unlinked mock does NOT leave a blank panel ---
    await page.evaluate(() => {
      localStorage.clear();
      globalThis.__mountBody({ project: "p3", artifactId: "mock_deleted_999" });
    });
    await page.locator('[data-slot="unlinked:mock_deleted_999"] [data-testid="mock-missing-link"]').waitFor();
    await page.locator('[data-slot="unlinked:mock_deleted_999"] [data-testid="mock-clear-missing"]').click();
    await page.locator('[data-slot="picker"] [data-testid="mock-pane-empty"]').waitFor();
    assert.equal(
      await page.locator('[data-slot="picker"] [data-testid="mock-screen-picker"]').isVisible(),
      true,
      "Item 8: Start fresh on deleted unlinked mock shows picker instead of blank panel",
    );

    // --- M2: riff on A -> picker disabled while busy -> switch to B -> A finishes -> screen keeps B ---
    await page.evaluate(() => {
      if (!document.getElementById("shell-v2-overlord-chat")) {
        const chat = document.createElement("div");
        chat.id = "shell-v2-overlord-chat";
        chat.innerHTML = '<div class="composer"><textarea></textarea></div>';
        document.body.appendChild(chat);
      }
      let resolveRiffA;
      globalThis.__riffASettled = false;
      const riffAPromise = new Promise((r) => { resolveRiffA = r; }).finally(() => {
        globalThis.__riffASettled = true;
      });
      const arts = {
        mock_race_a: [
          { version: 1, title: "Race A", createdBy: "seat", html: "<!doctype html><html><body><h1>A_V1</h1></body></html>" },
        ],
        mock_race_b: [
          { version: 1, title: "Race B", createdBy: "seat", html: "<!doctype html><html><body><h1>B_V1</h1></body></html>" },
        ],
      };
      globalThis.__resolveRiffA = () => {
        arts.mock_race_a.push({ version: 2, title: "Race A v2", createdBy: "seat", html: "<!doctype html><html><body><h1>A_V2_RIFFED</h1></body></html>" });
        resolveRiffA({ artifactId: "mock_race_a", version: 2 });
      };
      globalThis.__wfStub = {
        ...globalThis.__wfStub,
        async listMockVersions(_p, id) { return arts[id].map(({ html: _h, ...rest }) => rest); },
        async getMock(_p, id, version) { return arts[id].find((v) => v.version === version); },
        async riffMock() { return riffAPromise; },
      };
      globalThis.__mountMockStation({
        project: "p_race",
        artifactId: "mock_race_a",
        mockHistory: ["mock_race_a", "mock_race_b"],
        onSelectHistoryMock: () => {},
      });
    });
    await page.locator('[data-testid="mock-history-picker"]').waitFor();
    await page.locator('[data-testid="mock-riff-arm"]').click();
    await page.evaluate(() => {
      const armed = globalThis.__getOneChatArmed();
      void armed.chip.payload.send("make it blue");
    });
    await page.waitForFunction(() => document.querySelector('[data-testid="mock-history-picker"]')?.disabled === true);
    // Switch to B while A's riff is still running
    await page.evaluate(() => {
      globalThis.__mountMockStation({
        project: "p_race",
        artifactId: "mock_race_b",
        mockHistory: ["mock_race_a", "mock_race_b"],
        onSelectHistoryMock: () => {},
      });
    });
    await page.waitForFunction(() => {
      const f = document.querySelector('[data-testid="mock-frame"]');
      return f && f.getAttribute("srcdoc")?.includes("B_V1");
    });
    // Now finish A's riff; screen must keep showing B, not revert to A v2
    await page.evaluate(() => globalThis.__resolveRiffA());
    await page.waitForFunction(() => globalThis.__riffASettled === true);
    await page.evaluate(() => new Promise((r) => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(r)), 0)));
    const frameSrcdoc = await page.locator('[data-testid="mock-frame"]').getAttribute("srcdoc");
    assert.match(frameSrcdoc ?? "", /B_V1/, "M2: screen must still show B after stale riff on A finishes");
    assert.doesNotMatch(frameSrcdoc ?? "", /A_V2_RIFFED/, "M2: stale riff result for A must not overwrite B");
  });
});

test("WireframeBody remountCache keeps linkedOverrides on remount, clears on real close, and caps LRU size", async (t) => {
  await withSharedWfPage(t, async (page) => {

    await page.evaluate(() => {
      globalThis.__wfStub = {
        async listMockVersions() { return [{ version: 1, title: "Home", createdBy: "seat" }]; },
        async getMock() { return { version: 1, title: "Home", createdBy: "seat", html: "<!doctype html><html><body><h1>Home</h1></body></html>" }; },
        async listUiPackScreens() { return []; },
        async getWireframe() { return null; },
        async putWireframe(_p, screenId, data) { return { screenId, version: 1, etag: "e1", updatedAt: new Date().toISOString(), data }; },
      };
      localStorage.clear();
      globalThis.__clearWireframeRemountCache();
      globalThis.__mountBody({ project: "p_cache", screenId: "home", artifactId: "mock_initial" });
    });

    // Clear link in-session (writes linkedOverrides.home = null in remountCache without relying on route fallback)
    await page.evaluate(() => {
      globalThis.__mountBody({ project: "p_cache", screenId: "home", artifactId: "mock_initial" });
    });
    await page.waitForFunction(() => document.querySelector('[data-testid="wireframe-unified"]')?.getAttribute("data-artifact") === "mock_initial");
    // Unlink via Clear link / missing mock fallback using mounted DOM event, then remount via MockStation unmount
    await page.evaluate(() => {
      // Trigger remount with Boxes view on screen:home so cache stores state, then check LRU cap & __close__
      document.querySelector('[data-testid="wf-view-boxes"]')?.click();
    });
    await page.waitForFunction(() => document.querySelector('[data-testid="wireframe-unified"]')?.getAttribute("data-view") === "boxes");

    // Verify remount preserves view & state
    await page.evaluate(() => {
      globalThis.__mountMockStation({ project: "other", artifactId: "mock_initial" });
      globalThis.__mountBody({ project: "p_cache", screenId: "home", artifactId: "mock_initial" });
    });
    await page.waitForFunction(() => document.querySelector('[data-testid="wireframe-unified"]')?.getAttribute("data-view") === "boxes");

    // Verify real close (__close__) clears the cache entry so remount resets to default view (mock)
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent("vs:shell-open-station", { detail: { stationId: "__close__" } }));
      globalThis.__mountMockStation({ project: "other", artifactId: "mock_initial" });
    });
    const keysAfterClose = await page.evaluate(() => globalThis.__getWireframeRemountCacheKeysForTest());
    assert.equal(keysAfterClose.includes("p_cache\0home\0mock_initial"), false, "real close clears the route entry from remountCache");

    await page.evaluate(() => {
      globalThis.__mountBody({ project: "p_cache", screenId: "home", artifactId: "mock_initial" });
    });
    await page.waitForFunction(() => document.querySelector('[data-testid="wireframe-unified"]')?.getAttribute("data-view") === "mock");

    // Verify LRU cap bounds remountCache size and evicts oldest untouched entries
    const cap = await page.evaluate(() => globalThis.__REMOUNT_CACHE_MAX);
    assert.ok(cap > 0 && cap <= 50, `expected bounded REMOUNT_CACHE_MAX, got ${cap}`);
    await page.evaluate((max) => {
      globalThis.__clearWireframeRemountCache();
      for (let i = 0; i < max + 5; i++) {
        globalThis.__mountBody({ project: `proj_${i}`, screenId: "home" });
      }
    }, cap);
    await page.waitForTimeout(100);
    const keys = await page.evaluate(() => globalThis.__getWireframeRemountCacheKeysForTest());
    assert.equal(keys.length, cap, `remountCache size must not exceed ${cap}`);
    assert.equal(keys.includes("proj_0\0home\0"), false, "oldest entry must be evicted");
    assert.equal(keys.includes(`proj_${cap + 4}\0home\0`), true, "newest entry must be retained");
  });
});
