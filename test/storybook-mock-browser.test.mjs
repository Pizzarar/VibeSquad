import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildSnapshot, ADAPTERS } from "../server/storybook/api.mjs";
import { marksFor } from "../server/storybook/marks.mjs";
import { FILES, git, makeFakeRepo } from "./storybook-fake-repo.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { resolveManagedScratchRoot } from "../server/scratch-paths.mjs";

const SHOTS = process.env.VS_TEST_STORYBOOK_SHOTS || path.join(os.homedir(), ".cache", "vs-test-tmp", "hub-mock-storybook");
const REF_IMG = path.join(resolveManagedScratchRoot(), "VibeSquad", "ux-mock-final", "shots", "10-storybook.png");
const EFI_MINI_PATH = path.resolve("test/fixtures/storybook/efi-mini.json");

const TEST_TMP = os.tmpdir(); // before Playwright setup may move TMPDIR to a browser-only folder, where test git repos do not belong
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const OVERLORD_AGENT = {
  id: "agent-overlord-1",
  name: "Overlord",
  title: "Overlord",
  status: "idle",
  cwd: "/tmp/test",
  model: "mock-model",
  labels: { role: "lead", team: "vibesquad", lane: "vibesquad" },
};

const TEAMS_WITH_SB = {
  ...TEAMS_REGISTRY,
  teams: TEAMS_REGISTRY.teams.map((t, i) => i === 0 ? { ...t, id: "vibesquad", name: "Harbor Watch", studioEnabled: false } : t),
};

// Fictional branching-scene fixture (test data only, distinct from mock sample names).
const SCENE_SNAPSHOT = {
  schemaVersion: 1,
  project: "vibesquad",
  ref: "main",
  sha: "1234567890abcdef",
  generatedAt: "2026-12-23T18:00:00Z",
  warnings: [],
  entities: [
    {
      id: "dock",
      kind: "scene",
      display: "Night arrival",
      aliases: [],
      source: { path: "story/harbor.json", line: 4 },
      links: [],
      production: "draft",
      data: {
        start: true,
        when: "Pier, Dusk",
        minutes: 3,
        lines: [
          { speaker: "Keeper", speakerId: "keeper", text: "Tie the bow line before the tide turns." },
          { speaker: "Runner", speakerId: "runner", text: "Do we bring the ledger ashore?" },
          { speaker: "Keeper", speakerId: "keeper", text: "Only if you plan to answer for it." },
        ],
        choices: [
          { label: "Carry the ledger", to: "office", sets: "Carried the ledger" },
          { label: "Stow it aboard", to: "bilge", sets: "Hid the ledger" },
        ],
      },
    },
    {
      id: "office",
      kind: "scene",
      display: "Customs desk",
      aliases: [],
      source: { path: "story/harbor.json", line: 28 },
      links: [],
      production: "draft",
      data: {
        when: "Warehouse, 1948",
        minutes: 2,
        lines: [
          { speaker: "Clerk", speakerId: "clerk", text: "Two names on the manifest, one crate missing." },
          { speaker: "Runner", speakerId: "runner", text: "Check the second stamp." },
        ],
        choices: [
          { label: "Show the quay stamp", to: "vault", sets: "Stamped manifest" },
          { label: "Wait for the inspector", to: "walkout" },
        ],
      },
    },
    {
      id: "bilge",
      kind: "scene",
      display: "Loose plank",
      aliases: [],
      source: { path: "story/harbor.json", line: 54 },
      links: [],
      production: "draft",
      data: {
        when: "Hold, Dusk",
        lines: [
          { speaker: "Watch", speakerId: "watch", text: "Water is rising fast under the tarp." },
          { speaker: "Keeper", speakerId: "keeper", text: "Sure, fine, let it sit." },
        ],
        choices: [
          { label: "Move it back up", to: "office" },
          { label: "Leave port early", to: "drift" },
        ],
      },
    },
    {
      id: "vault",
      kind: "scene",
      display: "Locked archive",
      aliases: [],
      source: { path: "story/harbor.json", line: 72 },
      links: [],
      production: "draft",
      data: {
        when: "Cellar, Night",
        lines: [
          { speaker: "Archivist", speakerId: "archivist", text: "The seal holds." },
          { speaker: "Courier", speakerId: "courier", text: "Nobody signed for the crate." },
        ],
        choices: [
          { label: "Inspect the side door", to: "sealroom" },
          { label: "Unlock the back gate", to: "hidden_dock", needs: "Has brass key" },
        ],
      },
    },
    {
      id: "walkout",
      kind: "scene",
      display: "Empty berth",
      aliases: [],
      source: { path: "story/harbor.json", line: 94 },
      links: [],
      production: "draft",
      data: {
        when: "Slip 4",
        lines: [{ speaker: "Clerk", speakerId: "clerk", text: "The boat left without a receipt." }],
        choices: [],
      },
    },
    {
      id: "hidden_dock",
      kind: "scene",
      display: "Secret mooring",
      aliases: [],
      source: { path: "story/harbor.json", line: 108 },
      links: [],
      production: "draft",
      data: {
        when: "North Cove",
        lines: [{ speaker: "Archivist", speakerId: "archivist", text: "You found the spare launch." }],
        choices: [{ label: "Cross to the beacon", to: "sealroom" }],
      },
    },
    {
      id: "sealroom",
      kind: "scene",
      display: "Opening the crate",
      aliases: [],
      source: { path: "story/harbor.json", line: 124 },
      links: [],
      production: "draft",
      data: {
        changed: true,
        diff: { oldText: "The box is empty.", newText: "A folded map sits under salt paper." },
        when: "Beacon Room",
        lines: [{ speaker: "Courier", speakerId: "courier", text: "A folded map sits under salt paper." }],
        choices: [
          { label: "Read the map", to: "end_map" },
          { label: "Burn the page", to: "end_ash" },
        ],
      },
    },
    {
      id: "end_map",
      kind: "scene",
      display: "The harbor chart",
      aliases: [],
      source: { path: "story/harbor.json", line: 145 },
      links: [],
      production: "owner-ok",
      data: { ending: true, lines: [{ speaker: "Runner", speakerId: "runner", text: "We know where the channel runs." }], choices: [] },
    },
    {
      id: "end_ash",
      kind: "scene",
      display: "Cold stove",
      aliases: [],
      source: { path: "story/harbor.json", line: 160 },
      links: [],
      production: "owner-ok",
      data: { ending: true, lines: [{ speaker: "Keeper", speakerId: "keeper", text: "No paper left to trace." }], choices: [] },
    },
    {
      id: "drift",
      kind: "scene",
      display: "Open water",
      aliases: [],
      source: { path: "story/harbor.json", line: 174 },
      links: [],
      production: "owner-ok",
      data: { ending: true, lines: [{ speaker: "Watch", speakerId: "watch", text: "The lights fall behind the fog." }], choices: [] },
    },
  ],
  findings: [
    {
      check: "#11",
      severity: "warn",
      entityRef: { kind: "scene", id: "bilge" },
      msg: "“Sure” is on Keeper’s never-says list.",
      source: { path: "story/harbor.json", line: 58 },
    },
  ],
};

const EMPTY_CHANGES = {
  first: true,
  from: null,
  to: { sha: SCENE_SNAPSHOT.sha, total: 10 },
  counts: { new: 0, changed: 0, gone: 0 },
  new: [],
  changed: [],
  gone: [],
};

function parseRgba(str) {
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/.exec(str || "");
  if (!m) return null;
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
}

function relLum({ r, g, b }) {
  const f = v => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function contrastRatio(fg, bg) {
  const a = relLum(fg);
  const b = relLum(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

async function auditContrast(page, selectors) {
  const issues = [];
  for (const sel of selectors) {
    const res = await page.evaluate((s) => {
      const el = document.querySelector(s);
      if (!el) return null;
      const fg = getComputedStyle(el).color;
      let cur = el;
      let bg = "rgba(0, 0, 0, 0)";
      while (cur) {
        const c = getComputedStyle(cur).backgroundColor;
        if (c && c !== "rgba(0, 0, 0, 0)" && c !== "transparent") { bg = c; break; }
        cur = cur.parentElement;
      }
      return { text: el.textContent?.trim().slice(0, 40), fg, bg };
    }, sel);
    if (!res) continue;
    const fg = parseRgba(res.fg);
    const bg = parseRgba(res.bg);
    if (!fg || !bg) continue;
    const ratio = contrastRatio(fg, bg);
    if (ratio < 4.5) issues.push({ sel, text: res.text, ratio: Number(ratio.toFixed(2)), fg: res.fg, bg: res.bg });
  }
  return issues;
}

function makeRoutes(snapshot) {
  return [
    ["**/api/teams", r => r.fulfill({ json: TEAMS_WITH_SB })],
    ["**/__vibesquad/health", r => r.fulfill({ json: { ok: true, role: "owner", lanEnabled: false, exposedIps: [] } })],
    ["**/__vibesquad/scheduler/**", r => r.fulfill({
      json: { ok: true, projects: { vibesquad: { project: "vibesquad", held: false, waveNumber: 2 } }, work: [], events: [], pending: {} },
    })],
    ["**/__vibesquad/proposals/find?*", r => r.fulfill({ json: { ok: true, items: [] } })],
    ["**/__vibesquad/proposals/stages", r => r.fulfill({ json: { ok: true, stages: {} } })],
    ["**/__vibesquad/leave?*", r => r.fulfill({ json: { ok: true, projects: [{ id: "vibesquad", keepBuilding: false }] } })],
    ["**/__vibesquad/decisions", r => r.fulfill({ json: { ok: true, items: [] } })],
    ["**/api/storybook/*/changes", r => r.fulfill({ json: EMPTY_CHANGES })],
    ["**/api/storybook/*/suggestions", r => r.fulfill({ json: { exists: false, suggestions: [], dismissed: [] } })],
    ["**/api/storybook/*/marks", r => r.fulfill({ json: { exists: false, marks: {} } })],
    ["**/api/storybook/*", r => {
      if (r.request().method() === "HEAD") return r.fulfill({ status: 200 });
      return r.fulfill({ json: snapshot });
    }],
  ];
}

async function openStorybookPage(t, opts, body) {
  const {
    snapshot = SCENE_SNAPSHOT,
    skin = true,
    theme = "dark",
    plain = false,
    width = 1920,
    height = 1040,
    coldLink = false,
  } = opts;
  const consoleErrors = [];
  const pageErrors = [];
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      url: baseUrl + (coldLink ? "/?sb=vibesquad&focus=1" : "/"),
      contextOptions: { viewport: { width, height }, colorScheme: theme, reducedMotion: "reduce" },
      initScript: `
        localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.firstRunDone", "1");
        localStorage.setItem("vs.theme", ${JSON.stringify(theme)});
        localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme": ${JSON.stringify(theme)}}));
        ${skin ? 'localStorage.setItem("vs.skin", "final-mock");' : 'localStorage.setItem("vs.skin", "off");'}
        ${plain ? 'localStorage.setItem("vs.plain", "1");' : 'localStorage.removeItem("vs.plain");'}
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen && this.onopen();
              this.onmessage({ data: JSON.stringify({ kind: "connected" }) });
              this.onmessage({ data: JSON.stringify({ kind: "roster", agents: [${JSON.stringify(OVERLORD_AGENT)}] }) });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: makeRoutes(snapshot),
      defaultTimeout: 10_000,
    });
    page.on("pageerror", e => pageErrors.push(e.message));
    page.on("console", m => {
      if (m.type() === "error" && !/favicon|404/i.test(m.text())) consoleErrors.push(m.text());
    });
    if (!coldLink) {
      await page.locator('[data-rail-project="vibesquad"]').click();
      await page.locator("#station-tab-storybook").click();
    }
    await body({ page, consoleErrors, pageErrors });
  });
}

test("B10 Storybook final-mock dark 1920x1040: layout, Follow filter, playthrough memory, Views switcher, chat prefill, contrast", { skip }, async t => {
  fs.mkdirSync(SHOTS, { recursive: true });
  await openStorybookPage(t, { theme: "dark", width: 1920, height: 1040 }, async ({ page, consoleErrors, pageErrors }) => {
    const view = page.getByTestId("storybook-view");
    await view.waitFor();
    await page.getByTestId("sb-mock-map").waitFor();

    // Ensure final-mock root + title bar + Follow + map + bottom 2-col render
    assert.equal(await view.getAttribute("data-skin-view"), "final-mock");
    await page.getByTestId("shell-v2-station-ramp").waitFor();
    await page.getByTestId("sb-mock-follow").waitFor();
    await page.getByTestId("sb-mock-scene").waitFor();
    await page.getByTestId("sb-mock-aside").waitFor();
    await page.getByTestId("sb-mock-breaks").waitFor();
    await page.getByTestId("sb-mock-playthrough").waitFor();

    // Check summary counts reflect real snapshot (10 scenes, 3 endings, 3 breaks)
    const summary = await page.getByTestId("sb-mock-summary").textContent();
    assert.match(summary || "", /10 scenes, 3 endings, 3 breaks/);

    // Check no horizontal overflow on root
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 2, `unexpected horizontal overflow: ${overflow}`);

    // Wait for local fonts before checking/screenshotting so DotGothic16 is painted
    await page.evaluate(() => document.fonts.ready);

    // Verify SVG edge start/end coordinates align pixel-perfectly with node boxes
    const edgeMismatch = await page.evaluate(() => {
      const inner = document.querySelector(".sb-mock-map-inner");
      const svg = document.querySelector(".sb-mock-edges");
      if (!inner || !svg) return "missing map-inner or svg";
      const ir = inner.getBoundingClientRect();
      const sr = svg.getBoundingClientRect();
      if (Math.abs(ir.width - sr.width) > 1 || Math.abs(ir.height - sr.height) > 1) {
        return `svg size ${sr.width}x${sr.height} != inner ${ir.width}x${ir.height}`;
      }
      const vb = svg.getAttribute("viewBox")?.split(/\s+/).map(Number) || [];
      if (vb.length === 4 && (Math.abs(vb[2] - sr.width) > 1 || Math.abs(vb[3] - sr.height) > 1)) {
        return `svg viewBox ${vb[2]}x${vb[3]} != rendered ${sr.width}x${sr.height}`;
      }
      return null;
    });
    assert.equal(edgeMismatch, null, `edge alignment error: ${edgeMismatch}`);

    // Verify local DotGothic16 pixel display font is loaded and applied to title
    const titleFont = await page.evaluate(() => {
      const el = document.querySelector(".sb-mock-scene-title");
      const cs = el ? getComputedStyle(el) : null;
      return {
        family: cs?.fontFamily,
        size: cs?.fontSize,
        loaded: [...document.fonts].some(f => f.family.includes("DotGothic16") && f.status === "loaded"),
      };
    });
    assert.match(titleFont.family || "", /DotGothic16/, `expected DotGothic16 on scene title, got ${JSON.stringify(titleFont)}`);
    assert.equal(titleFont.size, "32px", `expected 32px scene title, got ${JSON.stringify(titleFont)}`);

    // Contrast check (dark theme >= 4.5:1)
    const darkContrast = await auditContrast(page, [
      ".sb-mock-scene-title",
      ".sb-mock-speaker",
      ".sb-mock-line-text",
      ".sb-mock-break-title",
      ".sb-mock-break-desc",
      ".sb-mock-trail",
      ".sb-mock-summary",
      ".sb-mock-node[data-tone='current'] .sb-mock-node-title",
      ".sb-mock-node[data-tone='bad'] .sb-mock-node-sub",
      ".sb-mock-node[data-tone='ending'] .sb-mock-node-sub",
      ".sb-mock-node[data-tone='changed'] .sb-mock-node-sub",
    ]);
    assert.deepEqual(darkContrast, [], `dark contrast failures: ${JSON.stringify(darkContrast)}`);

    // Take dark 1920x1040 shot before mutating state
    const darkShot = path.join(SHOTS, "storybook-dark-1920.png");
    await page.screenshot({ path: darkShot, fullPage: false });

    // Build side-by-side PNG against approved mock (10-storybook.png)
    if (fs.existsSync(REF_IMG)) {
      const refB64 = fs.readFileSync(REF_IMG).toString("base64");
      const ourB64 = fs.readFileSync(darkShot).toString("base64");
      const comp = await page.context().newPage();
      await comp.setViewportSize({ width: 1920, height: 560 });
      await comp.setContent(`
        <html><body style="margin:0;background:#0a0612;display:flex;gap:8px;padding:8px;font-family:sans-serif;color:#eee;">
          <div style="flex:1;min-width:0"><div style="font-size:13px;margin-bottom:4px">Mock (10-storybook.png)</div><img style="width:100%;display:block" src="data:image/png;base64,${refB64}"/></div>
          <div style="flex:1;min-width:0"><div style="font-size:13px;margin-bottom:4px">Ours (hub-mock-storybook, dark 1920x1040)</div><img style="width:100%;display:block" src="data:image/png;base64,${ourB64}"/></div>
        </body></html>
      `);
      await comp.waitForTimeout(100);
      await comp.screenshot({ path: path.join(SHOTS, "side-by-side-1920.png"), fullPage: false });
      await comp.close();
    }

    // The map fills the page, choices read left to right, endings line up last, no line runs through a scene
    const mapShape = await page.evaluate(() => {
      const map = document.querySelector(".sb-mock-map");
      const inner = document.querySelector(".sb-mock-map-inner").getBoundingClientRect();
      const nodes = [...document.querySelectorAll(".sb-mock-node")].map(el => {
        const r = el.getBoundingClientRect();
        return { id: el.dataset.testid.slice("sb-mock-node-".length), l: r.left - inner.left, r: r.right - inner.left, t: r.top - inner.top, b: r.bottom - inner.top };
      });
      const crossed = [];
      for (const edge of document.querySelectorAll(".sb-mock-edge")) {
        const total = edge.getTotalLength();
        for (let at = 3; at < total - 3; at += 3) {
          const p = edge.getPointAtLength(at);
          const hit = nodes.find(n => p.x > n.l + 1 && p.x < n.r - 1 && p.y > n.t + 1 && p.y < n.b - 1);
          if (hit) { crossed.push(hit.id); break; }
        }
      }
      return {
        scrolls: map.scrollWidth > map.clientWidth + 1,
        used: inner.width / map.clientWidth,
        left: Object.fromEntries(nodes.map(n => [n.id, Math.round(n.l)])),
        crossed,
        portraits: new Set([...document.querySelectorAll(".sb-mock-portrait-sm")].map(i => i.src)).size,
      };
    });
    assert.equal(mapShape.scrolls, false);
    assert.ok(mapShape.used > 0.95, `map uses only ${mapShape.used} of its width`);
    assert.deepEqual(mapShape.crossed, []);
    const col = mapShape.left;
    assert.ok(col.dock < col.bilge && col.bilge < col.office && col.office < col.vault && col.vault < col.hidden_dock && col.hidden_dock < col.sealroom && col.sealroom < col.end_map, JSON.stringify(col));
    assert.equal(col.end_map, col.end_ash);
    assert.equal(col.end_map, col.drift);
    assert.equal(mapShape.portraits, 6, "each cast member has their own portrait");
    assert.match(await page.getByTestId("sb-mock-breaks").textContent() || "", /Keeper breaks character/);
    assert.equal(await page.locator(".sb-mock-edge[data-tone='active']").count(), 0, "nothing is lit before a choice is played");

    // 1. Follow cast filter dims by color, NOT opacity
    const keeperBtn = page.getByTestId("sb-mock-follow-keeper");
    await keeperBtn.click();
    assert.equal(await keeperBtn.getAttribute("aria-pressed"), "true");
    const dimNode = page.getByTestId("sb-mock-node-office");
    assert.equal(await dimNode.getAttribute("data-dim"), "true");
    const dimOpacity = await dimNode.evaluate(el => getComputedStyle(el).opacity);
    assert.equal(dimOpacity, "1", "non-matching nodes must dim by color, never opacity");
    await keeperBtn.click();
    assert.equal(await keeperBtn.getAttribute("aria-pressed"), "false");

    // 2. Playthrough memory tracker: start -> choice 1 -> locked choice blocked -> Back a step -> Play from start
    assert.match(await page.getByTestId("sb-mock-flags-note").textContent() || "", /Nothing remembered yet/);
    await page.getByTestId("sb-mock-choice-0").click(); // Night arrival -> Customs desk ("Carried the ledger")
    assert.match(await page.getByTestId("sb-mock-trail").textContent() || "", /Night arrival, then Customs desk/);
    assert.match(await page.getByTestId("sb-mock-flags").textContent() || "", /Carried the ledger/);
    assert.equal(await page.locator(".sb-mock-edge[data-tone='active']").count(), 1, "the played choice is lit");
    assert.match(await page.getByTestId("sb-mock-flags-note").textContent() || "", /What the game remembers so far/);

    await page.getByTestId("sb-mock-choice-0").click(); // Customs desk -> Locked archive ("Stamped manifest")
    assert.equal(await page.getByTestId("sb-mock-choice-1").getAttribute("aria-disabled"), "true");
    await page.getByTestId("sb-mock-choice-1").click({ force: true }); // Locked choice (aria-disabled) must not navigate
    assert.match(await page.getByTestId("sb-mock-scene").textContent() || "", /Locked archive/);

    // Back a step pops back to Customs desk
    await page.getByTestId("sb-mock-back-step").click();
    assert.match(await page.getByTestId("sb-mock-scene").textContent() || "", /Customs desk/);
    assert.doesNotMatch(await page.getByTestId("sb-mock-flags").textContent() || "", /Stamped manifest/);

    // Play from the start resets trail & memory, then greys out: there is nothing left to restart
    await page.getByTestId("sb-mock-restart").click();
    assert.equal(await page.getByTestId("sb-mock-restart").isDisabled(), true);
    assert.match(await page.getByTestId("sb-mock-trail").textContent() || "", /^Night arrival$/);
    assert.match(await page.getByTestId("sb-mock-flags-note").textContent() || "", /Nothing remembered yet/);

    // Clicking a changed node renders Changed by agents diff
    await page.getByTestId("sb-mock-node-sealroom").click();
    await page.getByTestId("sb-mock-changed").waitFor();
    assert.match(await page.getByTestId("sb-mock-changed").textContent() || "", /The box is empty/);
    assert.match(await page.getByTestId("sb-mock-changed").textContent() || "", /A folded map sits under salt paper/);

    // Riff on this scene & Fix it either prefill Overlord chat or show honest notice
    await page.getByTestId("sb-mock-riff").click();
    await page.getByTestId("sb-mock-notice").waitFor();
    await page.getByTestId("sb-mock-fix-btn").first().click();
    await page.getByTestId("sb-mock-notice").waitFor();

    // Views menu preserves all existing Storybook tabs (Review defaults to One at a time with tabs folded)
    await page.getByTestId("sb-mock-views-btn").click();
    await page.getByTestId("sb-mock-views-menu").waitFor();
    await page.getByTestId("sb-mock-view-review").click();
    const chromeToggle = page.getByTestId("sb-focus-chrome-toggle");
    if (await chromeToggle.isVisible().catch(() => false)) {
      await chromeToggle.click();
    } else {
      await page.locator(".sb-tabs, [data-testid='sb-focus-chrome-toggle']").first().waitFor();
      if (await chromeToggle.isVisible().catch(() => false)) await chromeToggle.click();
    }
    await page.locator(".sb-tabs").waitFor();
    await page.getByTestId("sb-mock-to-map").click();
    await page.getByTestId("sb-mock-map").waitFor();

    assert.deepEqual(pageErrors, [], `page errors: ${JSON.stringify(pageErrors)}`);
    assert.deepEqual(consoleErrors, [], `console errors: ${JSON.stringify(consoleErrors)}`);
  });
});

test("B10 Storybook final-mock light 1920x1040: Pastel Morning palette, light portraits, contrast >= 4.5:1", { skip }, async t => {
  fs.mkdirSync(SHOTS, { recursive: true });
  await openStorybookPage(t, { theme: "light", width: 1920, height: 1040 }, async ({ page, consoleErrors, pageErrors }) => {
    await page.getByTestId("sb-mock-map").waitFor();
    await page.evaluate(() => document.fonts.ready);
    const lightSrc = await page.locator(".sb-mock-portrait-sm").first().getAttribute("src");
    assert.match(lightSrc || "", /-light\.png$/, `expected light portrait asset, got ${lightSrc}`);

    const lightContrast = await auditContrast(page, [
      ".sb-mock-scene-title",
      ".sb-mock-speaker",
      ".sb-mock-line-text",
      ".sb-mock-break-title",
      ".sb-mock-break-desc",
      ".sb-mock-trail",
      ".sb-mock-summary",
      ".sb-mock-node[data-tone='current'] .sb-mock-node-title",
      ".sb-mock-node[data-tone='bad'] .sb-mock-node-sub",
      ".sb-mock-node[data-tone='ending'] .sb-mock-node-sub",
      ".sb-mock-node[data-tone='changed'] .sb-mock-node-sub",
    ]);
    assert.deepEqual(lightContrast, [], `light contrast failures: ${JSON.stringify(lightContrast)}`);

    await page.screenshot({ path: path.join(SHOTS, "storybook-light-1920.png"), fullPage: false });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });
});

test("B10 Storybook final-mock plain mode falls back cleanly", { skip }, async t => {
  fs.mkdirSync(SHOTS, { recursive: true });
  await openStorybookPage(t, { theme: "dark", plain: true, width: 1920, height: 1040 }, async ({ page }) => {
    await page.getByTestId("sb-mock-map").waitFor();
    const bgImg = await page.getByTestId("sb-mock-map").evaluate(el => getComputedStyle(el).backgroundImage);
    assert.equal(bgImg, "none", "plain mode must strip dot-grid background");
    await page.screenshot({ path: path.join(SHOTS, "storybook-plain-1920.png"), fullPage: false });
  });
});

test("B10 Storybook EFI snapshot honest fallback (no invented endings, durations, or flags)", { skip }, async t => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const efiMini = JSON.parse(fs.readFileSync(EFI_MINI_PATH, "utf8"));
  await openStorybookPage(t, { snapshot: efiMini, theme: "dark", width: 1920, height: 1040 }, async ({ page }) => {
    await page.getByTestId("sb-mock-map").waitFor();
    const summary = await page.getByTestId("sb-mock-summary").textContent();
    assert.match(summary || "", /3 quests, 1 break/);
    assert.doesNotMatch(summary || "", /ending/i);
    assert.equal(await page.locator(".sb-mock-scene-len").count(), 0, "must not invent duration on EFI quest steps");
    assert.match(await page.getByTestId("sb-mock-flags-note").textContent() || "", /Nothing remembered yet/);
    await page.screenshot({ path: path.join(SHOTS, "storybook-efi-1920.png"), fullPage: false });
  });
});

test("B10 Storybook skin OFF regression: original Storybook layout untouched", { skip }, async t => {
  await openStorybookPage(t, { skin: false, theme: "dark", width: 1440, height: 900 }, async ({ page }) => {
    await page.getByTestId("storybook-view").waitFor();
    assert.equal(await page.locator(".sb-mock-win").count(), 0, "mock window must not mount when skin is off");
    await page.locator(".sb-tabs").waitFor();
    assert.equal(await page.getByTestId("sb-tab-home").getAttribute("aria-selected"), "true");
  });
});

// The station (new look) keeps its own history: Back walks Storybook views in place and never opens the full-page takeover (?sb=).
const stationState = page => page.evaluate(() => ({
  station: !!document.querySelector("[data-testid=shell-v2-station-panel] [data-testid=storybook-view]"),
  map: !!document.querySelector("[data-testid=sb-mock-map]"),
  tab: document.querySelector(".sb-tab[aria-selected=true]")?.dataset.testid ?? null,
  menu: !!document.querySelector("[data-testid=sb-mock-views-menu]"),
  takeover: new URLSearchParams(location.search).has("sb"),
}));
const MAP = { station: true, map: true, tab: null, menu: false, takeover: false };
const tabState = tab => ({ station: true, map: false, tab: `sb-tab-${tab}`, menu: false, takeover: false });
/** Waits for the expected state, then checks it still holds once late history / focus work has landed. */
async function expectState(page, want, label) {
  for (let i = 0; i < 30 && JSON.stringify(await stationState(page)) !== JSON.stringify(want); i++) await page.waitForTimeout(100);
  await page.waitForTimeout(200);
  assert.deepEqual(await stationState(page), want, label);
}
async function openMockView(page, name) {
  await page.getByTestId("sb-mock-views-btn").click();
  await page.getByTestId(`sb-mock-view-${name}`).click();
  await expectState(page, tabState(name), `open ${name}`);
}

test("B10 Storybook station: Back walks the Storybook views, story map included, then leaves", { skip }, async t => {
  await openStorybookPage(t, {}, async ({ page, pageErrors }) => {
    await page.getByTestId("sb-mock-map").waitFor();
    await openMockView(page, "home");
    await openMockView(page, "items");
    await page.getByTestId("sb-mock-to-map").click();
    await expectState(page, MAP, "Story map button");
    await openMockView(page, "review");

    await page.goBack();
    await expectState(page, MAP, "Back 1: the story map between Items and Review");
    await page.goBack();
    await expectState(page, tabState("items"), "Back 2: Items");
    await page.goBack();
    await expectState(page, tabState("home"), "Back 3: Home tab");
    await page.goBack();
    await expectState(page, MAP, "Back 4: the first story map");
    await page.goForward();
    await expectState(page, tabState("home"), "Forward: Home tab again");
    await page.goBack();
    await expectState(page, MAP, "Back again: the first story map");

    await page.goBack();
    await page.getByTestId("storybook-view").waitFor({ state: "detached" });
    assert.equal(new URL(page.url()).searchParams.has("sb"), false, "leaving the station does not open the takeover");
    assert.deepEqual(pageErrors, []);
  });
});

test("B10 Storybook station: Esc closes the Views menu, then returns to the story map, then leaves", { skip }, async t => {
  await openStorybookPage(t, {}, async ({ page, pageErrors }) => {
    const menu = page.getByTestId("sb-mock-views-menu");
    await page.getByTestId("sb-mock-map").waitFor();
    await page.getByTestId("sb-mock-views-btn").click();
    await menu.waitFor();
    await page.keyboard.press("Escape");
    await expectState(page, MAP, "Esc closes only the menu on the story map");

    await openMockView(page, "items");
    await page.getByTestId("sb-mock-views-btn").click();
    await menu.waitFor();
    await page.getByTestId("sb-mock-view-review").focus();
    await page.keyboard.press("Escape");
    await expectState(page, tabState("items"), "Esc closes only the menu in the tabs view");
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "sb-mock-views-btn", "focus returns to the Views button");
    await page.keyboard.press("Escape");
    await expectState(page, MAP, "Esc in the tabs view returns to the story map");

    // Right after picking a view, and after Back, nothing has been clicked inside the page yet: Esc must still go to the map.
    await openMockView(page, "review");
    await openMockView(page, "items");
    await page.goBack();
    await expectState(page, tabState("review"), "Back to Review");
    await page.keyboard.press("Escape");
    await expectState(page, MAP, "Esc after Back returns to the story map");

    await page.keyboard.press("Escape");
    await page.getByTestId("storybook-view").waitFor({ state: "detached" });
    assert.deepEqual(pageErrors, []);
  });
});

test("B10 Storybook station: a Refresh error replaces an older chat note", { skip }, async t => {
  await openStorybookPage(t, {}, async ({ page }) => {
    await page.route("**/api/storybook/*/refresh", r => r.fulfill({ status: 500, json: { error: "The story folder is locked." } }));
    await page.getByTestId("sb-mock-map").waitFor();
    await page.getByTestId("sb-mock-riff").click();
    const note = page.getByTestId("sb-mock-notice");
    await note.filter({ hasText: "Nothing was sent." }).waitFor();
    await page.getByTestId("sb-refresh").click();
    await note.filter({ hasText: "The story folder is locked." }).waitFor();
    assert.doesNotMatch(await note.textContent() || "", /Nothing was sent/);
  });
});

test("B10 Storybook story map: picking a scene shows the route there and what the player remembers", { skip }, async t => {
  await openStorybookPage(t, {}, async ({ page, pageErrors }) => {
    const text = id => page.getByTestId(id).textContent();
    await page.getByTestId("sb-mock-node-vault").click();
    assert.match(await text("sb-mock-trail"), /^Night arrival, then Customs desk, then Locked archive$/);
    assert.match(await text("sb-mock-flags"), /Carried the ledger.*Stamped manifest/);
    assert.match(await text("sb-mock-knows"), /Has met.*Keeper.*Clerk.*Archivist/);
    await page.getByTestId("sb-mock-node-office").click();
    assert.doesNotMatch(await text("sb-mock-flags"), /Stamped manifest/, "a scene already played steps back to it");
    await page.getByTestId("sb-mock-node-hidden_dock").click();
    await page.getByTestId("sb-mock-cutoff").waitFor();

    // Number keys answer the choice, and keep working scene after scene; a locked choice stays shut.
    await page.getByTestId("sb-mock-restart").click();
    await page.getByTestId("sb-mock-scene").focus();
    await page.keyboard.press("1");
    await page.keyboard.press("1");
    await page.keyboard.press("2");
    assert.match(await text("sb-mock-trail"), /then Locked archive$/);

    // Follow walks one character's scenes.
    await page.getByTestId("sb-mock-restart").click();
    await page.getByTestId("sb-mock-follow-clerk").click();
    assert.match(await text("sb-mock-follow-nav"), /Clerk is in 2 scenes, not this one/);
    await page.getByTestId("sb-mock-follow-next").click();
    assert.match(await text("sb-mock-follow-nav"), /Clerk: scene 1 of 2/);
    await page.getByTestId("sb-mock-follow-next").click();
    assert.match(await text("sb-mock-follow-nav"), /Clerk: scene 2 of 2/);
    assert.equal(await page.getByTestId("sb-mock-follow-next").isDisabled(), true);
    assert.deepEqual(pageErrors, []);
  });
});

for (const width of [1920, 320]) {
  test(`B10 Storybook story map: secondary break groups start closed at ${width}px and toggle independently`, { skip }, async t => {
    await openStorybookPage(t, { width, height: 1080, coldLink: width === 320 }, async ({ page }) => {
      const code = page.getByTestId("sb-break-group-code");
      const other = page.getByTestId("sb-break-group-other");
      await other.waitFor();
      assert.equal(await code.getAttribute("open"), "");
      assert.equal(await other.getAttribute("open"), null);

      await other.locator("summary").click();
      assert.equal(await other.getAttribute("open"), "");
      await code.locator("summary").click();
      assert.equal(await code.getAttribute("open"), null);
      assert.equal(await other.getAttribute("open"), "");
      await other.locator("summary").click();
      assert.equal(await other.getAttribute("open"), null);
    });
  });
}

test("B10 Storybook story map: manually closed break group stays closed when preceding group empties", { skip }, async t => {
  const fixableEntity = {
    id: "step_fix",
    kind: "quest_step",
    display: "Harbor delivery",
    aliases: [],
    source: { path: "data/questlines.json", line: 1 },
    links: [{ rel: "trader", kind: "trader", id: "broker" }],
    production: "draft",
    data: { trader: "broker", index: 1, title: "Harbor delivery", story: "Bring a bolt.", task: { type: "deliver", item_id: "lost_crate", qty: 1 } },
  };
  const realItem = {
    id: "iron_bolt",
    kind: "item",
    display: "Iron Bolt",
    aliases: [],
    source: { path: "data/items.json", line: 1 },
    links: [],
    production: "draft",
    data: { id: "iron_bolt", name: "Iron Bolt" },
  };
  const fixableFinding = {
    check: "#1",
    severity: "error",
    entityRef: { kind: "quest_step", id: "step_fix" },
    msg: 'quest_step step_fix: wants_item -> item "lost_crate" does not exist',
    source: { path: "data/questlines.json", line: 1 },
  };
  const withThreeGroups = {
    ...SCENE_SNAPSHOT,
    sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    entities: [...SCENE_SNAPSHOT.entities, fixableEntity, realItem],
    findings: [...SCENE_SNAPSHOT.findings, fixableFinding],
  };
  const withoutFixable = {
    ...SCENE_SNAPSHOT,
    sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    entities: [...SCENE_SNAPSHOT.entities, realItem],
    findings: SCENE_SNAPSHOT.findings,
  };
  const onlyOther = {
    ...SCENE_SNAPSHOT,
    sha: "cccccccccccccccccccccccccccccccccccccccc",
    entities: SCENE_SNAPSHOT.entities
      .filter((e) => e.id !== "hidden_dock" && e.id !== "walkout")
      .map((e) => (e.kind === "scene"
        ? { ...e, data: { ...e.data, choices: (e.data.choices || []).filter((c) => c.to !== "hidden_dock" && c.to !== "walkout") } }
        : e)),
    findings: SCENE_SNAPSHOT.findings,
  };

  // Manual close survives promotion to first group AND reduction to a single group (<= 5 breaks).
  await openStorybookPage(t, { snapshot: withThreeGroups, width: 1280, height: 800 }, async ({ page, pageErrors }) => {
    let nextSnap = withoutFixable;
    await page.route("**/api/storybook/*/refresh*", async (r) => r.fulfill({ json: nextSnap }));

    const fixable = page.getByTestId("sb-break-group-fixable");
    const code = page.getByTestId("sb-break-group-code");
    const other = page.getByTestId("sb-break-group-other");
    await fixable.waitFor();
    // Initial defaults: only the first group is open, even when total breaks <= 5 (4 breaks here).
    assert.equal(await fixable.getAttribute("open"), "");
    assert.equal(await code.getAttribute("open"), null);
    assert.equal(await other.getAttribute("open"), null);

    // Manually open then close both secondary groups so both carry explicit closed choices.
    await code.locator("summary").click();
    assert.equal(await code.getAttribute("open"), "");
    await code.locator("summary").click();
    assert.equal(await code.getAttribute("open"), null);
    await other.locator("summary").click();
    assert.equal(await other.getAttribute("open"), "");
    await other.locator("summary").click();
    assert.equal(await other.getAttribute("open"), null);

    // Preceding group empties -> code becomes first group, but MUST stay closed.
    await page.getByTestId("sb-refresh").click();
    await fixable.waitFor({ state: "detached" });
    assert.equal(await code.getAttribute("open"), null, "manually closed code group must stay closed after becoming first");
    assert.equal(await other.getAttribute("open"), null, "manually closed other group must stay closed");

    // Code group also empties -> only other (1 break, <= 5) remains, but MUST stay closed as <details>.
    nextSnap = onlyOther;
    await page.getByTestId("sb-refresh").click();
    await code.waitFor({ state: "detached" });
    assert.equal(await other.getAttribute("open"), null, "manually closed last group must not unwrap inline");

    // Keyboard Enter/Space on summary still toggles the controlled details cleanly.
    const otherSummary = other.locator("summary");
    await otherSummary.focus();
    await page.keyboard.press("Enter");
    assert.equal(await other.getAttribute("open"), "");
    await page.keyboard.press("Space");
    assert.equal(await other.getAttribute("open"), null);
    assert.deepEqual(pageErrors, []);
  });

  // Without a manual choice, a promoted group still opens automatically as the new first group.
  await openStorybookPage(t, { snapshot: withThreeGroups, width: 1280, height: 800 }, async ({ page, pageErrors }) => {
    await page.route("**/api/storybook/*/refresh*", async (r) => r.fulfill({ json: withoutFixable }));

    const fixable = page.getByTestId("sb-break-group-fixable");
    const code = page.getByTestId("sb-break-group-code");
    const other = page.getByTestId("sb-break-group-other");
    await fixable.waitFor();
    assert.equal(await code.getAttribute("open"), null);
    assert.equal(await other.getAttribute("open"), null);

    await page.getByTestId("sb-refresh").click();
    await fixable.waitFor({ state: "detached" });
    assert.equal(await code.getAttribute("open"), "", "untouched group opens when promoted to first");
    assert.equal(await other.getAttribute("open"), null, "secondary group stays closed");
    assert.deepEqual(pageErrors, []);
  });
});

test("B10 Storybook story map: text edited on the map is saved to a review copy of a fixture game, never its main files", { skip }, async t => {
  const browserTmp = process.env.TMPDIR;
  process.env.TMPDIR = TEST_TMP;
  const sheet = "docs/review/text_review.csv";
  const rows = FILES[sheet].replace(',popper_2,"Bring', ',popper_2.story,"Bring').replace(',,Dock Runs,', ',popper_2.title,Dock Runs,'); // ids as the real game writes them
  assert.match(rows, /popper_2\.story.*[^]*popper_2\.title/);
  const fake = makeFakeRepo({ ...FILES, [sheet]: rows });
  if (browserTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = browserTmp;
  try {
    const snapshot = await buildSnapshot("efi", { resolveProject: async () => ({ adapter: ADAPTERS.efi, repoPath: fake.clone, key: "efi" }) });
    const api = marksFor(fake.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: (_r, b) => path.join(fake.root, "wt", b.replace(/\//g, "-")) });
    const mainBefore = git(fake.clone, "rev-parse", "main");
    await openStorybookPage(t, { snapshot, width: 1440, height: 900 }, async ({ page, pageErrors }) => {
      let refuse = true;
      await page.route("**/api/storybook/*/marks", async r => {
        if (r.request().method() === "GET") return r.fulfill({ json: await api.get() });
        if (refuse) return r.fulfill({ status: 400, json: { error: "The disk is full." } });
        return r.fulfill({ json: await api.set(r.request().postDataJSON().marks) });
      });
      await page.route("**/api/storybook/*/marks/commit", async r => r.fulfill({ json: await api.commit() }));

      const follow = page.getByTestId("sb-mock-follow").getByRole("button", { name: "Popper", exact: true });
      assert.equal(await follow.count(), 1, "a character is listed once");
      await page.getByTestId("sb-mock-node-popper_2").click();
      const scene = page.getByTestId("sb-mock-scene");
      assert.equal(await scene.locator(".sb-mock-line").filter({ hasText: "Dock Runs" }).count(), 0, "the title is not dialogue");
      const line = scene.locator(".sb-mock-line").filter({ has: page.locator("[data-testid=sb-mark]") }).first();
      const box = line.getByRole("textbox", { name: "New text" });
      await line.getByRole("button", { name: "Edit" }).click();
      await box.fill("Thirty clean casings. 2 days.");
      await box.press("Escape");
      await line.getByTestId("sb-mark-unsaved").waitFor();
      await page.getByTestId("sb-mock-back-step").click();
      await page.getByTestId("sb-mock-node-popper_2").click();
      await line.getByRole("button", { name: "Edit" }).click();
      assert.equal(await box.inputValue(), "Thirty clean casings. 2 days.", "typed text survives Esc and a scene change");

      await line.getByRole("button", { name: "Save edit" }).click();
      await page.getByTestId("sb-marks-error").filter({ hasText: "The disk is full." }).waitFor();
      assert.equal(await box.inputValue(), "Thirty clean casings. 2 days.", "a refused save keeps the text");
      assert.equal((await api.get()).marks.filter(m => m.rewrite === "Thirty clean casings. 2 days.").length, 0);

      refuse = false;
      await line.getByRole("button", { name: "Save edit" }).click();
      await line.getByText("→ Thirty clean casings. 2 days.").waitFor();
      assert.equal(await line.getByTestId("sb-mark-unsaved").count(), 0);
      await page.screenshot({ path: path.join(SHOTS, "storybook-edit-1440.png") });
      await page.getByTestId("sb-end-session").click();
      await page.getByTestId("sb-last-commit").waitFor();
      assert.deepEqual(pageErrors, []);
    });
    const after = await api.get();
    assert.equal(after.marks.filter(m => m.rewrite === "Thirty clean casings. 2 days.").length, 1);
    assert.equal(after.pending, 0);
    assert.equal(git(fake.clone, "rev-parse", "main"), mainBefore);
    assert.equal(git(fake.clone, "status", "--porcelain"), "", "the game's own checkout is untouched");
  } finally { fake.cleanup(); }
});

test("B10 Storybook: a failed load offers Try again, and a game with no story says so", { skip }, async t => {
  await openStorybookPage(t, { snapshot: { broken: true } }, async ({ page }) => {
    await page.route("**/api/storybook/vibesquad", r => r.fulfill({ status: 500, json: { error: "The story folder is locked." } }));
    const retry = page.getByTestId("sb-mock-retry");
    await retry.click();
    await page.getByRole("alert").filter({ hasText: "The story folder is locked." }).waitFor();
    await page.route("**/api/storybook/vibesquad", r => r.fulfill({ json: SCENE_SNAPSHOT }));
    await retry.click();
    await page.getByTestId("sb-mock-map").waitFor();
  });
});

test("B10 Studio station: Back walks dialogue to quest web without triggering full-page takeover (idea-3617)", { skip }, async t => {
  const studioTeams = [
    {
      id: "vibesquad",
      name: "VibeSquad",
      color: "#9b72e8",
      studioEnabled: true,
      paths: ["/workspace/VibeSquad"],
      lanes: [{ id: "vibesquad", name: "VibeSquad", hub: true, state: "pinned", paths: ["/workspace/VibeSquad"] }],
    },
  ];
  const studioIndex = {
    seq: "1",
    initialized: true,
    truncated: false,
    findings: [],
    index: {
      errors: [],
      symbols: {
        "quest.a": { kind: "quest", id: "quest.a", parent: null, deleted: false, data: { title: "Quest Alpha", act: "1", steps: [{ id: "s1", text: "Go talk" }] }, location: { file: "studio/narrative/quests/a.yaml", pointer: "" } },
        "quest.b": { kind: "quest", id: "quest.b", parent: null, deleted: false, data: { title: "Quest Beta", act: "1" }, location: { file: "studio/narrative/quests/b.yaml", pointer: "" } },
        "dlg.hello": { kind: "dialogue", id: "dlg.hello", parent: null, deleted: false, data: { title: "Hello dialogue", start: "start" }, location: { file: "studio/narrative/dialogues/hello.yaml", pointer: "" } },
        "dlg.hello#start": { kind: "dialogue", id: "dlg.hello#start", parent: "dlg.hello", deleted: false, data: { text: "Hi there!", speaker: "npc.ada" }, location: { file: "studio/narrative/dialogues/hello.yaml", pointer: "nodes/start" } },
      },
      flags: {},
      edges: [{ source: { kind: "quest", id: "quest.a" }, target: { kind: "dialogue", id: "dlg.hello" }, ref: "dlg.hello", relation: "dialogue", status: "resolved", location: { file: "studio/narrative/quests/a.yaml", pointer: "steps/0/dialogue" } }],
    },
  };
  const stateOf = page => page.evaluate(() => ({
    search: location.search,
    hasWs: new URLSearchParams(location.search).has("ws"),
    hasNode: new URLSearchParams(location.search).has("node"),
    inStation: !!document.querySelector('[data-testid="shell-v2-station-panel"] [data-testid="studio-workspace"]'),
    takeover: [...document.querySelectorAll('[data-testid="storybook-view"]')].some(el => !el.closest('[data-testid="shell-v2-station-panel"]')),
    sceneBack: !!document.querySelector('[data-testid="studio-graph-back"]'),
  }));
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?team=vibesquad",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.skin", "final-mock"], ["vs.firstRunDone", "1"]]) localStorage.setItem(k, v);
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: JSON.stringify({ kind: "connected" }) });
              this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify([OVERLORD_AGENT])} }) });
            }, 0);
          }
          close() {}
          addEventListener() {}
          removeEventListener() {}
        };
      `,
      routeHandlers: [
        [/\/(__vibesquad|api)\//, route => {
          const u = new URL(route.request().url());
          const p = u.pathname;
          if (p.includes("/api/storybook/vibesquad/index")) {
            return route.fulfill({ json: u.searchParams.get("since") ? { seq: "1", changed: false } : studioIndex });
          }
          if (p.includes("/api/storybook/vibesquad/node")) {
            const id = u.searchParams.get("id") || "quest.a";
            return route.fulfill({ json: { node: studioIndex.index.symbols[id] || studioIndex.index.symbols["quest.a"], inbound: [], outbound: [] } });
          }
          const json = p.endsWith("/teams") ? { teams: studioTeams, folders: [] }
            : p.endsWith("/health") ? { ok: true, role: "owner", localAccess: "owner", lanEnabled: false, exposedIps: [] }
            : p.endsWith("/first-run/status") ? { ready: true, providers: [], git: { installed: true } }
            : p.endsWith("/runner/status") ? { enabled: true }
            : p.endsWith("/timeline") ? { entries: [], hasOlder: false }
            : p.endsWith("/log") ? []
            : p.endsWith("/decisions") ? { ok: true, items: [], agentsOk: true }
            : p.endsWith("/inbox") ? { ok: true, cards: [] }
            : p.includes("/scheduler/") ? { ok: true, projects: { vibesquad: { project: "vibesquad", held: false, waveNumber: 2 } }, work: [], promises: [], events: [], pending: {} }
            : { ok: true, items: [], projects: [], rooms: [], stages: {} };
          return route.fulfill({ json });
        }],
      ],
    });
    await page.locator("#station-tab-storybook").waitFor();
    await page.waitForTimeout(300);
    await page.keyboard.press("Shift");
    await page.locator("#station-tab-storybook").click();
    await page.getByTestId("studio-workspace").waitFor({ timeout: 8_000 });
    await page.getByRole("button", { name: "Quest Beta", exact: true }).click();
    await page.waitForTimeout(200);
    const afterSelect = await stateOf(page);
    assert.equal(afterSelect.hasWs, false, "select keeps station URL without ?ws=");
    assert.equal(afterSelect.hasNode, false, "select keeps station URL without ?node=");
    assert.equal(afterSelect.takeover, false, "select stays in station");

    await page.getByRole("button", { name: "Quest Alpha", exact: true }).focus();
    await page.keyboard.press("Shift+Enter");
    await page.waitForTimeout(300);
    const afterDrill = await stateOf(page);
    assert.equal(afterDrill.sceneBack, true, "drill opened dialogue scene");
    assert.equal(afterDrill.hasWs, false, "drill keeps station URL without ?ws=");
    assert.equal(afterDrill.hasNode, false, "drill keeps station URL without ?node=");

    await page.goBack();
    await page.waitForTimeout(400);
    const afterBack1 = await stateOf(page);
    assert.equal(afterBack1.takeover, false, "Back 1 does not trigger full-page takeover");
    assert.equal(afterBack1.inStation, true, "Back 1 stays inside the station");
    assert.equal(afterBack1.sceneBack, false, "Back 1 returns to quest web");
    assert.equal(afterBack1.hasWs, false, "Back 1 has no ?ws=");

    await page.goBack();
    await page.waitForTimeout(400);
    const afterBack2 = await stateOf(page);
    assert.equal(afterBack2.takeover, false, "Back 2 does not trigger full-page takeover");
    assert.equal(afterBack2.inStation, false, "Back 2 leaves Storybook station");
  });
});
