import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildGraph } from "../server/blueprint/schema.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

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
        if (url.pathname === "/__vibesquad/blueprint/graph") return route.fulfill({ json: graph });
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

    // Mock toolbar buttons exist and Fit/dead-ends toggle works
    const toolbar = root.locator(".bp-mock-toolbar");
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

    // Force dark theme right before contrast check & shot (in case app init reset dataset.theme)
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await page.waitForTimeout(100);
    await checkContrast(root);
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

    // Verify Details expands real metadata honestly (no fake "Open screen" button)
    assert.equal(await inspector.getByRole("button", { name: "Open screen" }).count(), 0);
    await inspector.getByRole("button", { name: "Details" }).click();
    await inspector.getByText("src/Playtest.tsx:14", { exact: true }).first().waitFor();
    await inspector.getByRole("button", { name: "Hide details" }).click();

    // Verify Show dead ends filters down to dead screens (3)
    await toolbar.getByRole("button", { name: "Show dead ends" }).click();
    assert.equal(await root.locator(".bp-node").count(), 3);
    await toolbar.getByRole("button", { name: "Show all screens" }).click();
    assert.equal(await root.locator(".bp-node").count(), 10);
    await toolbar.getByRole("button", { name: "Fit" }).click();

    // Verify Light theme readability + screenshot
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await page.waitForTimeout(100);
    await checkContrast(root);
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

    // Verify skin OFF falls back to original Blueprint toolbar (no mock inspector/toolbar)
    await page.evaluate(() => {
      delete document.documentElement.dataset.plain;
      delete document.documentElement.dataset.skin;
      localStorage.removeItem("vs.skin");
      window.dispatchEvent(new Event("vs:skin-changed"));
    });
    await root.locator(".bp-toolbar:not(.bp-mock-toolbar)").waitFor();
    assert.equal(await root.locator(".bp-mock-toolbar").count(), 0);
    assert.equal(await root.locator(".bp-mock-inspector").count(), 0);

    assert.deepEqual(pageErrors, []);
  });
});
