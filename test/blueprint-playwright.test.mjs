import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildGraph } from "../server/blueprint/schema.mjs";
import { findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const project = {
  id: "vibesquad", name: "VibeSquad", color: "#b07cf5", paths: ["VibeSquad"],
  lanes: [{ id: "vibesquad", name: "VibeSquad", hub: true, paths: ["VibeSquad"] }],
};
const now = new Date().toISOString();
const source = { file: "src/Home.tsx", line: 14 };
const makeNode = (id, kind, label, status = "ok") => ({ id, kind, label, status, adapter: "react", ...source });
const nodes = [
  { ...makeNode("play", "control", "Play"), parentId: "home" },
  { ...makeNode("settings", "control", "Settings", "unwired"), parentId: "home" },
  makeNode("home", "screen", "Home"),
  makeNode("hidden", "screen", "Hidden", "dead"),
  makeNode("duplicate", "screen", "Home Copy", "duplicate"),
  makeNode("state", "system", "Game State"),
];
const edges = [
  { id: "play-home", from: "play", to: "home", kind: "nav", ...source },
  { id: "home-state", from: "home", to: "state", kind: "state", ...source },
];
const issues = [
  { id: "dead", nodeId: "hidden", kind: "dead-screen", label: "Hidden", message: "No incoming screen references", severity: "warn", suggestedAction: "remove-dead", ...source },
  { id: "wire", nodeId: "settings", kind: "unwired-control", label: "Settings", message: "No working handler", severity: "warn", suggestedAction: "wire", ...source },
  { id: "dupe", nodeId: "duplicate", kind: "duplicate", label: "Home Copy", message: "Shares a name", severity: "error", suggestedAction: "merge-duplicate", ...source },
];

async function checkGeometryAndContrast(root) {
  const problems = await root.evaluate((element) => {
    const bounds = (el) => el.getBoundingClientRect();
    const within = (a, b) => a.left >= b.left - 1 && a.right <= b.right + 1 && a.top >= b.top - 1 && a.bottom <= b.bottom + 1;
    const overlaps = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
    const problems = [];
    const rect = bounds(element);
    const stage = bounds(element.querySelector(".bp-stage"));
    const nodes = [...element.querySelectorAll(".bp-node")].map(bounds);
    const chrome = [...element.querySelectorAll(".bp-header button, .bp-header h1, .bp-toolbar button, .bp-toolbar input, .bp-toolbar output")].map(bounds);
    const inspector = bounds(element.querySelector(".bp-inspector"));
    if (!within(inspector, rect) || overlaps(stage, inspector)) problems.push("Inspector bounds");
    if (document.documentElement.scrollWidth > innerWidth || document.documentElement.scrollHeight > innerHeight) problems.push("Page overflow");
    for (const [boxes, area] of [[nodes, stage], [chrome, rect]]) {
      boxes.forEach((box, i) => {
        if (!within(box, area)) problems.push("Out of bounds");
        if (boxes.slice(i + 1).some((other) => overlaps(box, other))) problems.push("Overlapping boxes");
      });
    }
    const luminance = (rgb) => rgb.match(/[\d.]+/g).slice(0, 3).map(Number)
      .map((value) => value / 255).map((s) => s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4)
      .reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
    for (const el of element.querySelectorAll("button, input, h1, h1 span, .bp-layer, .bp-badge, .bp-badges, .bp-inspector code, .bp-inspector dt")) {
      const style = getComputedStyle(el);
      let surface = el;
      let background = style.backgroundColor;
      while (background === "rgba(0, 0, 0, 0)") {
        surface = surface.parentElement;
        background = getComputedStyle(surface).backgroundColor;
      }
      const levels = [luminance(style.color), luminance(background)].sort((a, b) => b - a);
      if ((levels[0] + 0.05) / (levels[1] + 0.05) < 4.5) problems.push(`Low contrast: ${el.textContent} ${style.color} on ${background}`);
    }
    return problems;
  });
  assert.deepEqual(problems, []);
}

test("Blueprint opens as a project station and inspects, filters, refreshes, and fits the graph across themes", { timeout: 115000 }, async (t) => {
  const pw = resolvePlaywright({ npx: false });
  const exe = findBrowser();
  assert.ok(pw?.chromium && exe, "Playwright and a Chromium browser are required for the Blueprint smoke test");
  const cwd = await mkdtemp(join(process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp"), "blueprint-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const graph = buildGraph({ root: cwd, scannedAt: now, limits: {}, truncated: false, results: [{ adapter: "react", nodes, edges, issues }] });
  const largeNodes = Array.from({ length: 96 }, (_, i) =>
    makeNode("screen-" + i, "screen", "Screen " + String(i).padStart(2, "0")));
  const farEdge = { id: "far", from: "screen-0", to: "screen-95", kind: "nav", ...source };
  const largeGraph = { ...graph, nodes: largeNodes, issues: [], edges: [farEdge] };
  const agents = [{
    id: "rn-blueprint-test", title: "Blueprint Test Lead", provider: "fixture", model: null, status: "idle",
    labels: { team: project.id, lane: project.id, role: "lead", profile: "Lead" },
    cwd, createdAt: now, updatedAt: now, pendingPermissions: [], requiresAttention: false,
  }];
  const requests = [];
  const pageErrors = [];
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, ensureTimeoutMs: 70000 }, async ({ baseUrl, openPage }) => {
    let graphResponse = "normal";
    const { page } = await openPage({
      label: "blueprint",
      contextOptions: { viewport: { width: 1280, height: 800 } },
      initScript: `localStorage.setItem("vs.vibeMigratedNormal", "1");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring" }));`,
      routes: (context) => context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/__vibesquad/runner/status") return route.fulfill({ json: { enabled: true } });
        if (url.pathname === "/__vibesquad/runner/events") {
          return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ kind: "roster", agents })}\n\n` });
        }
        if (url.pathname === "/api/teams") return route.fulfill({ json: { teams: [project], revision: "blueprint" } });
        if (url.pathname === "/__vibesquad/first-run/status") return route.fulfill({ status: 404 });
        if (url.pathname === "/__vibesquad/log") return route.fulfill({ json: [] });
        if (url.pathname.startsWith("/api/storybook/")) return route.fulfill({ status: route.request().method() === "HEAD" ? 200 : 404 });
        if (url.pathname === "/__vibesquad/files") return route.fulfill({ json: { cwd, files: [], truncated: false } });
        if (url.pathname === "/__vibesquad/blueprint/graph") {
          assert.equal(route.request().method(), "GET");
          assert.equal(url.searchParams.get("project"), project.id);
          assert.equal(url.searchParams.get("cwd"), cwd);
          const refresh = url.searchParams.get("refresh");
          requests.push(refresh);
          if (graphResponse === "error") return route.fulfill({ status: 503, json: { error: "Scanner unavailable." } });
          if (graphResponse === "empty") return route.fulfill({ json: { ...graph, nodes: [], edges: [], issues: [] } });
          if (graphResponse === "large") return route.fulfill({ json: largeGraph });
          return route.fulfill({ json: { ...graph, truncated: refresh === "1",
            truncationReasons: refresh === "1" ? ["File cap hit (limit: 400)."] : undefined } });
        }
        if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
        return route.continue();
      }),
      url: null,
      defaultTimeout: 8000,
    });
    page.on("pageerror", (error) => pageErrors.push(error.message));
    const workspace = `${baseUrl}/?team=${project.id}`;
    await page.goto(workspace);
    const tab = (station) => page.getByTestId(`project-tab-${station}`);
    const root = page.getByTestId("blueprint-view");
    const station = async (key, owned = true) => {
      await page.waitForURL((url) => url.searchParams.get(key) === project.id &&
        ["bp", "dr", "sb", "storybook"].every((param) => param === key || !url.searchParams.has(param)));
      if (owned) assert.deepEqual(await page.evaluate(() => history.state), { [key]: project.id });
    };

    await tab("blueprint").click();
    await station("bp");
    const node = (name) => root.locator(".bp-node").filter({ has: page.getByText(name, { exact: true }) });
    await node("Home").waitFor();
    assert.equal(await root.locator(".bp-node").count(), 4);
    assert.equal(await root.locator(".bp-edge[marker-end]").count(), 1);
    assert.deepEqual((await root.locator(".bp-badge").allTextContents()).sort(), ["1 Unwired", "Dead", "Duplicate"]);
    assert.match(await node("Home").textContent(), /2 controls/);
    const inspector = root.getByRole("complementary", { name: "Inspector" });
    const toggle = root.getByRole("button", { name: "Inspector", exact: true });
    const closeInspector = inspector.getByRole("button", { name: "Close inspector" });
    const stage = root.getByRole("region", { name: "Blueprint canvas" });
    const search = root.getByRole("searchbox");
    const zoom = root.getByLabel("Zoom level");
    const map = root.locator(".bp-map");
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");

    const connection = root.getByRole("button", { name: "state: Home to Game State" });
    const point = await connection.locator("path").first().evaluate((path) => {
      const midpoint = path.getPointAtLength(path.getTotalLength() / 2);
      const result = midpoint.matrixTransform(path.getScreenCTM());
      return { x: result.x, y: result.y };
    });
    await page.mouse.click(point.x, point.y);
    await inspector.getByRole("heading", { name: "Connection" }).waitFor();
    for (const detail of ["Kind", "state", "Source", "Target", "src/Home.tsx:14"]) {
      await inspector.getByText(detail, { exact: true }).waitFor();
    }
    await inspector.getByRole("button", { name: "Home", exact: true }).click();
    await inspector.getByRole("heading", { name: "Controls (2)" }).waitFor();
    const rolledUpIssues = inspector.getByRole("region", { name: "Issues" });
    const controls = inspector.getByRole("region", { name: "Controls (2)" });
    await rolledUpIssues.getByRole("button", { name: "Settings" }).waitFor();
    for (const detail of ["Unwired", "No working handler", "src/Home.tsx:14"]) {
      await rolledUpIssues.getByText(detail, { exact: true }).waitFor();
    }
    await inspector.getByText("1 control with issues", { exact: true }).waitFor();
    const firstControl = controls.getByRole("listitem").first();
    await firstControl.getByRole("button", { name: "Settings" }).waitFor();
    await firstControl.getByText("src/Home.tsx:14", { exact: true }).waitFor();
    await inspector.getByRole("button", { name: "Game State", exact: true }).click();
    await inspector.getByRole("heading", { name: "Game State" }).waitFor();
    const assertCentered = async (target) => {
      await page.waitForFunction((label) => {
        const stage = document.querySelector(".bp-stage").getBoundingClientRect();
        const node = [...document.querySelectorAll(".bp-node")]
          .find((element) => element.querySelector("strong").textContent === label).getBoundingClientRect();
        return Math.abs(stage.left + stage.width / 2 - node.left - node.width / 2) < 2 &&
          Math.abs(stage.top + stage.height / 2 - node.top - node.height / 2) < 2;
      }, target);
    };
    await assertCentered("Game State");

    const filterBy = (name) => root.getByRole("button", { name, exact: true }).click();
    await filterBy("Unwired 1");
    await inspector.waitFor({ state: "hidden" });
    assert.equal(await root.locator(".bp-node").count(), 1);
    assert.match(await node("Home").textContent(), /1 Unwired/);
    await node("Home").click();
    await rolledUpIssues.getByRole("button", { name: "Settings" }).click();
    await inspector.getByRole("heading", { name: "Settings" }).waitFor();
    assert.equal(await root.getByRole("button", { name: "Unwired 1" }).getAttribute("aria-pressed"), "true");
    assert.equal(await node("Settings").count(), 1);
    assert.equal(await root.locator(".bp-node").count(), 1);
    await filterBy("All 6");
    assert.equal(await root.locator(".bp-node").count(), 6);
    assert.equal(await root.locator(".bp-edge[marker-end]").count(), 2);
    await root.getByRole("button", { name: "Fit", exact: true }).click();
    await node("Play").hover();
    assert.equal(await root.getByRole("button", { name: "nav: Play to Home" }).evaluate((edge) =>
      getComputedStyle(edge).opacity), "1");
    assert.equal(await connection.evaluate((edge) => getComputedStyle(edge).opacity), "0.08");
    await root.getByRole("button", { name: "Controls (2)", exact: true }).click();
    assert.equal(await root.locator(".bp-node").count(), 4);
    for (const [filter, label] of [["Dead 1", "Hidden"], ["Duplicate 1", "Home Copy"]]) {
      await filterBy(filter);
      assert.equal(await root.locator(".bp-node").count(), 1);
      assert.equal(await node(label).count(), 1);
    }
    await filterBy("All 6");
    await connection.focus();
    await page.keyboard.press("Enter");
    await inspector.getByRole("heading", { name: "Connection" }).waitFor();
    await search.fill("settings");
    await inspector.waitFor({ state: "hidden" });
    assert.equal(await node("Home").count(), 1);
    await search.clear();
    await connection.focus();
    await page.keyboard.press("Space");
    await inspector.getByRole("heading", { name: "Connection" }).waitFor();
    await closeInspector.click();
    await inspector.waitFor({ state: "hidden" });
    await node("Home").click();
    await search.fill("home");
    await page.keyboard.press("Escape");
    assert.equal(await search.inputValue(), "");
    assert.equal(await search.evaluate((el) => el === document.activeElement), false);
    await inspector.getByRole("heading", { name: "Home", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await inspector.waitFor({ state: "hidden" });
    assert.equal(await node("Home").getAttribute("aria-pressed"), "false");
    await station("bp");
    await root.getByRole("button", { name: "Refresh" }).click();
    await root.getByText("Scan limit reached.", { exact: false }).waitFor();
    await root.getByText("File cap hit (limit: 400).", { exact: false }).waitFor();
    assert.deepEqual(requests, [null, "1"]);

    await root.getByRole("button", { name: "Fit", exact: true }).click();
    await node("Home").click();
    for (const ideal of [false, true]) {
      // 3840 by 2160 physical pixels at 120% browser zoom gives a 3200 by 1800 CSS viewport.
      if (ideal) await page.setViewportSize({ width: 3200, height: 1800 });
      for (const theme of ["dark", "light"]) {
        await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
        await root.getByRole("button", { name: "Fit", exact: true }).click();
        await checkGeometryAndContrast(root);
      }
    }

    await tab("darkroom").click();
    await station("dr");
    await tab("blueprint").click();
    await station("bp");
    await tab("storybook").click();
    await station("sb");
    await tab("blueprint").click();
    await station("bp");
    await tab("code").click();
    await page.waitForURL((url) => !url.searchParams.has("bp"));
    await page.goForward();
    await node("Home").waitFor();
    await station("bp");
    await page.keyboard.press("Escape");
    await page.waitForURL((url) => !url.searchParams.has("bp"));
    await page.keyboard.press("Control+k");
    const palette = page.getByRole("dialog", { name: "Command palette" });
    await palette.locator("input").fill("Open Blueprint");
    await palette.getByText("Open Blueprint: VibeSquad", { exact: true }).click();
    await station("bp");
    await page.goto(`${baseUrl}/?bp=${project.id}`);
    await node("Home").waitFor();
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    await root.getByRole("button", { name: "Back" }).click();
    await page.waitForURL((url) => !url.searchParams.has("bp"));
    await page.goto(`${workspace}&storybook=${project.id}`);
    await tab("blueprint").click();
    await station("bp", false);
    await node("Home").waitFor();
    graphResponse = "error";
    await root.getByRole("button", { name: "Refresh" }).click();
    await root.getByRole("alert").filter({ hasText: "Scanner unavailable." }).waitFor();
    assert.equal(await node("Home").count(), 1);
    graphResponse = "empty";
    await root.getByRole("button", { name: "Refresh" }).click();
    await root.getByText("No screens, controls, or systems found.").waitFor();
    graphResponse = "large";
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(workspace + "&bp=" + project.id);
    await node("Screen 00").waitFor();
    assert.equal(await zoom.textContent(), "100%");
    assert.equal(await root.locator(".bp-node").count(), 96);
    const dimensions = await map.evaluate((element) => ({
      width: element.offsetWidth, height: element.offsetHeight,
      labelSize: parseFloat(getComputedStyle(element.querySelector("strong")).fontSize),
    }));
    assert.ok(dimensions.width / dimensions.height > 0.5 && dimensions.width / dimensions.height < 2);
    assert.ok(dimensions.labelSize >= 12);
    await stage.focus();
    await page.keyboard.press("Tab");
    assert.equal(await node("Screen 00").evaluate((el) => el === document.activeElement), true);

    const longEdge = root.getByRole("button", { name: "nav: Screen 00 to Screen 95" });
    const edgeClick = await longEdge.locator("path").first().evaluate((path) => {
      const stage = path.closest(".bp-stage").getBoundingClientRect();
      const length = path.getTotalLength();
      const pointAt = (fraction) => path.getPointAtLength(length * fraction).matrixTransform(path.getScreenCTM());
      const contains = ({ x, y }) => x > stage.left && x < stage.right && y > stage.top && y < stage.bottom;
      if (contains(pointAt(0.5))) throw new Error("Expected the long edge midpoint outside the canvas");
      for (let step = 1; step < 100; step++) {
        const { x, y } = pointAt(step / 100);
        if (contains({ x, y }) && document.elementFromPoint(x, y)?.closest(".bp-edge-target") === path.parentElement) {
          return { x, y };
        }
      }
      throw new Error("Expected a clickable portion of the long edge inside the canvas");
    });
    await page.mouse.click(edgeClick.x, edgeClick.y);
    await inspector.getByRole("heading", { name: "Connection" }).waitFor();
    assert.equal(await longEdge.getAttribute("aria-pressed"), "true");
    await closeInspector.click();

    const stageBox = await stage.boundingBox();
    await page.mouse.move(stageBox.x + stageBox.width / 2, stageBox.y + stageBox.height / 2);
    await page.mouse.wheel(240, 0);
    await page.waitForFunction(() => {
      const stage = document.querySelector(".bp-stage").getBoundingClientRect();
      const card = document.querySelector(".bp-node").getBoundingClientRect();
      return card.left < stage.left && card.right > stage.left + 10;
    });
    const clippedCard = await node("Screen 00").boundingBox();
    await page.mouse.click(stageBox.x + 10, clippedCard.y + clippedCard.height / 2);
    await inspector.getByRole("heading", { name: "Screen 00" }).waitFor();
    assert.equal(await node("Screen 00").getAttribute("aria-pressed"), "true");
    await page.goto(workspace + "&bp=" + project.id);
    await node("Screen 00").waitFor();

    const box = await stage.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(240, 300);
    await page.waitForFunction(() => {
      const { e, f } = new DOMMatrix(getComputedStyle(document.querySelector(".bp-map")).transform);
      return e < 0 && f < 0;
    });
    assert.equal(await zoom.textContent(), "100%");
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, -120);
    await page.keyboard.up("Control");
    await page.waitForFunction(() => document.querySelector(".bp-zoom output").textContent === "115%");
    await root.getByRole("button", { name: "Zoom out" }).click();
    assert.equal(await zoom.textContent(), "92%");
    await root.getByRole("button", { name: "Fit", exact: true }).click();
    const fitted = await map.boundingBox();
    const viewport = await stage.boundingBox();
    assert.ok(fitted.x >= viewport.x && fitted.y >= viewport.y);
    assert.ok(fitted.x + fitted.width <= viewport.x + viewport.width);
    assert.ok(fitted.y + fitted.height <= viewport.y + viewport.height);
    await page.goto(workspace + "&bp=" + project.id);
    await node("Screen 00").click();
    await inspector.getByRole("button", { name: "Screen 95" }).click();
    await assertCentered("Screen 95");
    assert.deepEqual(pageErrors, []);
  });
});
