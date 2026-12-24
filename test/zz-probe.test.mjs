import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const SHOTS = process.env.VS_TEST_STORYBOOK_SHOTS || path.join(os.homedir(), ".cache", "vs-test-tmp", "hub-mock-storybook");
const REF_IMG = "/home/brimblebean/.vibesquad/scratch/VibeSquad/ux-mock-final/shots/10-storybook.png";
const EFI_MINI_PATH = path.resolve("test/fixtures/storybook/efi-mini.json");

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
  } = opts;
  const consoleErrors = [];
  const pageErrors = [];
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      url: baseUrl + "/",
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
    await page.locator('[data-rail-project="vibesquad"]').click();
    await page.locator("#station-tab-storybook").click();
    await body({ page, consoleErrors, pageErrors });
  });
}


test("probe",{skip},async t=>{ await openStorybookPage(t,{},async({page})=>{
 const st=async l=>console.log(l,JSON.stringify(await page.evaluate(()=>({url:location.search,sb:history.state?.sb,nav:history.state?.sbNav?.tab,depth:history.state?.sbNav?.depth,view:!!document.querySelector('[data-testid=storybook-view]'),station:!!document.querySelector('[data-testid=shell-v2-station-panel]'),map:!!document.querySelector('[data-testid=sb-mock-map]'),tab:document.querySelector('.sb-tab[aria-selected=true]')?.textContent,menu:!!document.querySelector('[data-testid=sb-mock-views-menu]'),focus:document.activeElement?.outerHTML.slice(0,90),len:history.length}))));
 await page.getByTestId("sb-mock-map").waitFor(); await st("start");
 const v=async n=>{await page.getByTestId("sb-mock-views-btn").click();await page.getByTestId("sb-mock-view-"+n).click();await page.waitForTimeout(200);await st("open "+n)};
 await v("review"); await v("items");
 await page.goBack();await page.waitForTimeout(500);await st("back1");
 await page.goBack();await page.waitForTimeout(500);await st("back2");
 await page.goBack();await page.waitForTimeout(500);await st("back3");
 await page.goForward();await page.waitForTimeout(500);await st("fwd");
})});
test("probe esc",{skip},async t=>{ await openStorybookPage(t,{},async({page})=>{
 await page.getByTestId("sb-mock-map").waitFor();
 await page.getByTestId("sb-mock-views-btn").click(); await page.keyboard.press("Escape"); await page.waitForTimeout(300);
 console.log("esc menu", await page.getByTestId("storybook-view").count(), await page.getByTestId("sb-mock-views-menu").count(), await page.evaluate(()=>location.search));
})});
