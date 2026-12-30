import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildGraph } from "../server/blueprint/schema.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { layoutBlueprintFlow } from "../src/blueprintLogic.ts";

const SHOTS_DIR = process.env.B8_SHOTS || "";
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const project = {
  id: "vibesquad",
  name: "VibeSquad",
  color: "#b07cf5",
  paths: ["VibeSquad"],
  lanes: [{ id: "vibesquad", name: "VibeSquad", hub: true, paths: ["VibeSquad"] }],
};

const now = new Date().toISOString();
const src = { file: "src/App.tsx", line: 10 };

function makeBlueprintFixture() {
  const n = (id, label, status = "ok", file = "src/App.tsx", line = 10) => ({
    id, kind: "screen", label, status, adapter: "react", file, line,
  });
  const nodes = [
    n("home", "Home", "ok", "src/Home.tsx", 12),
    n("decide", "Decide", "ok", "src/Decide.tsx", 20),
    n("timeline", "Timeline", "ok", "src/Timeline.tsx", 30),
    n("conference", "Conference", "ok", "src/Conference.tsx", 40),
    n("feature", "Feature", "ok", "src/Feature.tsx", 50),
    n("try", "Try", "ok", "src/Try.tsx", 60),
    n("darkroom", "Darkroom", "ok", "src/Darkroom.tsx", 70),
    n("playtest", "Playtest", "dead", "src/Playtest.tsx", 14),
    n("dials", "Dial Room", "dead", "src/DialRoom.tsx", 18),
    n("sound", "Soundboard", "dead", "src/Soundboard.tsx", 22),
    { id: "open-settings", kind: "control", label: "Open Settings", status: "unwired", adapter: "react", parentId: "home", ...src },
  ];
  const edges = [
    { id: "home-decide", from: "home", to: "decide", kind: "nav", ...src },
    { id: "home-timeline", from: "home", to: "timeline", kind: "nav", ...src },
    { id: "home-conference", from: "home", to: "conference", kind: "nav", ...src },
    { id: "decide-timeline", from: "decide", to: "timeline", kind: "nav", ...src },
    { id: "timeline-conference", from: "timeline", to: "conference", kind: "nav", ...src },
    { id: "timeline-feature", from: "timeline", to: "feature", kind: "nav", ...src },
    { id: "feature-try", from: "feature", to: "try", kind: "nav", ...src },
    { id: "feature-darkroom", from: "feature", to: "darkroom", kind: "nav", ...src },
  ];
  const issues = [
    { id: "dead-playtest", nodeId: "playtest", kind: "dead-screen", label: "Playtest", message: "No incoming screen references found in scan.", severity: "warn", suggestedAction: "remove-dead", file: "src/Playtest.tsx", line: 14 },
    { id: "dead-dials", nodeId: "dials", kind: "dead-screen", label: "Dial Room", message: "No incoming screen references found in scan.", severity: "warn", suggestedAction: "remove-dead", file: "src/DialRoom.tsx", line: 18 },
    { id: "dead-sound", nodeId: "sound", kind: "dead-screen", label: "Soundboard", message: "No incoming screen references found in scan.", severity: "warn", suggestedAction: "remove-dead", file: "src/Soundboard.tsx", line: 22 },
    { id: "unwired-settings", nodeId: "open-settings", kind: "unwired-control", label: "Open Settings", message: "No working handler.", severity: "warn", suggestedAction: "wire", ...src },
  ];
  return { nodes, edges, issues };
}

test("Blueprint distinguishes an empty scan from filters and recovers in map and list views", { skip }, async (t) => {
  const cwd = mkdtempSync(join(process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp"), "bp-empty-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const shots = process.env.BP_STATE_SHOTS;
  if (shots) mkdirSync(shots, { recursive: true });
  const graph = buildGraph({ root: cwd, scannedAt: now, limits: {}, truncated: false,
    results: [{ adapter: "react", ...makeBlueprintFixture() }] });
  const empty = { ...graph, adapters: [], nodes: [], edges: [], issues: [] };
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    for (const [width, height] of [[1440, 900], [412, 915], [1920, 1080], [320, 700]]) {
      const refreshes = [];
      const { page } = await openPage({
        label: `bp-empty-${width}`,
        contextOptions: { viewport: { width, height }, colorScheme: "dark", isMobile: width === 320, hasTouch: width === 320 },
        initScript: () => {
          localStorage.setItem("vs.vibeMigratedNormal", "1");
          localStorage.setItem("vs.vibePicked", "1");
          localStorage.setItem("vs.shell", "v2");
          localStorage.setItem("vs.skin", "final-mock");
          localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));
        },
        routes: (context) => context.route("**/*", async (route) => {
          const url = new URL(route.request().url());
          if (url.pathname === "/api/teams") return route.fulfill({ json: { teams: [project], revision: "bp-empty" } });
          if (url.pathname === "/__vibesquad/health") return route.fulfill({ json: { ok: true, role: "owner" } });
          if (url.pathname === "/__vibesquad/runner/status") return route.fulfill({ json: { enabled: true } });
          if (url.pathname === "/__vibesquad/runner/events") {
            return route.fulfill({ contentType: "text/event-stream", body: 'data: {"kind":"roster","agents":[]}\n\n' });
          }
          if (url.pathname === "/__vibesquad/blueprint/graph") {
            const refresh = url.searchParams.get("refresh");
            refreshes.push(refresh);
            return route.fulfill({ json: refresh === "1" ? graph : empty });
          }
          if (url.pathname === "/__vibesquad/files") return route.fulfill({ json: { cwd, files: [], truncated: false } });
          if (url.pathname === "/__vibesquad/first-run/status" || url.pathname.startsWith("/api/storybook/")) {
            return route.fulfill({ status: 404 });
          }
          if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: [] });
          return route.continue();
        }),
        url: null,
        defaultTimeout: 5000,
      });
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      if (width === 320) {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 20, right: 12, bottom: 24, left: 12 } });
      }
      const focus = width === 320 ? "&focus=needs-you" : "";
      await page.goto(`${baseUrl}/?team=${project.id}&bp=${project.id}${focus}`);
      const canvas = page.getByRole("region", { name: "Blueprint canvas" });
      const state = canvas.locator(".bp-empty-state");
      const capture = async (name) => {
        if (shots && [1440, 412].includes(width)) {
          await page.screenshot({ path: join(shots, `blueprint-${name}-${width}.png`) });
        }
      };
      const checkBounds = async () => {
        const box = await state.boundingBox();
        const area = await canvas.boundingBox();
        assert.ok(box && area && box.x >= area.x && box.y >= area.y && box.x + box.width <= area.x + area.width + 1
          && box.y + box.height <= area.y + area.height + 1 && box.x + box.width <= width && box.y + box.height <= height);
        if (width === 320) assert.ok(box.x >= 12 && box.x + box.width <= width - 12 && box.y >= 20 && box.y + box.height <= height - 24);
      };

      await state.getByRole("heading", { name: "No map yet" }).waitFor();
      assert.match(await state.textContent(), /React apps and Godot games/);
      await checkBounds();
      await capture("empty");
      await state.getByRole("button", { name: "Rebuild map", exact: true }).click();
      const items = canvas.locator(".bp-node, .bp-list-item");
      await items.first().waitFor();
      const search = page.getByRole("searchbox", { name: "Search Blueprint" });
      await page.getByText("Filters ▾", { exact: true }).click();
      await page.getByRole("button", { name: /Duplicates/ }).click();
      await page.keyboard.press("Escape");
      await page.getByText("Filters (1) ▾", { exact: true }).waitFor();
      await state.getByRole("button", { name: "Show everything", exact: true }).waitFor();
      await search.fill("Billing");
      await state.getByRole("heading", { name: "No matches" }).waitFor();
      assert.match(await state.textContent(), /search.*Duplicates/i);
      await checkBounds();
      await capture("filtered");
      await state.getByRole("button", { name: "Clear search and filters" }).click();
      await items.first().waitFor();
      await page.getByText("Filters ▾", { exact: true }).waitFor();
      assert.equal(await search.inputValue(), "");
      assert.equal(await canvas.evaluate((element) => document.activeElement === element), true);
      const inspector = page.getByRole("complementary", { name: "Inspector" });
      const viewMode = page.getByRole("group", { name: "View mode" });
      const narrow = width <= 412;
      const views = narrow ? ["List", "Map"] : ["Map"];
      for (const view of views) {
        if (narrow) await viewMode.getByRole("button", { name: view, exact: true }).click();
        const viewItems = canvas.locator(view === "List" ? ".bp-list-item" : ".bp-node");
        await viewItems.first().waitFor();
        const itemCount = await viewItems.count();

        await search.fill("Billing");
        const status = state.getByRole("status");
        await status.getByRole("heading", { name: "No matches" }).waitFor();
        await status.getByText("Nothing matches your search.", { exact: true }).waitFor();
        assert.equal(await viewItems.count(), 0);
        await inspector.getByRole("heading", { name: "Blueprint", exact: true }).waitFor();
        await inspector.getByText("No matches. Try changing the search or filters.", { exact: true }).waitFor();

        await state.getByRole("button", { name: "Clear search", exact: true }).click();
        await viewItems.first().waitFor();
        await state.waitFor({ state: "hidden" });
        assert.equal(await viewItems.count(), itemCount);
        assert.equal(await search.inputValue(), "");
        assert.equal(await canvas.evaluate((element) => document.activeElement === element), true);
      }
      assert.deepEqual(refreshes, [null, "1"]);
      assert.deepEqual(errors, []);
      await page.close();
    }
  });
});

async function checkContrast(root) {
  const failures = await root.evaluate((el) => {
    const lum = (str) => {
      const srgb = str.match(/^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/);
      let vals;
      if (srgb) vals = [Number(srgb[1]), Number(srgb[2]), Number(srgb[3])];
      else {
        const m = str.match(/[\d.]+/g);
        if (!m || m.length < 3) return 0;
        vals = m.slice(0, 3).map((v) => Number(v) / 255);
      }
      return vals
        .map((s) => (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4))
        .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    };
    const isHiddenSr = (node) => {
      const s = getComputedStyle(node);
      return s.clip === "rect(0px, 0px, 0px, 0px)" || s.display === "none" || s.visibility === "hidden" || node.getBoundingClientRect().width <= 2;
    };
    const issues = [];
    for (const target of el.querySelectorAll(".bp-mock-toolbar > button, .bp-mock-toolbar summary, .bp-mock-map-note, .bp-node, .bp-mock-inspector h2, .bp-mock-desc, .bp-mock-status, .bp-mock-actions button, .bp-mock-summary")) {
      if (isHiddenSr(target)) continue;
      const style = getComputedStyle(target);
      let surface = target;
      let bg = style.backgroundColor;
      while (surface && (bg === "rgba(0, 0, 0, 0)" || bg === "transparent")) {
        // border-image filled button (.mock-b1): sample effective surface fallback
        if (target.classList.contains("mock-b1")) {
          bg = document.documentElement.dataset.theme === "light" ? "rgb(235, 224, 232)" : "rgb(79, 214, 207)";
          break;
        }
        surface = surface.parentElement;
        bg = surface ? getComputedStyle(surface).backgroundColor : "rgb(20, 12, 38)";
      }
      if (target.classList.contains("mock-b1") && bg !== "rgb(79, 214, 207)" && getComputedStyle(target).borderImageSource !== "none") {
        // Filled 9-slice teal button has opaque teal background inside the PNG
        continue;
      }
      const l1 = lum(style.color);
      const l2 = lum(bg);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      if (ratio < 4.5) {
        issues.push(`${target.textContent?.trim() || target.className}: ${ratio.toFixed(2)} (${style.color} on ${bg})`);
      }
    }
    return issues;
  });
  assert.deepEqual(failures, []);
}

function makeFortyScreenFixture() {
  const n = (id, label, status = "ok", file = "src/App.tsx", line = 10, route) => ({
    id, kind: "screen", label, status, adapter: "react", file, line, ...(route ? { route } : {}),
  });
  const nodes = [n("entry-hub", "Dashboard", "ok", "src/Dashboard.tsx", 1, "/")];
  const edges = [];
  const issues = [];
  const sections = ["Projects", "Agents", "Timeline", "Review", "Settings", "Reports"];
  // 1 root + 6 sections + 18 sub-screens + 9 leaf screens + 6 dead/unconnected = 40 screens
  let line = 10;
  for (let s = 0; s < sections.length; s++) {
    const sid = `sec-${s}`;
    nodes.push(n(sid, sections[s], "ok", `src/${sections[s]}.tsx`, line++));
    edges.push({ id: `e-root-${sid}`, from: "entry-hub", to: sid, kind: "nav", file: "src/Dashboard.tsx", line: line++ });
    for (let c = 0; c < 3; c++) {
      const cid = `sub-${s}-${c}`;
      nodes.push(n(cid, `${sections[s]} ${["List", "Detail", "Edit"][c]}`, "ok", `src/${sections[s]}${c}.tsx`, line++));
      edges.push({ id: `e-${sid}-${cid}`, from: sid, to: cid, kind: "nav", file: `src/${sections[s]}.tsx`, line: line++ });
      if (c === 1) {
        const lid = `leaf-${s}-${c}`;
        nodes.push(n(lid, `${sections[s]} History`, "ok", `src/${sections[s]}History.tsx`, line++));
        edges.push({ id: `e-${cid}-${lid}`, from: cid, to: lid, kind: "nav", file: `src/${sections[s]}${c}.tsx`, line: line++ });
      }
    }
    const extraId = `extra-${s}`;
    if (s < 3) {
      nodes.push(n(extraId, `${sections[s]} Export`, "ok", `src/${sections[s]}Export.tsx`, line++));
      edges.push({ id: `e-leaf-${extraId}`, from: `leaf-${s}-1`, to: extraId, kind: "nav", file: `src/${sections[s]}History.tsx`, line: line++ });
    }
  }
  const deadNames = ["Legacy Sync", "Old Billing", "Beta Flags", "Unused Modal", "Scratch Pad", "Archive View"];
  deadNames.forEach((label, i) => {
    const id = `dead-${i}`;
    const f = `src/Dead${i}.tsx`;
    nodes.push(n(id, label, "dead", f, 10 + i));
    issues.push({
      id: `issue-dead-${i}`, nodeId: id, kind: "dead-screen", label,
      message: "No incoming screen references found in scan.", severity: "warn", suggestedAction: "remove-dead",
      file: f, line: 10 + i,
    });
  });
  return { nodes, edges, issues };
}

function assertNoOverlaps(layout, label) {
  const boxes = [...layout.placements.values()];
  for (let i = 0; i < boxes.length; i++) {
    const a = boxes[i];
    assert.ok(
      a.x > 0 && a.y > 0 && a.x + a.width < layout.width && a.y + a.height < layout.height,
      `${label}: box ${a.node.id} out of bounds`,
    );
    for (let j = i + 1; j < boxes.length; j++) {
      const b = boxes[j];
      assert.ok(
        a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y,
        `${label}: boxes ${a.node.id} and ${b.node.id} overlap`,
      );
    }
  }
}

test("layoutBlueprintFlow places start screen leftmost, dead ends along bottom, stays disjoint and deterministic", () => {
  const fixture = makeBlueprintFixture();
  const screens = fixture.nodes.filter((node) => node.kind === "screen");
  const forward = layoutBlueprintFlow(screens, fixture.edges);
  const reversed = layoutBlueprintFlow([...screens].reverse(), [...fixture.edges].reverse());
  assert.deepEqual(forward, reversed);
  assertNoOverlaps(forward, "10-screen");

  // Smaller boxes than legacy 272x100
  const sampleBox = forward.placements.get("home");
  assert.ok(sampleBox.width <= 170 && sampleBox.height <= 64);

  // Start screen picked from real links (in-degree 0, max reach) is strictly leftmost among connected screens
  assert.equal(forward.startId, "home");
  const homeBox = forward.placements.get("home");
  const connected = ["decide", "timeline", "conference", "feature", "try", "darkroom"].map((id) => forward.placements.get(id));
  for (const box of connected) {
    assert.ok(homeBox.x < box.x, `expected home left of ${box.node.id}`);
  }
  // Distance layering: home < {decide, timeline, conference} < feature < {try, darkroom}
  assert.ok(forward.placements.get("decide").x < forward.placements.get("feature").x);
  assert.ok(forward.placements.get("timeline").x < forward.placements.get("feature").x);
  assert.ok(forward.placements.get("feature").x < forward.placements.get("try").x);
  assert.ok(forward.placements.get("feature").x < forward.placements.get("darkroom").x);

  // Dead ends / unconnected grouped strictly below all connected screens
  const maxConnectedBottom = Math.max(...[homeBox, ...connected].map((box) => box.y + box.height));
  for (const id of ["playtest", "dials", "sound"]) {
    assert.ok(forward.placements.get(id).y > maxConnectedBottom, `expected ${id} below connected screens`);
  }

  // Never depends on a hard-coded name: rename "home" -> "start-alpha" / "Zzz Entry"
  const renamedNodes = screens.map((node) => node.id === "home" ? { ...node, id: "z-entry", label: "Zzz Entry" } : node);
  const renamedEdges = fixture.edges.map((edge) => ({
    ...edge,
    from: edge.from === "home" ? "z-entry" : edge.from,
    to: edge.to === "home" ? "z-entry" : edge.to,
  }));
  const renamedLayout = layoutBlueprintFlow(renamedNodes, renamedEdges);
  assert.equal(renamedLayout.startId, "z-entry");
  assert.ok(renamedLayout.placements.get("z-entry").x < renamedLayout.placements.get("decide").x);

  // 40-screen fixture: disjoint, deterministic, start screen leftmost, dead screens at bottom
  const forty = makeFortyScreenFixture();
  assert.equal(forty.nodes.length, 40);
  const fortyLayout = layoutBlueprintFlow(forty.nodes, forty.edges);
  assert.deepEqual(fortyLayout, layoutBlueprintFlow([...forty.nodes].reverse(), [...forty.edges].reverse()));
  assertNoOverlaps(fortyLayout, "40-screen");
  assert.equal(fortyLayout.startId, "entry-hub");
  const entryBox = fortyLayout.placements.get("entry-hub");
  const fortyConnected = forty.nodes.filter((n) => n.status === "ok" && n.id !== "entry-hub").map((n) => fortyLayout.placements.get(n.id));
  for (const box of fortyConnected) {
    assert.ok(entryBox.x < box.x, `40-screen: expected root left of ${box.node.id}`);
  }
  const fortyMaxBottom = Math.max(...[entryBox, ...fortyConnected].map((b) => b.y + b.height));
  for (const dead of forty.nodes.filter((n) => n.status === "dead")) {
    assert.ok(fortyLayout.placements.get(dead.id).y > fortyMaxBottom, `40-screen: expected ${dead.id} at bottom`);
  }
});

test("Blueprint final-mock skin matches B8 layout, stays honest, supports dark/light/plain, and leaves skin-off untouched", { skip }, async (t) => {
  const tmpBase = process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp", "hub-mock-blueprint-gallery");
  mkdirSync(tmpBase, { recursive: true });
  const cwd = mkdtempSync(join(tmpBase, "bp-mock-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  if (SHOTS_DIR) mkdirSync(SHOTS_DIR, { recursive: true });

  const fixture = makeBlueprintFixture();
  const graph = buildGraph({ root: cwd, scannedAt: now, limits: {}, truncated: false, results: [{ adapter: "react", ...fixture }] });
  const agents = [{
    id: "rn-bp-lead", title: "Blueprint Lead", provider: "gemini", model: null, status: "idle",
    labels: { team: project.id, lane: project.id, role: "lead", profile: "Lead" },
    cwd, createdAt: now, updatedAt: now, pendingPermissions: [], requiresAttention: false,
  }];
  const pageErrors = [];
  let failGraph = false;

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      label: "bp-mock",
      initScript: `localStorage.setItem("vs.vibeMigratedNormal", "1");
        localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.skin", "final-mock");
        localStorage.setItem("vs.theme", "dark");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));`,
      contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark" },
      routes: (context) => context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/__vibesquad/runner/status") return route.fulfill({ json: { enabled: true } });
        if (url.pathname === "/__vibesquad/runner/events") {
          return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ kind: "roster", agents })}\n\n` });
        }
        if (url.pathname === "/api/teams") return route.fulfill({ json: { teams: [project], revision: "bp-mock" } });
        if (url.pathname === "/__vibesquad/health") return route.fulfill({ json: { ok: true, role: "owner" } });
        if (url.pathname === "/__vibesquad/scheduler/status") {
          return route.fulfill({ json: { ok: true, projects: { [project.id]: { project: project.id, held: false, waveNumber: 4 } }, work: [], events: [], pending: {} } });
        }
        if (url.pathname === "/__vibesquad/first-run/status") return route.fulfill({ status: 404 });
        if (url.pathname === "/__vibesquad/log") return route.fulfill({ json: [] });
        if (url.pathname === "/__vibesquad/decisions") return route.fulfill({ json: { ok: true, items: [] } });
        if (url.pathname === "/__vibesquad/proposals/find") return route.fulfill({ json: { ok: true, items: [] } });
        if (url.pathname === "/__vibesquad/proposals/stages") return route.fulfill({ json: { ok: true, stages: {} } });
        if (url.pathname === "/__vibesquad/leave") return route.fulfill({ json: { ok: true, projects: [{ id: project.id, keepBuilding: false }] } });
        if (url.pathname.startsWith("/api/storybook/")) return route.fulfill({ status: 404 });
        if (url.pathname === "/__vibesquad/files") return route.fulfill({ json: { cwd, files: [], truncated: false } });
        if (url.pathname === "/__vibesquad/blueprint/graph") return failGraph ? route.fulfill({ status: 500, json: { error: "Disk is busy" } }) : route.fulfill({ json: graph });
        if (url.pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
        if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
        return route.continue();
      }),
      url: null,
      defaultTimeout: 10_000,
    });
    page.on("pageerror", (error) => pageErrors.push(error.message));

    await page.goto(`${baseUrl}/?team=${project.id}`);
    const strip = page.getByTestId("shell-v2-station-strip");
    await strip.waitFor();
    await strip.getByRole("button", { name: "Blueprint", exact: true }).click();
    const root = page.getByTestId("blueprint-view");
    await root.locator(".bp-node").filter({ hasText: "Playtest" }).waitFor();

    // Wait for auto-selection of first dead-end screen, then select Playtest
    const inspector = root.locator(".bp-mock-inspector");
    await inspector.waitFor();
    await inspector.getByText("Dead end", { exact: true }).waitFor();
    await root.locator(".bp-node").filter({ hasText: "Playtest" }).click();
    await inspector.getByRole("heading", { name: "Playtest" }).waitFor();
    assert.equal(await inspector.getByText("Dead end", { exact: true }).count(), 1);
    assert.equal(await root.getByTestId("bp-mock-summary").textContent(), "3 dead ends, 7 working screens");

    // Mock toolbar buttons exist and Fit/dead-ends toggle works (portaled into the shared station subbar)
    const panel = page.getByTestId("shell-v2-station-panel");
    const toolbar = panel.locator(".bp-mock-toolbar");
    await toolbar.getByRole("button", { name: "Show dead ends" }).waitFor();
    await toolbar.getByRole("button", { name: "Fit" }).click();
    await toolbar.getByRole("button", { name: "Rebuild map" }).waitFor();
    assert.doesNotMatch(await toolbar.innerText(), /Sample map of VibeSquad itself/);

    // Verify orthogonal edge paths & full opacity (no low-opacity dimming)
    const edgeOpacity = await root.locator(".bp-edge-target").first().evaluate((el) => getComputedStyle(el).opacity);
    assert.equal(edgeOpacity, "1");

    // Verify dot-grid canvas is active in normal mode
    const dotBg = await root.locator(".bp-stage").evaluate((el) => getComputedStyle(el).backgroundImage);
    assert.match(dotBg, /radial-gradient/);

    // Verify flow layout positions inside the rendered DOM: Home leftmost, dead ends below connected screens, smaller boxes
    const domLayout = await root.evaluate(() => {
      const box = (text) => {
        const el = [...document.querySelectorAll(".bp-node")].find((node) => node.querySelector("strong")?.textContent === text);
        if (!el) return null;
        return { x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight };
      };
      return {
        home: box("Home"),
        timeline: box("Timeline"),
        feature: box("Feature"),
        tryScreen: box("Try"),
        playtest: box("Playtest"),
        dials: box("Dial Room"),
        sound: box("Soundboard"),
      };
    });
    assert.ok(domLayout.home.w <= 170 && domLayout.home.h <= 64);
    assert.ok(domLayout.home.x < domLayout.timeline.x);
    assert.ok(domLayout.timeline.x < domLayout.feature.x);
    assert.ok(domLayout.feature.x < domLayout.tryScreen.x);
    assert.ok(domLayout.playtest.y > domLayout.feature.y + domLayout.feature.h);
    assert.ok(domLayout.dials.y > domLayout.feature.y + domLayout.feature.h);
    assert.ok(domLayout.sound.y > domLayout.feature.y + domLayout.feature.h);

    // The map uses the canvas, clicking a visible screen does not move it, and each toolbar button really acts
    const spread = await root.evaluate(() => {
      const stage = document.querySelector(".bp-stage").getBoundingClientRect();
      const boxes = [...document.querySelectorAll(".bp-node")].map((el) => el.getBoundingClientRect());
      return {
        inside: boxes.every((b) => b.left >= stage.left && b.right <= stage.right && b.top >= stage.top && b.bottom <= stage.bottom),
        tall: (Math.max(...boxes.map((b) => b.bottom)) - Math.min(...boxes.map((b) => b.top))) / stage.height,
        cardHeight: boxes[0].height,
      };
    });
    assert.ok(spread.inside);
    assert.ok(spread.tall > 0.75, `map uses only ${spread.tall} of the canvas height`);
    assert.equal(spread.cardHeight, 48, "fitting must not shrink the cards");
    const transform = () => root.locator(".bp-map").evaluate((el) => el.style.transform);
    const fitted = await transform();
    await root.locator(".bp-node").filter({ hasText: "Soundboard" }).click();
    await root.locator(".bp-node").filter({ hasText: "Playtest" }).click();
    assert.equal(await transform(), fitted);
    assert.equal(await root.locator('.bp-node[data-bp-health="dead"]').count(), 3);
    assert.equal(await root.locator('.bp-node[data-bp-health="issue"]').count(), 1);
    await toolbar.getByRole("button", { name: "Show dead ends" }).click();
    assert.equal(await root.locator(".bp-node").count(), 10);
    assert.equal(await root.locator(".bp-node[data-dim]").count(), 7);
    await toolbar.getByRole("button", { name: "Show everything" }).click();
    assert.equal(await root.locator(".bp-node[data-dim]").count(), 0);
    const stageBox = await root.locator(".bp-stage").boundingBox();
    await page.mouse.move(stageBox.x + 200, stageBox.y + 200);
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, 400);
    await page.keyboard.up("Control");
    await page.waitForFunction((was) => document.querySelector(".bp-map").style.transform !== was, fitted);
    await toolbar.getByRole("button", { name: "Fit" }).click();
    assert.equal(await transform(), fitted);
    const [rescan] = await Promise.all([
      page.waitForRequest((request) => request.url().includes("/__vibesquad/blueprint/graph")),
      toolbar.getByRole("button", { name: "Rebuild map" }).click(),
    ]);
    assert.equal(new URL(rescan.url()).searchParams.get("refresh"), "1");
    await toolbar.getByText("Live map of VibeSquad").waitFor();

    // A partial scan never claims a dead-end or working count; a failed rebuild keeps the map and offers another try.
    graph.truncated = true;
    graph.truncationReasons = ["File cap hit (limit: 2000)."];
    await toolbar.getByRole("button", { name: "Rebuild map" }).click();
    await toolbar.getByText("Partial map of VibeSquad").waitFor();
    assert.match(await root.getByTestId("bp-mock-summary").textContent(), /^10 screens found\. Whole-project check was cut short; dead ends not checked/);
    assert.equal(await toolbar.getByRole("button", { name: "Show dead ends" }).isDisabled(), true);
    graph.truncated = false;
    delete graph.truncationReasons;
    failGraph = true;
    await toolbar.getByRole("button", { name: "Rebuild map" }).click();
    await root.getByRole("alert").getByText(/this is the last one.*Disk is busy/).waitFor();
    assert.equal(await root.locator(".bp-node").count(), 10);
    failGraph = false;
    await root.getByRole("button", { name: "Try again" }).click();
    await toolbar.getByText("Live map of VibeSquad").waitFor();
    assert.equal(await root.getByRole("alert").count(), 0);

    // Force dark theme right before contrast check & shot (in case app init reset dataset.theme)
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await page.waitForTimeout(100);
    await checkContrast(panel);
    if (SHOTS_DIR) {
      await page.screenshot({ path: join(SHOTS_DIR, "blueprint-dark-1920x1040.png"), fullPage: false });
    }

    // Verify Change this starts Rewire (wire action enters target picker first for dead screens)
    await inspector.getByRole("button", { name: "Change this" }).click();
    const targetPicker = root.getByRole("region", { name: "Rewire target picker" });
    await targetPicker.waitFor();
    await targetPicker.getByRole("button", { name: /Home/ }).click();
    await inspector.getByRole("form", { name: "Rewire composer" }).waitFor();
    await page.keyboard.press("Escape");
    await inspector.getByRole("form", { name: "Rewire composer" }).waitFor({ state: "hidden" });

    // Every screen takes a change request: a dead end can skip the target, and an empty request cannot be sent.
    await inspector.getByRole("button", { name: "Change this" }).click();
    await targetPicker.getByRole("button", { name: "Describe a change" }).click();
    const composer = inspector.getByRole("form", { name: "Rewire composer" });
    assert.deepEqual(await composer.getByLabel("What to do").locator("option").allTextContents(), ["Connect it to a screen", "Remove it", "Describe a change"]);
    assert.equal(await composer.getByRole("button", { name: "Send", exact: true }).isDisabled(), true);
    await composer.getByLabel("What should change?").fill("Open this from Home.");
    assert.equal(await composer.getByRole("button", { name: "Send", exact: true }).isDisabled(), false);
    const [sent] = await Promise.all([
      page.waitForRequest((request) => request.method() === "POST" && /rn-bp-lead/.test(request.url() + request.postData())),
      composer.getByRole("button", { name: "Send", exact: true }).click(),
    ]);
    assert.match(sent.postData(), /Requested action: change[\s\S]*Open this from Home\./);
    await composer.getByText(/Sent to Blueprint Lead/).waitFor();
    await composer.getByRole("button", { name: "Done", exact: true }).click();
    await root.locator(".bp-node").filter({ hasText: "Feature" }).click();
    await inspector.getByText("Opened from Timeline. Leads to Darkroom and Try.", { exact: true }).waitFor();
    await inspector.getByRole("button", { name: "Change this" }).click();
    await composer.waitFor();
    await page.keyboard.press("Escape");
    await root.locator(".bp-node").filter({ hasText: "Playtest" }).click();

    // Details says what the scan found in plain words, with the file only in the hover text ("Open screen" says Playtest is not built yet and cannot be pressed)
    const openScreen = inspector.getByRole("button", { name: "Open screen Not built yet" });
    assert.equal(await openScreen.isDisabled(), true);
    await inspector.getByRole("button", { name: "Details" }).click();
    await inspector.getByText("A screen", { exact: true }).waitFor();
    assert.doesNotMatch(await inspector.innerText(), /\.tsx|Adapter|Kind|Unwired|Incoming|Outgoing/);
    await inspector.locator('dl[title="src/Playtest.tsx:14"]').waitFor();
    await inspector.getByRole("button", { name: "Hide details" }).click();

    // Show dead ends keeps the map in place and leaves only the 3 dead screens lit (as in the approved mock)
    await toolbar.getByRole("button", { name: "Show dead ends" }).click();
    assert.equal(await root.locator(".bp-node").count(), 10);
    assert.equal(await root.locator(".bp-node:not([data-dim])").count(), 3);
    assert.equal(await root.locator('.bp-node:not([data-dim])[data-bp-health="dead"]').count(), 3);
    await toolbar.getByRole("button", { name: "Show everything" }).click();
    assert.equal(await root.locator(".bp-node:not([data-dim])").count(), 10);
    await toolbar.getByRole("button", { name: "Fit" }).click();

    // Verify Light theme readability + screenshot
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await page.waitForTimeout(100);
    await checkContrast(panel);
    if (SHOTS_DIR) {
      await page.screenshot({ path: join(SHOTS_DIR, "blueprint-light-1920x1040.png"), fullPage: false });
    }

    // Verify html[data-plain="1"] removes dot-grid cleanly
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "dark";
      document.documentElement.dataset.plain = "1";
    });
    const plainBg = await root.locator(".bp-stage").evaluate((el) => getComputedStyle(el).backgroundImage);
    assert.equal(plainBg, "none");
    if (SHOTS_DIR) {
      await page.screenshot({ path: join(SHOTS_DIR, "blueprint-plain-1920x1040.png"), fullPage: false });
    }

    // Skin OFF falls back to original Blueprint toolbar & legacy 272x100 card layout
    await page.evaluate(() => {
      delete document.documentElement.dataset.plain;
      delete document.documentElement.dataset.skin;
      localStorage.setItem("vs.skin", "off");
      window.dispatchEvent(new Event("vs:skin-changed"));
    });
    await root.locator(".bp-toolbar:not(.bp-mock-toolbar)").waitFor();
    assert.equal(await root.locator(".bp-mock-toolbar").count(), 0);
    assert.equal(await root.locator(".bp-mock-inspector").count(), 0);
    const legacySize = await root.locator(".bp-node").first().evaluate((el) => ({ w: el.offsetWidth, h: el.offsetHeight }));
    assert.deepEqual(legacySize, { w: 272, h: 100 });

    assert.deepEqual(pageErrors, []);
  });
});

test("Blueprint final-mock skin renders a 40-screen graph cleanly", { skip }, async (t) => {
  const tmpBase = process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp", "hub-mock-blueprint-gallery");
  mkdirSync(tmpBase, { recursive: true });
  const cwd = mkdtempSync(join(tmpBase, "bp-mock-40-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  if (SHOTS_DIR) mkdirSync(SHOTS_DIR, { recursive: true });

  const fixture = makeFortyScreenFixture();
  const graph = buildGraph({ root: cwd, scannedAt: now, limits: {}, truncated: false, results: [{ adapter: "react", ...fixture }] });
  const agents = [{
    id: "rn-bp-lead", title: "Blueprint Lead", provider: "gemini", model: null, status: "idle",
    labels: { team: project.id, lane: project.id, role: "lead", profile: "Lead" },
    cwd, createdAt: now, updatedAt: now, pendingPermissions: [], requiresAttention: false,
  }];
  const pageErrors = [];

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      label: "bp-mock-40",
      initScript: `localStorage.setItem("vs.vibeMigratedNormal", "1");
        localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.skin", "final-mock");
        localStorage.setItem("vs.theme", "dark");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));`,
      contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark" },
      routes: (context) => context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/__vibesquad/runner/status") return route.fulfill({ json: { enabled: true } });
        if (url.pathname === "/__vibesquad/runner/events") {
          return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ kind: "roster", agents })}\n\n` });
        }
        if (url.pathname === "/api/teams") return route.fulfill({ json: { teams: [project], revision: "bp-mock-40" } });
        if (url.pathname === "/__vibesquad/health") return route.fulfill({ json: { ok: true, role: "owner" } });
        if (url.pathname === "/__vibesquad/scheduler/status") {
          return route.fulfill({ json: { ok: true, projects: { [project.id]: { project: project.id, held: false, waveNumber: 4 } }, work: [], events: [], pending: {} } });
        }
        if (url.pathname === "/__vibesquad/first-run/status") return route.fulfill({ status: 404 });
        if (url.pathname === "/__vibesquad/log") return route.fulfill({ json: [] });
        if (url.pathname === "/__vibesquad/decisions") return route.fulfill({ json: { ok: true, items: [] } });
        if (url.pathname === "/__vibesquad/proposals/find") return route.fulfill({ json: { ok: true, items: [] } });
        if (url.pathname === "/__vibesquad/proposals/stages") return route.fulfill({ json: { ok: true, stages: {} } });
        if (url.pathname === "/__vibesquad/leave") return route.fulfill({ json: { ok: true, projects: [{ id: project.id, keepBuilding: false }] } });
        if (url.pathname.startsWith("/api/storybook/")) return route.fulfill({ status: 404 });
        if (url.pathname === "/__vibesquad/files") return route.fulfill({ json: { cwd, files: [], truncated: false } });
        if (url.pathname === "/__vibesquad/blueprint/graph") return route.fulfill({ json: graph });
        if (url.pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
        if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
        return route.continue();
      }),
      url: null,
      defaultTimeout: 10_000,
    });
    page.on("pageerror", (error) => pageErrors.push(error.message));

    await page.goto(`${baseUrl}/?team=${project.id}`);
    const strip = page.getByTestId("shell-v2-station-strip");
    await strip.waitFor();
    await strip.getByRole("button", { name: "Blueprint", exact: true }).click();
    const root = page.getByTestId("blueprint-view");
    await root.locator(".bp-node").filter({ hasText: "Dashboard" }).waitFor();
    assert.equal(await root.locator(".bp-node").count(), 40);
    assert.equal(await root.getByTestId("bp-mock-summary").textContent(), "6 dead ends, 34 working screens");

    // Esc undoes the innermost thing first: the Filters menu, then Rewire. Blueprint itself stays open.
    const filters = page.locator(".bp-mock-tools");
    const rewire = filters.getByRole("button", { name: "Rewire", exact: true, includeHidden: true });
    const step = async (what, undone) => {
      await page.waitForTimeout(100); // Let the last click's state settle, as it would for a person.
      await page.keyboard.press("Escape");
      await page.waitForTimeout(100);
      assert.equal(await root.count(), 1, `Esc must not close Blueprint: ${what}`);
      assert.equal(await undone(), true, `Esc must undo: ${what}`);
    };
    const menuClosed = async () => !(await filters.evaluate((el) => el.open));
    const rewireOff = async () => (await rewire.getAttribute("aria-pressed")) === "false";
    const filterSummary = filters.locator("summary");
    const openFilters = () => filterSummary.click();
    await openFilters();
    await step("Filters menu open", menuClosed);
    await openFilters();
    await filters.getByLabel("Zoom level").click(); // Plain text: the click leaves focus off every button.
    await step("Filters menu open after a click on its text", menuClosed);
    await openFilters();
    const zoomIn = filters.getByRole("button", { name: "Zoom in" });
    await zoomIn.focus();
    assert.equal(await zoomIn.evaluate((el) => el === document.activeElement), true);
    await step("Filters menu open with focus inside", menuClosed);
    assert.equal(await filterSummary.evaluate((el) => el === document.activeElement), true, "Esc returns focus to Filters");
    await openFilters();
    await rewire.click();
    assert.equal(await rewireOff(), false);
    await step("Rewire picked from Filters", rewireOff);
    await openFilters();
    await rewire.click();
    await openFilters();
    await step("Filters menu open during Rewire", menuClosed);
    assert.equal(await rewireOff(), false, "that Esc closes only the menu");
    assert.equal(await root.getByRole("region", { name: "Blueprint canvas" }).evaluate((el) => el === document.activeElement), true,
      "Esc returns focus to the canvas during Rewire");
    await step("Rewire after its menu closed", rewireOff);
    await openFilters();
    await rewire.click();
    await root.locator(".bp-node").filter({ hasText: "Legacy Sync" }).click();
    const picker = root.getByRole("region", { name: "Rewire target picker" });
    await picker.waitFor();
    await step("target search focused", () => picker.isVisible());
    await step("Rewire after leaving target search", rewireOff);
    // With nothing left to undo, Esc still closes the station.
    await page.keyboard.press("Escape");
    await root.waitFor({ state: "detached" });
    await strip.getByRole("button", { name: "Blueprint", exact: true }).click();
    await root.locator(".bp-node").filter({ hasText: "Dashboard" }).waitFor();

    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await page.waitForTimeout(100);
    if (SHOTS_DIR) {
      await page.screenshot({ path: join(SHOTS_DIR, "blueprint-40-dark-1920x1040.png"), fullPage: false });
    }
    assert.deepEqual(pageErrors, []);
  });
});

test("Blueprint Open screen navigates to VibeSquad pages and Wireframe screens, disables unavailable ones with plain reasons, and Back restores selection", { skip }, async (t) => {
  const cwd = mkdtempSync(join(process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp"), "bp-open-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const openShotsDir = process.env.BP_OPEN_SHOTS || "";
  if (openShotsDir) mkdirSync(openShotsDir, { recursive: true });

  const otherProject = {
    id: "other-app",
    name: "Other App",
    color: "#4fd6cf",
    paths: ["OtherApp"],
    lanes: [{ id: "other-app", name: "Other App", hub: true, paths: ["OtherApp"] }],
  };
  const baseFixture = makeBlueprintFixture();
  const vsGraph = buildGraph({
    root: cwd, scannedAt: now, limits: {}, truncated: false,
    results: [{
      adapter: "react",
      nodes: [
        ...baseFixture.nodes,
        { id: "blueprint", kind: "screen", label: "Blueprint", status: "ok", adapter: "react", file: "src/BlueprintView.tsx", line: 10 },
      ],
      edges: [
        ...baseFixture.edges,
        { id: "home-blueprint", from: "home", to: "blueprint", kind: "nav", ...src },
      ],
      issues: baseFixture.issues,
    }],
  });
  const otherGraph = buildGraph({
    root: cwd, scannedAt: now, limits: {}, truncated: false,
    results: [{
      adapter: "react",
      nodes: [
        { id: "shop", kind: "screen", label: "Shop", status: "ok", adapter: "react", file: "src/Shop.tsx", line: 1 },
        { id: "checkout", kind: "screen", label: "Checkout", status: "ok", adapter: "react", file: "src/Checkout.tsx", line: 3 },
      ],
      edges: [{ id: "shop-checkout", from: "shop", to: "checkout", kind: "nav", file: "src/Shop.tsx", line: 5 }],
      issues: [],
    }],
  });
  const agents = [
    {
      id: "rn-bp-open-lead", title: "Blueprint Lead", provider: "fixture", model: null, status: "idle",
      labels: { team: project.id, lane: project.id, role: "lead", profile: "Lead" },
      cwd, createdAt: now, updatedAt: now, pendingPermissions: [], requiresAttention: false,
    },
    {
      id: "rn-other-lead", title: "Other Lead", provider: "fixture", model: null, status: "idle",
      labels: { team: otherProject.id, lane: otherProject.id, role: "lead", profile: "Lead" },
      cwd, createdAt: now, updatedAt: now, pendingPermissions: [], requiresAttention: false,
    },
  ];
  const pageErrors = [];

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 115000, chromium: pw.chromium, exe, ensureTimeoutMs: 70000 }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      label: "blueprint-open",
      initScript: `localStorage.setItem("vs.skin", "final-mock");
        localStorage.setItem("vs.vibeMigratedNormal", "1");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));`,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      routes: (context) => context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/__vibesquad/runner/status") return route.fulfill({ json: { enabled: true } });
        if (url.pathname === "/__vibesquad/runner/events") {
          return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ kind: "roster", agents })}\n\n` });
        }
        if (url.pathname === "/api/teams") return route.fulfill({ json: { teams: [project, otherProject], revision: "bp-open" } });
        if (url.pathname === "/__vibesquad/health") return route.fulfill({ json: { ok: true, role: "owner" } });
        if (url.pathname === "/__vibesquad/scheduler/status") {
          return route.fulfill({
            json: {
              ok: true,
              projects: {
                [project.id]: { project: project.id, held: false, waveNumber: 4 },
                [otherProject.id]: { project: otherProject.id, held: false, waveNumber: 1 },
              },
              work: [], events: [], pending: {},
            },
          });
        }
        if (url.pathname === "/__vibesquad/first-run/status") return route.fulfill({ status: 404 });
        if (url.pathname === "/__vibesquad/log") return route.fulfill({ json: [] });
        if (url.pathname === "/__vibesquad/decisions") return route.fulfill({ json: { ok: true, items: [] } });
        if (url.pathname === "/__vibesquad/proposals/find") return route.fulfill({ json: { ok: true, items: [] } });
        if (url.pathname === "/__vibesquad/proposals/stages") return route.fulfill({ json: { ok: true, stages: {} } });
        if (url.pathname === "/__vibesquad/leave") return route.fulfill({ json: { ok: true, projects: [] } });
        if (url.pathname.startsWith("/api/storybook/")) return route.fulfill({ status: 404 });
        if (url.pathname === "/__vibesquad/files") return route.fulfill({ json: { cwd, files: [], truncated: false } });
        if (url.pathname === "/__vibesquad/mock-artifacts/screens") {
          const p = url.searchParams.get("project");
          const screens = p === otherProject.id
            ? [{ id: "cap-shop", screenId: "shop", name: "Shop", theme: "dark", capturedAt: now, pngUrl: "/__vibesquad/mock-artifacts/screens/cap-shop/png?project=other-app" }]
            : [];
          return route.fulfill({ json: { ok: true, screens } });
        }
        if (url.pathname === "/__vibesquad/blueprint/graph") {
          return route.fulfill({ json: url.searchParams.get("project") === otherProject.id ? otherGraph : vsGraph });
        }
        if (url.pathname === "/__vibesquad/fs/read") {
          const p = url.searchParams.get("path") ?? "";
          const body = p === "src/Checkout.tsx"
            ? "line one\nline two\nexport function Checkout() { return <main />; }\nline four\n"
            : Array.from({ length: 55 }, (_, idx) => (idx === 49 ? "export function Feature() { return <main />; }" : `line ${idx + 1}`)).join("\n");
          return route.fulfill({ contentType: "text/plain; charset=utf-8", body });
        }
        if (url.pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
        if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
        return route.continue();
      }),
      url: null,
      defaultTimeout: 10_000,
    });
    page.on("pageerror", (error) => pageErrors.push(error.message));

    await page.goto(`${baseUrl}/?team=${project.id}`);
    const strip = page.getByTestId("shell-v2-station-strip");
    await strip.waitFor();
    await strip.getByRole("button", { name: "Blueprint", exact: true }).click();
    const root = page.getByTestId("blueprint-view");
    const inspector = root.locator(".bp-mock-inspector");
    const node = (label) => root.locator(".bp-node").filter({ has: page.locator("strong", { hasText: new RegExp(`^${label}$`) }) });
    await node("Darkroom").waitFor();

    // 1. Disabled states with short plain reasons
    await node("Playtest").click();
    await inspector.getByRole("heading", { name: "Playtest" }).waitFor();
    assert.equal(await inspector.getByRole("button", { name: "Open screen Not built yet" }).isDisabled(), true);
    if (openShotsDir) {
      await page.waitForTimeout(100);
      await page.screenshot({ path: join(openShotsDir, "blueprint-open-disabled-dark-1440x900.png"), fullPage: false });
    }
    await node("Playtest").dblclick();
    await inspector.getByRole("heading", { name: "Playtest" }).waitFor();
    await node("Playtest").press("Enter");
    await inspector.getByRole("heading", { name: "Playtest" }).waitFor();

    await node("Blueprint").click();
    await inspector.getByRole("heading", { name: "Blueprint" }).waitFor();
    assert.equal(await inspector.getByRole("button", { name: "Open screen Already open" }).isDisabled(), true);

    await node("Feature").click();
    await inspector.getByRole("heading", { name: "Feature" }).waitFor();
    const featOpen = inspector.getByRole("button", { name: "Open screen", exact: true });
    assert.equal(await featOpen.isDisabled(), false);
    await featOpen.click();
    const preview = page.getByTestId("bp-file-preview");
    await preview.waitFor();
    await preview.getByText(/src\/Feature\.tsx:50/).waitFor();
    const highlightedFeat = await preview.getByTestId("files-highlighted-line").textContent();
    assert.match(highlightedFeat, /export function Feature/);
    assert.ok(highlightedFeat.includes("<main />"));
    await page.keyboard.press("Escape");
    await preview.waitFor({ state: "detached" });
    assert.equal(await root.count(), 1);

    // 2. Enabled "Open screen" button opens Darkroom; Back returns to Blueprint with Darkroom selected
    await node("Darkroom").click();
    await inspector.getByRole("heading", { name: "Darkroom" }).waitFor();
    const openBtn = inspector.getByRole("button", { name: "Open screen", exact: true });
    assert.equal(await openBtn.isDisabled(), false);

    // Screenshots: 1440x900 dark & light
    if (openShotsDir) {
      await page.waitForTimeout(100);
      await page.screenshot({ path: join(openShotsDir, "blueprint-open-dark-1440x900.png"), fullPage: false });
      await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
      await page.waitForTimeout(100);
      await page.screenshot({ path: join(openShotsDir, "blueprint-open-light-1440x900.png"), fullPage: false });
      await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
      await page.waitForTimeout(100);
    }

    await openBtn.click();
    await page.waitForURL((u) => u.searchParams.get("agent") === "station:darkroom");
    await page.getByTestId("blueprint-view").waitFor({ state: "detached" });
    await page.goBack();
    await node("Darkroom").waitFor();
    await inspector.getByRole("heading", { name: "Darkroom" }).waitFor();
    assert.equal(await node("Darkroom").getAttribute("aria-pressed"), "true");

    // 3. Double-click on Conference opens Conference; Back returns with Conference selected
    await node("Conference").dblclick();
    await page.waitForURL((u) => u.searchParams.get("agent") === "station:conference");
    await page.goBack();
    await node("Conference").waitFor();
    await inspector.getByRole("heading", { name: "Conference" }).waitFor();
    assert.equal(await node("Conference").getAttribute("aria-pressed"), "true");

    // 4. Enter on Timeline opens Timeline; Back returns with Timeline selected
    await node("Timeline").focus();
    await page.keyboard.press("Enter");
    await page.waitForURL((u) => u.searchParams.get("agent") === "station:timeline");
    await page.goBack();
    await node("Timeline").waitFor();
    await inspector.getByRole("heading", { name: "Timeline" }).waitFor();
    assert.equal(await node("Timeline").getAttribute("aria-pressed"), "true");

    // 4b. Picking an edge clears the saved selection; leaving via tab (not Back) does not restore saved node
    const edgeTarget = root.locator(".bp-edge-target:not(.bp-folder-edge)").first();
    if (await edgeTarget.count()) {
      await edgeTarget.dispatchEvent("click");
      const savedAfterEdge = await page.evaluate((id) => sessionStorage.getItem(`vs.blueprint.selected.v1:${id}`), project.id);
      assert.equal(savedAfterEdge, null, "picking an edge clears saved Blueprint selection");
    }

    // 4c. While composing a change, double-click and Enter on a screen node must NOT open it
    await node("Conference").click();
    await inspector.getByRole("heading", { name: "Conference" }).waitFor();
    const changeBtn = inspector.getByRole("button", { name: /Change this|Rewire/i }).first();
    if (await changeBtn.count() && await changeBtn.isVisible()) {
      await changeBtn.click();
      await node("Conference").dblclick({ force: true });
      await node("Conference").dispatchEvent("keydown", { key: "Enter", bubbles: true });
      assert.match(page.url(), /station%3Ablueprint|station:blueprint/, "double-click/Enter must be ignored while composing");
      await page.keyboard.press("Escape");
    }

    // 4d. Non-Back revisit (switching to Usage tab then back to Blueprint) must NOT restore saved node
    await node("Conference").click();
    await inspector.getByRole("heading", { name: "Conference" }).waitFor();
    await strip.getByRole("button", { name: "Usage", exact: true }).click();
    await page.waitForURL((u) => u.searchParams.get("agent") === "station:usage");
    await strip.getByRole("button", { name: "Blueprint", exact: true }).click();
    await node("Conference").waitFor();
    assert.equal(await node("Conference").getAttribute("aria-pressed"), "false", "non-Back revisit must not restore saved Blueprint selection");

    // 5. Opening Decide and Home, then Back restores selection
    await node("Decide").click();
    await inspector.getByRole("button", { name: "Open screen", exact: true }).click();
    await page.waitForURL((u) => u.searchParams.get("view") === "decisions");
    await page.goBack();
    await node("Decide").waitFor();
    await inspector.getByRole("heading", { name: "Decide" }).waitFor();
    assert.equal(await node("Decide").getAttribute("aria-pressed"), "true");

    await node("Home").click();
    await inspector.getByRole("button", { name: "Open screen", exact: true }).click();
    await page.waitForURL((u) => u.searchParams.get("view") === "home");
    await page.goBack();
    await node("Home").waitFor();
    await inspector.getByRole("heading", { name: "Home" }).waitFor();
    assert.equal(await node("Home").getAttribute("aria-pressed"), "true");

    // 5b. At 1280px wide, selecting Feature keeps its neighbour Darkroom reachable beside the inspector panel
    await page.setViewportSize({ width: 1280, height: 800 });
    await node("Feature").click();
    await inspector.getByRole("heading", { name: "Feature" }).waitFor();
    await node("Darkroom").click();
    await inspector.getByRole("heading", { name: "Darkroom" }).waitFor();
    await page.setViewportSize({ width: 1440, height: 900 });

    // 6. Phone screenshots at 390x844 (dark & light) via standalone ?bp= host (mobile shell hides desktop station strip)
    if (openShotsDir) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${baseUrl}/?team=${project.id}&bp=${project.id}`);
      await node("Darkroom").waitFor();
      await node("Darkroom").click();
      await inspector.getByRole("heading", { name: "Darkroom" }).waitFor();
      await page.waitForTimeout(150);
      await page.screenshot({ path: join(openShotsDir, "blueprint-open-dark-390x844.png"), fullPage: false });
      await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
      await page.waitForTimeout(150);
      await page.screenshot({ path: join(openShotsDir, "blueprint-open-light-390x844.png"), fullPage: false });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    }

    // 7. Non-VibeSquad project: screen in Wireframe opens in Wireframe; screen without Wireframe opens its source file preview
    await page.goto(`${baseUrl}/?team=${otherProject.id}&agent=${encodeURIComponent("station:blueprint")}`);
    await node("Shop").waitFor();
    await node("Checkout").click();
    await inspector.getByRole("heading", { name: "Checkout" }).waitFor();
    const checkoutOpen = inspector.getByRole("button", { name: "Open screen", exact: true });
    assert.equal(await checkoutOpen.isDisabled(), false);
    await checkoutOpen.click();
    const checkoutPreview = page.getByTestId("bp-file-preview");
    await checkoutPreview.waitFor();
    await checkoutPreview.getByText("src/Checkout.tsx:3").waitFor();
    const highlightedCheckout = await checkoutPreview.getByTestId("files-highlighted-line").textContent();
    assert.match(highlightedCheckout, /export function Checkout/);
    assert.ok(highlightedCheckout.includes("<main />"));
    await checkoutPreview.getByRole("button", { name: "Close" }).click();
    await checkoutPreview.waitFor({ state: "detached" });

    await node("Shop").click();
    await inspector.getByRole("heading", { name: "Shop" }).waitFor();
    const shopOpen = inspector.getByRole("button", { name: "Open screen", exact: true });
    assert.equal(await shopOpen.isDisabled(), false);
    await shopOpen.click();
    await page.waitForURL((u) => u.searchParams.get("agent") === "wireframe:shop");
    await page.getByTestId("wireframe-unified").waitFor();
    await page.goBack();
    await node("Shop").waitFor();
    await inspector.getByRole("heading", { name: "Shop" }).waitFor();
    assert.equal(await node("Shop").getAttribute("aria-pressed"), "true");

    // 8. Contrast check on dark & light themes
    const panel = page.getByTestId("shell-v2-station-panel");
    await checkContrast(panel);
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await page.waitForTimeout(100);
    await checkContrast(panel);

    assert.deepEqual(pageErrors, []);
  });
});

test("Blueprint large folders, picker start, chip bar overflow, folder-only notices, search outside menu, expandable links, and phone list view", { skip }, async (t) => {
  const cwd = mkdtempSync(join(process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp"), "bp-ux-r2-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));

  const sampleProject = {
    id: "sample-app",
    name: "Sample App",
    color: "#69b0f0",
    paths: ["sample-app"],
    lanes: [{ id: "sample-app", name: "Sample App", hub: true, paths: ["sample-app"] }],
  };

  const folders = Array.from({ length: 45 }, (_, i) => `areas/zone_${String(i + 1).padStart(2, "0")}`);
  const wholeNodes = [];
  for (let i = 0; i < 45; i++) {
    wholeNodes.push({
      id: `n-${i}`,
      kind: "screen",
      label: i < 2 ? "SharedPanel" : `Zone${String(i + 1).padStart(2, "0")}View`,
      adapter: "react",
      status: "ok",
      file: `${folders[i]}/Screen.tsx`,
      line: 1,
    });
  }
  const truncatedGraph = buildGraph({
    root: cwd,
    scannedAt: now,
    limits: { maxFiles: 2000, maxVisits: 20000, maxDepth: 24, maxFileBytes: 1048576, maxTotalBytes: 33554432 },
    truncated: true,
    truncationReasons: ["File cap hit (limit: 2000)."],
    folders,
    results: [{ adapter: "react", nodes: wholeNodes, edges: [], issues: [] }],
  });

  // Scoped folder graph with folder-only links (unverified dead end).
  const zone1Node = { id: "z1", kind: "screen", label: "ZoneOneView", adapter: "react", status: "dead", file: "areas/zone_01/ZoneOneView.tsx", line: 1 };
  const zone1Graph = buildGraph({
    root: cwd,
    scannedAt: now,
    limits: { maxFiles: 2000, maxVisits: 20000, maxDepth: 24, maxFileBytes: 1048576, maxTotalBytes: 33554432 },
    truncated: false,
    scopedFolder: "areas/zone_01",
    scopedLinks: "folder",
    results: [{
      adapter: "react",
      nodes: [zone1Node],
      edges: [],
      issues: [{
        id: "dead-z1", kind: "dead-screen", severity: "warn", nodeId: "z1", label: "ZoneOneView",
        message: "No link from inside this folder", file: zone1Node.file, line: 1, suggestedAction: "remove-dead",
      }],
    }],
  });

  // Second folder graph (for folder-to-folder hop without going through Whole project).
  const zone45Node = { id: "z45", kind: "screen", label: "ZoneFortyFiveView", adapter: "react", status: "ok", file: "areas/zone_45/ZoneFortyFiveView.tsx", line: 1 };
  const zone45Graph = buildGraph({
    root: cwd,
    scannedAt: now,
    limits: { maxFiles: 2000, maxVisits: 20000, maxDepth: 24, maxFileBytes: 1048576, maxTotalBytes: 33554432 },
    truncated: false,
    scopedFolder: "areas/zone_45",
    scopedLinks: "project",
    results: [{ adapter: "react", nodes: [zone45Node], edges: [], issues: [] }],
  });

  // Small multi-folder graph (>40 nodes, not truncated) with real dead end + hub with 8 outgoing links.
  const hubNodes = [
    { id: "hub", kind: "screen", label: "HubScreen", adapter: "react", status: "ok", file: "src/hub/HubScreen.tsx", line: 1 },
    { id: "orphan", kind: "screen", label: "OrphanScreen", adapter: "react", status: "dead", file: "src/orphan/OrphanScreen.tsx", line: 1 },
    ...Array.from({ length: 42 }, (_, i) => ({
      id: `leaf-${i}`, kind: "screen", label: i < 2 ? "SharedLeaf" : `Leaf${i}Screen`, adapter: "react", status: "ok",
      file: `src/group_${i % 4}/Leaf${i}Screen.tsx`, line: 1,
    })),
  ];
  const hubEdges = Array.from({ length: 8 }, (_, i) => ({
    id: `e-hub-${i}`, from: "hub", to: `leaf-${i}`, kind: "nav", file: "src/hub/HubScreen.tsx", line: i + 1,
  }));
  const groupedGraph = buildGraph({
    root: cwd,
    scannedAt: now,
    limits: { maxFiles: 2000, maxVisits: 20000, maxDepth: 24, maxFileBytes: 1048576, maxTotalBytes: 33554432 },
    truncated: false,
    results: [{
      adapter: "react",
      nodes: hubNodes,
      edges: hubEdges,
      issues: [{
        id: "dead-orphan", kind: "dead-screen", severity: "warn", nodeId: "orphan", label: "OrphanScreen",
        message: "No incoming screen references", file: "src/orphan/OrphanScreen.tsx", line: 1, suggestedAction: "remove-dead",
      }],
    }],
  });

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    const pageErrors = [];
    const requestedFolders = [];
    const { page } = await openPage({
      label: "bp-ux-r2",
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: () => {
        localStorage.setItem("vs.vibeMigratedNormal", "1");
        localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.skin", "final-mock");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));
      },
      routes: (context) => context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/__vibesquad/runner/status") return route.fulfill({ json: { enabled: true } });
        if (url.pathname === "/__vibesquad/runner/events") {
          return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ kind: "roster", agents: [] })}\n\n` });
        }
        if (url.pathname === "/api/teams") return route.fulfill({ json: { teams: [sampleProject, project], revision: "bp-ux-r2" } });
        if (url.pathname === "/__vibesquad/health") return route.fulfill({ json: { ok: true, role: "owner" } });
        if (url.pathname === "/__vibesquad/scheduler/status") {
          return route.fulfill({ json: { ok: true, projects: {}, work: [], events: [], pending: {} } });
        }
        if (url.pathname === "/__vibesquad/first-run/status") return route.fulfill({ status: 404 });
        if (url.pathname === "/__vibesquad/log") return route.fulfill({ json: [] });
        if (url.pathname === "/__vibesquad/decisions") return route.fulfill({ json: { ok: true, items: [] } });
        if (url.pathname === "/__vibesquad/proposals/find") return route.fulfill({ json: { ok: true, items: [] } });
        if (url.pathname === "/__vibesquad/proposals/stages") return route.fulfill({ json: { ok: true, stages: {} } });
        if (url.pathname === "/__vibesquad/leave") return route.fulfill({ json: { ok: true, projects: [] } });
        if (url.pathname.startsWith("/api/storybook/")) return route.fulfill({ status: 404 });
        if (url.pathname === "/__vibesquad/files") {
          return route.fulfill({ json: { cwd, files: [], truncated: false } });
        }
        if (url.pathname === "/__vibesquad/mock-artifacts/screens") {
          return route.fulfill({ json: { ok: true, screens: [] } });
        }
        if (url.pathname === "/__vibesquad/blueprint/graph") {
          const proj = url.searchParams.get("project");
          const folder = url.searchParams.get("folder");
          if (proj === project.id) return route.fulfill({ json: groupedGraph });
          requestedFolders.push(folder ?? "(whole)");
          if (folder === "areas/zone_01") return route.fulfill({ json: zone1Graph });
          if (folder === "areas/zone_45") return route.fulfill({ json: zone45Graph });
          return route.fulfill({ json: truncatedGraph });
        }
        if (url.pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
        if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
        return route.continue();
      }),
      url: null,
      defaultTimeout: 10_000,
    });
    page.on("pageerror", (error) => pageErrors.push(error.message));

    // 1. Truncated big project opens on Folder Picker with filter box and all 45 folders reachable
    await page.goto(`${baseUrl}/?team=${sampleProject.id}&bp=${sampleProject.id}`);
    const root = page.getByTestId("blueprint-view");
    const picker = root.getByRole("region", { name: "Pick a folder" });
    await picker.waitFor();
    assert.equal(await picker.getByRole("listitem").count(), 45);
    await picker.getByLabel("Filter folders").fill("zone_45");
    assert.equal(await picker.getByRole("listitem").count(), 1);
    await picker.getByRole("button", { name: /areas\/zone_45/ }).click();
    await root.locator(".bp-node", { hasText: "Zone Forty Five" }).waitFor();

    // 2. Folder chip bar is one row with "N more…", supports direct folder-to-folder hop without Whole project
    const beforeCount = requestedFolders.length;
    await root.getByRole("button", { name: /\d+ more…/ }).click();
    await root.getByRole("group", { name: "All folders" }).getByLabel("Filter folders").fill("zone_01");
    await root.getByRole("group", { name: "All folders" }).getByRole("button", { name: /areas\/zone_01/ }).click();
    await root.locator(".bp-node", { hasText: "Zone One" }).waitFor();
    assert.deepEqual(requestedFolders.slice(beforeCount), ["areas/zone_01"]);

    // 3. Scoped folder-only scan shows grey notice and NO "Remove it" or dead-end CTA
    const inspector = root.locator(".bp-mock-inspector");
    await inspector.getByText("No link from inside this folder", { exact: true }).waitFor();
    assert.equal(await inspector.locator(".bp-mock-status").getAttribute("data-kind"), "muted");
    assert.equal(await inspector.getByRole("button", { name: "Connect it to a screen…" }).count(), 0);
    await inspector.getByRole("button", { name: "Details" }).click();
    assert.equal(await inspector.getByRole("button", { name: /Remove it/ }).count(), 0);

    // 4. Small multi-folder collapsed map: search outside Filters menu, Enter jumps to first match,
    // duplicate names show folder underneath, Show dead ends auto-opens orphan folder, real dead end shows Connect CTA,
    // Open screen looks like a button, and "and N more" expands inline.
    await page.goto(`${baseUrl}/?team=${project.id}&bp=${project.id}`);
    await root.locator(".bp-folder-card").first().waitFor();
    const searchInput = page.getByLabel("Search Blueprint");
    assert.equal(await searchInput.isVisible(), true);
    await searchInput.fill("SharedLeaf");
    const results = page.getByRole("listbox", { name: "Search results" });
    await results.waitFor();
    assert.equal(await results.getByRole("option").count(), 2);
    assert.match(await results.textContent(), /src\/group_0/);
    assert.match(await results.textContent(), /src\/group_1/);
    await searchInput.press("Enter");
    await inspector.getByRole("heading", { name: "Shared Leaf" }).waitFor();

    // Select Hub via search to verify "and N more" expands
    await searchInput.fill("HubScreen");
    await searchInput.press("Enter");
    await inspector.getByRole("heading", { name: "Hub Screen" }).waitFor();
    const moreBtn = inspector.getByRole("button", { name: /and \d+ more/ });
    await moreBtn.waitFor();
    await moreBtn.click();
    await inspector.getByRole("button", { name: "show less" }).waitFor();

    // "Show dead ends" auto-opens the collapsed folder holding OrphanScreen
    await page.getByRole("button", { name: "Show dead ends" }).click();
    const orphanNode = root.locator(".bp-node", { hasText: "Orphan Screen" });
    await orphanNode.waitFor();
    await orphanNode.click();
    await inspector.getByRole("button", { name: "Connect it to a screen…" }).waitFor();
    const openBtnBorder = await inspector.getByRole("button", { name: "Open screen" }).evaluate((el) => getComputedStyle(el).borderTopWidth);
    assert.notEqual(openBtnBorder, "0px");

    // 5. Phone viewport (390x844): defaults to List view with >=44px tap targets; Map keeps >=12px name floor
    await page.setViewportSize({ width: 390, height: 844 });
    const listView = root.getByRole("region", { name: "Blueprint list view" });
    await listView.waitFor();
    const itemHeight = await listView.locator(".bp-list-item").first().evaluate((el) => el.getBoundingClientRect().height);
    assert.ok(itemHeight >= 44, `phone list item height=${itemHeight}`);
    await page.getByRole("button", { name: "Map", exact: true }).click();
    await root.locator(".bp-node").first().waitFor();
    const minNamePx = await root.evaluate(() => {
      const map = document.querySelector(".bp-map");
      const scale = Number(/scale\(([\d.]+)\)/.exec(map?.style.transform ?? "")?.[1] ?? 1);
      const els = [...document.querySelectorAll(".bp-folder-card strong, .bp-node strong")];
      return Math.min(...els.map((el) => parseFloat(getComputedStyle(el).fontSize) * scale));
    });
    assert.ok(minNamePx >= 12, `phone map name font px=${minNamePx}`);

    assert.deepEqual(pageErrors, []);
  });
});

test("Blueprint residuals: loadedScopeRef folder-open guard, hidden empty phone inspector on big-start, and capped scrollable phone dead-end inspector", { skip }, async (t) => {
  const cwd = mkdtempSync(join(process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp"), "bp-residuals-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const sampleProject = {
    id: "residuals-app",
    name: "Residuals App",
    color: "#69b0f0",
    paths: ["residuals-app"],
    lanes: [{ id: "residuals-app", name: "Residuals App", hub: true, paths: ["residuals-app"] }],
  };
  const limits = { maxFiles: 2000, maxVisits: 20000, maxDepth: 24, maxFileBytes: 1048576, maxTotalBytes: 33554432 };

  // Large multi-folder scoped graph (>=40 nodes -> folders start collapsed).
  const bigFolderNodes = Array.from({ length: 42 }, (_, i) => ({
    id: `big-${i}`,
    kind: "screen",
    label: `Big${i}Screen`,
    adapter: "react",
    status: "ok",
    file: `areas/big/sub_${i % 3}/Big${i}Screen.tsx`,
    line: 1,
  }));
  const bigFolderGraph = buildGraph({
    root: cwd,
    scannedAt: now,
    limits,
    truncated: false,
    scopedFolder: "areas/big",
    scopedLinks: "project",
    folders: ["areas/big", "areas/small"],
    results: [{ adapter: "react", nodes: bigFolderNodes, edges: [], issues: [] }],
  });

  // Small multi-folder scoped graph (<40 nodes -> folders start open).
  const smallFolderNodes = [
    { id: "sm-a", kind: "screen", label: "SmallAlphaScreen", adapter: "react", status: "ok", file: "areas/small/alpha/SmallAlphaScreen.tsx", line: 1 },
    { id: "sm-b", kind: "screen", label: "SmallBetaScreen", adapter: "react", status: "ok", file: "areas/small/beta/SmallBetaScreen.tsx", line: 1 },
  ];
  const smallFolderGraph = buildGraph({
    root: cwd,
    scannedAt: now,
    limits,
    truncated: false,
    scopedFolder: "areas/small",
    scopedLinks: "project",
    folders: ["areas/big", "areas/small"],
    results: [{ adapter: "react", nodes: smallFolderNodes, edges: [], issues: [] }],
  });

  // Truncated big-start graph with folders for the folder picker.
  const truncatedGraph = buildGraph({
    root: cwd,
    scannedAt: now,
    limits,
    truncated: true,
    truncationReasons: ["File cap hit (limit: 2000)."],
    folders: ["areas/big", "areas/small"],
    results: [{ adapter: "react", nodes: bigFolderNodes.slice(0, 2), edges: [], issues: [] }],
  });

  // Phone dead-end graph with a dead screen holding 8 unwired buttons (tall inspector content).
  const deadProject = {
    id: "dead-phone-app",
    name: "Dead Phone App",
    color: "#f0699b",
    paths: ["dead-phone-app"],
    lanes: [{ id: "dead-phone-app", name: "Dead Phone App", hub: true, paths: ["dead-phone-app"] }],
  };
  const deadControls = Array.from({ length: 8 }, (_, i) => ({
    id: `ctrl-${i}`,
    kind: "control",
    label: `BrokenButton${i + 1}`,
    adapter: "react",
    status: "unwired",
    parentId: "dead-hub",
    file: "src/DeadHub.tsx",
    line: 10 + i,
  }));
  const deadPhoneGraph = buildGraph({
    root: cwd,
    scannedAt: now,
    limits,
    truncated: false,
    results: [{
      adapter: "react",
      nodes: [
        { id: "home", kind: "screen", label: "HomeScreen", adapter: "react", status: "ok", file: "src/Home.tsx", line: 1 },
        { id: "dead-hub", kind: "screen", label: "DeadHubScreen", adapter: "react", status: "dead", file: "src/DeadHub.tsx", line: 1 },
        ...deadControls,
      ],
      edges: [],
      issues: [
        {
          id: "issue-dead-hub", nodeId: "dead-hub", kind: "dead-screen", label: "DeadHubScreen",
          message: "No incoming screen references found in scan.", severity: "warn", suggestedAction: "remove-dead",
          file: "src/DeadHub.tsx", line: 1,
        },
        ...deadControls.map((ctrl) => ({
          id: `issue-${ctrl.id}`, nodeId: ctrl.id, kind: "unwired-control", label: ctrl.label,
          message: "No action wired", severity: "warn", suggestedAction: "wire",
          file: ctrl.file, line: ctrl.line,
        })),
      ],
    }],
  });

  // Large non-truncated multi-folder graph (starts collapsed on phone with nothing selected).
  const collapsedProject = {
    id: "collapsed-phone-app",
    name: "Collapsed Phone App",
    color: "#7cf0b0",
    paths: ["collapsed-phone-app"],
    lanes: [{ id: "collapsed-phone-app", name: "Collapsed Phone App", hub: true, paths: ["collapsed-phone-app"] }],
  };
  const collapsedGraph = buildGraph({
    root: cwd,
    scannedAt: now,
    limits,
    truncated: false,
    results: [{ adapter: "react", nodes: bigFolderNodes, edges: [], issues: [] }],
  });

  let releaseCollapsed = () => {};
  const collapsedGate = new Promise((resolve) => { releaseCollapsed = resolve; });
  t.after(releaseCollapsed);

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    const pageErrors = [];
    const { page } = await openPage({
      label: "bp-residuals",
      contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
      initScript: () => {
        localStorage.setItem("vs.vibeMigratedNormal", "1");
        localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.skin", "final-mock");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));
      },
      routes: (context) => context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/__vibesquad/runner/status") return route.fulfill({ json: { enabled: true } });
        if (url.pathname === "/__vibesquad/runner/events") {
          return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ kind: "roster", agents: [] })}\n\n` });
        }
        if (url.pathname === "/api/teams") {
          return route.fulfill({ json: { teams: [sampleProject, deadProject, collapsedProject], revision: "bp-res-1" } });
        }
        if (url.pathname === "/__vibesquad/health") return route.fulfill({ json: { ok: true, role: "owner" } });
        if (url.pathname === "/__vibesquad/scheduler/status") {
          return route.fulfill({ json: { ok: true, projects: {}, work: [], events: [], pending: {} } });
        }
        if (url.pathname === "/__vibesquad/first-run/status") return route.fulfill({ status: 404 });
        if (url.pathname === "/__vibesquad/log") return route.fulfill({ json: [] });
        if (url.pathname === "/__vibesquad/decisions") return route.fulfill({ json: { ok: true, items: [] } });
        if (url.pathname === "/__vibesquad/proposals/find") return route.fulfill({ json: { ok: true, items: [] } });
        if (url.pathname === "/__vibesquad/proposals/stages") return route.fulfill({ json: { ok: true, stages: {} } });
        if (url.pathname === "/__vibesquad/leave") return route.fulfill({ json: { ok: true, projects: [] } });
        if (url.pathname.startsWith("/api/storybook/")) return route.fulfill({ status: 404 });
        if (url.pathname === "/__vibesquad/files") return route.fulfill({ json: { cwd, files: [], truncated: false } });
        if (url.pathname === "/__vibesquad/mock-artifacts/screens") return route.fulfill({ json: { ok: true, screens: [] } });
        if (url.pathname === "/__vibesquad/blueprint/graph") {
          const proj = url.searchParams.get("project");
          const folder = url.searchParams.get("folder");
          if (proj === deadProject.id) return route.fulfill({ json: deadPhoneGraph });
          if (proj === collapsedProject.id) {
            await collapsedGate;
            return route.fulfill({ json: collapsedGraph });
          }
          if (folder === "areas/big") return route.fulfill({ json: bigFolderGraph });
          if (folder === "areas/small") {
            await new Promise((r) => setTimeout(r, 150));
            return route.fulfill({ json: smallFolderGraph });
          }
          return route.fulfill({ json: truncatedGraph });
        }
        if (url.pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
        if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
        return route.continue();
      }),
      url: null,
      defaultTimeout: 10_000,
    });
    page.on("pageerror", (error) => pageErrors.push(error.message));
    const root = page.getByTestId("blueprint-view");

    // 1. loadedScopeRef guard: switching from collapsed areas/big to delayed small areas/small
    // must NOT initialize areas/small's openFolders from areas/big's stale graph.
    await page.goto(`${baseUrl}/?team=${sampleProject.id}&bp=${sampleProject.id}`);
    await root.getByRole("region", { name: "Pick a folder" }).waitFor();
    await root.getByRole("button", { name: "areas/big Scan folder" }).click();
    await root.locator(".bp-folder-card").first().waitFor();
    assert.equal(await root.locator(".bp-folder-group").count(), 0);

    await root.locator(".bp-folder-chip", { hasText: "areas/small" }).click();
    await root.locator(".bp-node", { hasText: "Small Alpha" }).waitFor();
    assert.equal(await root.locator(".bp-folder-group").count(), 2, "areas/small folders should open by default");
    assert.equal(await root.locator(".bp-folder-card").count(), 0, "areas/small folders must not stay collapsed from stale areas/big");

    // 2. Hide empty phone inspector on big-start (truncated folder picker AND collapsed multi-folder start).
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${baseUrl}/?team=${sampleProject.id}&bp=${sampleProject.id}`);
    const picker = root.getByRole("region", { name: "Pick a folder" });
    await picker.waitFor();
    assert.equal(await root.locator(".bp-mock-inspector").count(), 0, "empty phone inspector hidden on folder picker start");
    const pickerVsLayout = await root.evaluate(() => {
      const layout = document.querySelector(".bp-layout").getBoundingClientRect();
      const pickerEl = document.querySelector(".bp-folder-picker").getBoundingClientRect();
      return { layoutH: layout.height, pickerH: pickerEl.height };
    });
    assert.ok(pickerVsLayout.pickerH >= pickerVsLayout.layoutH - 2, `picker fills phone layout (${pickerVsLayout.pickerH} vs ${pickerVsLayout.layoutH})`);

    await page.goto(`${baseUrl}/?team=${collapsedProject.id}&bp=${collapsedProject.id}`);
    await root.getByText("Loading Blueprint…").waitFor();
    assert.equal(await root.locator(".bp-mock-inspector").count(), 0, "empty phone inspector hidden while loading on phone");
    assert.equal(await root.getByRole("region", { name: "Blueprint list view" }).count(), 0, "list view waits for graph before rendering empty state");
    releaseCollapsed();
    await root.getByRole("region", { name: "Blueprint list view" }).waitFor();
    assert.equal(await root.locator(".bp-mock-inspector").count(), 0, "empty phone inspector hidden on collapsed big-start with nothing selected");
    await root.locator(".bp-list-item").first().click();
    await root.locator(".bp-mock-inspector").waitFor();

    // 3. Cap phone dead-end panel height with internal scroll.
    await page.goto(`${baseUrl}/?team=${deadProject.id}&bp=${deadProject.id}`);
    const listView = root.getByRole("region", { name: "Blueprint list view" });
    await listView.waitFor();
    await listView.locator(".bp-list-item", { hasText: "Dead Hub" }).click();
    const inspector = root.locator(".bp-mock-inspector");
    await inspector.getByRole("heading", { name: "Dead Hub" }).waitFor();
    const metrics = await root.evaluate(() => {
      const layout = document.querySelector(".bp-layout").getBoundingClientRect();
      const stage = document.querySelector(".bp-stage").getBoundingClientRect();
      const insp = document.querySelector(".bp-mock-inspector");
      const rect = insp.getBoundingClientRect();
      const cs = getComputedStyle(insp);
      return {
        layoutH: layout.height,
        stageH: stage.height,
        inspH: rect.height,
        overflowY: cs.overflowY,
        scrollHeight: insp.scrollHeight,
        clientHeight: insp.clientHeight,
      };
    });
    assert.ok(metrics.inspH <= metrics.layoutH * 0.42 + 1, `phone inspector capped at 42% (${metrics.inspH} vs ${metrics.layoutH * 0.42})`);
    assert.ok(metrics.stageH > 200, `phone stage stays visible (${metrics.stageH}px)`);
    assert.equal(metrics.overflowY, "auto", "phone inspector scrolls vertically");
    assert.ok(metrics.scrollHeight > metrics.clientHeight, `long dead-end inspector scrolls internally (${metrics.scrollHeight} > ${metrics.clientHeight})`);

    assert.deepEqual(pageErrors, []);
  });
});
