// Browser verification for Storybook game-data check row actions (B2 follow-ups: L1, L2, L3, L5).
// Uses invented fictional data only; saves desktop screenshot under ~/.cache/vs-test-tmp/content-dismiss/.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { findingDismissId } from "../src/storybookLogic.ts";

const SHOTS = process.env.VS_TEST_CHECKS_SHOTS || path.join(os.homedir(), ".cache", "vs-test-tmp", "content-dismiss");
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const OVERLORD = {
  id: "agent-overlord-1", name: "Overlord", title: "Overlord", status: "idle",
  cwd: "/tmp/test", model: "mock-model", labels: { role: "lead", team: "harbor", lane: "harbor" },
};

const TEAMS = {
  ...TEAMS_REGISTRY,
  teams: [{
    ...TEAMS_REGISTRY.teams[0],
    id: "harbor",
    name: "Harbor Watch",
    studioEnabled: false,
    lanes: [
      { id: "economy", name: "Economy", code: "eco" },
      { id: "writing", name: "Writing", code: "wrt" },
    ],
  }],
};

const FINDING_DUP = {
  id: "check:#20:dup-ask:salve:40:bram:quest:b1+mira:quest:m1",
  check: "#20",
  severity: "warn",
  entityRef: { kind: "item", id: "salve" },
  msg: "duplicate ask: Harbor Salve (salve) x40 is asked by bram (quest b1, data/quests.json:10) and mira (quest m1, data/quests.json:24)",
  source: { path: "data/quests.json", line: 10 },
};
const FINDING_FALLBACK = {
  check: "#1",
  severity: "error",
  entityRef: { kind: "item", id: "lantern" },
  msg: "broken ref: lantern links to missing recipe wick",
  source: { path: "data/items.json", line: 18 },
};
const FINDING_FALLBACK_2 = {
  check: "#2",
  severity: "warn",
  entityRef: { kind: "item", id: "salve" },
  msg: "quest step bram_2: kills crow at dock, but crow never spawns there (spawns at: reef)",
  source: { path: "data/quests.json", line: 34 },
};
const FINDING_FALLBACK_ID = findingDismissId(FINDING_FALLBACK);

const MINI_SNAP = {
  schemaVersion: 1, project: "harbor", ref: "origin/main", sha: "abcdef1234567890",
  generatedAt: "2026-12-26T20:00:00Z", warnings: [], audit: [],
  entities: [
    { id: "salve", kind: "item", display: "Harbor Salve", aliases: [], source: { path: "data/items.json", line: 4 }, links: [], production: "draft", data: {} },
    { id: "lantern", kind: "item", display: "Harbor Lantern", aliases: [], source: { path: "data/items.json", line: 18 }, links: [], production: "draft", data: {} },
  ],
  findings: [FINDING_DUP, FINDING_FALLBACK, FINDING_FALLBACK_2],
};

function makeInitScript(theme = "dark") {
  return `
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.firstRunDone", "1");
    localStorage.setItem("vs.theme", ${JSON.stringify(theme)});
    localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme": ${JSON.stringify(theme)}}));
    localStorage.setItem("vs.skin", "off");
    localStorage.setItem("storybook.guide.dismissed.v1:harbor", "1");
    window.EventSource = class {
      constructor() {}
      addEventListener() {}
      removeEventListener() {}
      close() {}
    };
  `;
}

function makeServerState() {
  return {
    dismissals: [],
    damaged: false,
    damagedError: null,
    delayNextGetMs: 0,
    getStarted: false,
    dismissPosts: [],
    sendPosts: [],
    resetPosts: 0,
  };
}

function makeRouteHandlers(state) {
  return [
    ["**/api/**", async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      const p = u.pathname;
      const json = (status, body) => route.fulfill({
        status,
        contentType: "application/json",
        body: JSON.stringify(body),
      });

      if (p === "/api/teams") return json(200, TEAMS);
      if (p === "/api/agents") return json(200, { agents: [OVERLORD] });
      if (p === "/api/meta" || p === "/api/auth/status") return json(200, { auth: false, owner: true, ok: true });
      if (p === "/api/storybook/harbor" && req.method() === "GET") return json(200, MINI_SNAP);
      if (p === "/api/storybook/harbor" && req.method() === "HEAD") return route.fulfill({ status: 200 });
      if (p === "/api/storybook/harbor/marks") return json(200, { marks: [], lines: [], branch: "main", dirty: false });
      if (p === "/api/storybook/harbor/vault") return json(200, { configured: false });
      if (p === "/api/storybook/harbor/changes") return json(200, { seen: false, sha: MINI_SNAP.sha, newFindings: [], changedFindings: [], goneFindings: [], newText: [], changedText: [], goneText: [], total: 0 });
      if (p === "/api/storybook/harbor/suggestions") return json(200, { exists: false, suggestions: [], dismissed: [] });
      if (p === "/api/storybook/harbor/checks/dismissals" && req.method() === "GET") {
        state.getStarted = true;
        if (state.delayNextGetMs > 0) {
          const ms = state.delayNextGetMs;
          state.delayNextGetMs = 0;
          const staleSnapshot = state.dismissals.slice();
          await new Promise((r) => setTimeout(r, ms));
          return json(200, { exists: true, damaged: state.damaged, error: state.damagedError, dismissals: staleSnapshot });
        }
        return json(200, {
          exists: state.damaged || state.dismissals.length > 0,
          damaged: state.damaged,
          error: state.damagedError,
          dismissals: state.dismissals,
        });
      }
      if (p === "/api/storybook/harbor/checks/dismiss" && req.method() === "POST") {
        const body = JSON.parse(req.postData() || "{}");
        state.dismissPosts.push(body);
        if (state.damaged) return json(409, { code: "damaged", error: state.damagedError });
        state.dismissals = state.dismissals.filter((d) => d.id !== body.id);
        if (!body.undo) {
          state.dismissals.push({ id: body.id, reason: body.reason || "", by: "owner", at: "2026-12-26T20:10:00.000Z" });
        }
        return json(200, { ok: true, dismissals: state.dismissals });
      }
      if (p === "/api/storybook/harbor/checks/send-to-lane" && req.method() === "POST") {
        const body = JSON.parse(req.postData() || "{}");
        state.sendPosts.push(body);
        const reused = state.sendPosts.slice(0, -1).some((x) => x.id === body.id && x.laneId === body.laneId);
        return json(200, { ok: true, reused, card: { id: "card-1" } });
      }
      if (p === "/api/storybook/harbor/checks/reset-damaged" && req.method() === "POST") {
        state.resetPosts++;
        state.damaged = false;
        state.damagedError = null;
        state.dismissals = [];
        return json(200, { ok: true, backupName: "check-dismissals.damaged-2026-12-26T20-30-00Z-abc123.json", dismissals: [] });
      }
      return json(200, {});
    }],
  ];
}

test("Storybook Checks row actions: contrast, Escape focus, dismiss/Show/Undo, Send, race, damaged reset", { skip }, async (t) => {
  fs.mkdirSync(SHOTS, { recursive: true });
  await withBrowserSession(
    { signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist },
    async ({ baseUrl, openPage }) => {
      // --- Flow 1: Normal actions + resting contrast + screenshot + Escape focus + Show dismissed + Undo + Send ---
      const state = makeServerState();
      const { page } = await openPage({
        url: `${baseUrl}/?sb=harbor`,
        contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark", reducedMotion: "reduce" },
        initScript: makeInitScript("dark"),
        routeHandlers: makeRouteHandlers(state),
        defaultTimeout: 12_000,
      });
      await page.getByTestId("sb-tab-problems").waitFor({ state: "visible" });
      await page.getByTestId("sb-tab-problems").click();
      await page.getByTestId("sb-findings").waitFor({ state: "visible" });
      await page.getByTestId("sb-finding-dismiss").first().waitFor({ state: "visible" });

      // L3: verify resting action buttons are readable (opacity >= 0.7) and capture desktop screenshot
      const restingOpacity = await page.locator(".sb-finding-actions").first().evaluate((el) => Number(getComputedStyle(el).opacity));
      assert.ok(restingOpacity >= 0.7, `expected resting action opacity >= 0.7 for readable contrast, got ${restingOpacity}`);
      await page.screenshot({ path: path.join(SHOTS, "checks-dismiss-desktop.png"), fullPage: false });

      // Escape inside dismiss reason form closes form and returns focus to "Yes, that’s intended"
      const firstDismissBtn = page.getByTestId("sb-finding-dismiss").first();
      await firstDismissBtn.click();
      const reasonInput = page.locator(".sb-finding-reason");
      await reasonInput.waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await reasonInput.waitFor({ state: "hidden" });
      assert.equal(await firstDismissBtn.evaluate((el) => document.activeElement === el), true, "Escape on dismiss form must return focus");
      assert.equal(await page.getByTestId("sb-findings").isVisible(), true, "Escape must not close Storybook");

      // Send form Escape returns focus to "Send to a team"
      const firstSendBtn = page.getByTestId("sb-finding-send").first();
      await firstSendBtn.click();
      const sendForm = page.getByTestId("sb-finding-send-form");
      await sendForm.waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await sendForm.waitFor({ state: "hidden" });
      assert.equal(await firstSendBtn.evaluate((el) => document.activeElement === el), true, "Escape on send form must return focus");

      // Dismiss the #20 explicit-id finding under "Other checks" with a reason -> moves to Show dismissed 1
      await page.getByTestId("sb-scope-other").click();
      await page.locator(`[data-dismiss-id="${FINDING_DUP.id}"]`).waitFor({ state: "visible" });
      await page.locator(`[data-dismiss-id="${FINDING_DUP.id}"]`).getByTestId("sb-finding-dismiss").click();
      await page.locator(".sb-finding-reason").fill("Shared sink by design");
      await page.getByTestId("sb-finding-dismiss-save").click();
      await page.getByTestId("sb-show-dismissed").waitFor({ state: "visible" });
      assert.equal(await page.locator('[data-testid="sb-findings"] .sb-finding').count(), 0);
      assert.equal(state.dismissPosts.length, 1);
      assert.equal(state.dismissPosts[0].reason, "Shared sink by design");
      assert.equal(state.dismissPosts[0].id, FINDING_DUP.id);

      // Show dismissed -> displays reason, Intended tag, severity, and Undo
      await page.getByTestId("sb-show-dismissed").click();
      const dismissedSection = page.getByTestId("sb-dismissed-list");
      await dismissedSection.waitFor({ state: "visible" });
      const dismissedText = await dismissedSection.innerText();
      assert.match(dismissedText, /Intended/);
      assert.match(dismissedText, /Shared sink by design/);
      assert.match(dismissedText, /warn/);

      // Undo -> restores active row and hides Show dismissed
      await page.getByTestId("sb-finding-undo").click();
      await dismissedSection.waitFor({ state: "hidden" });
      assert.equal(await page.locator('[data-testid="sb-findings"] .sb-finding').count(), 1);
      assert.equal(state.dismissPosts[1].undo, true);

      // Switch back to Problems and send the fallback-id finding (no explicit id) to Writing lane
      await page.getByTestId("sb-scope-problems").click();
      const fallbackRow = page.locator(`[data-dismiss-id="${FINDING_FALLBACK_ID}"]`);
      await fallbackRow.getByTestId("sb-finding-send").click();
      await fallbackRow.locator(".sb-finding-select").selectOption("writing");
      await fallbackRow.getByTestId("sb-finding-send-confirm").click();
      await fallbackRow.getByTestId("sb-finding-note").waitFor({ state: "visible" });
      assert.match(await fallbackRow.getByTestId("sb-finding-note").innerText(), /Sent to Writing\./);
      assert.equal(state.sendPosts.length, 1);
      assert.equal(state.sendPosts[0].id, FINDING_FALLBACK_ID);
      assert.equal(state.sendPosts[0].laneId, "writing");

      // --- Flow 2: L1 race — older GET completing after dismiss POST must NOT overwrite it ---
      const raceState = makeServerState();
      raceState.delayNextGetMs = 700;
      const { page: racePage } = await openPage({
        url: `${baseUrl}/?sb=harbor`,
        contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark", reducedMotion: "reduce" },
        initScript: makeInitScript("dark"),
        routeHandlers: makeRouteHandlers(raceState),
        defaultTimeout: 12_000,
      });
      await racePage.getByTestId("sb-tab-problems").waitFor({ state: "visible" });
      await racePage.getByTestId("sb-tab-problems").click();
      await racePage.getByTestId("sb-finding-dismiss").first().waitFor({ state: "visible" });
      await racePage.getByTestId("sb-finding-dismiss").first().click();
      await racePage.locator(".sb-finding-reason").fill("Race check");
      await racePage.getByTestId("sb-finding-dismiss-save").click();
      await racePage.getByTestId("sb-show-dismissed").waitFor({ state: "visible" });
      await racePage.waitForTimeout(900);
      assert.equal(await racePage.getByTestId("sb-show-dismissed").isVisible(), true, "stale GET must not overwrite newer dismissal");
      assert.equal(await racePage.locator('[data-testid="sb-findings"] .sb-finding').count(), 1);

      // --- Flow 3: L5 damaged file banner + Keep damaged copy aside and start fresh ---
      const damState = makeServerState();
      damState.damaged = true;
      damState.damagedError = "Saved dismissals file (check-dismissals.json) is damaged (invalid JSON). It was kept untouched so nothing was overwritten.";
      const { page: damPage } = await openPage({
        url: `${baseUrl}/?sb=harbor`,
        contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark", reducedMotion: "reduce" },
        initScript: makeInitScript("dark"),
        routeHandlers: makeRouteHandlers(damState),
        defaultTimeout: 12_000,
      });
      await damPage.getByTestId("sb-tab-problems").waitFor({ state: "visible" });
      await damPage.getByTestId("sb-tab-problems").click();
      await damPage.getByTestId("sb-dismiss-damaged").waitFor({ state: "visible" });
      assert.equal(await damPage.getByTestId("sb-finding-dismiss").first().isDisabled(), true);
      await damPage.getByTestId("sb-dismiss-reset").click();
      await damPage.getByTestId("sb-dismiss-reset-done").waitFor({ state: "visible" });
      assert.match(await damPage.getByTestId("sb-dismiss-reset-done").innerText(), /check-dismissals\.damaged-2026-12-26T20-30-00Z-abc123\.json/);
      assert.equal(damState.resetPosts, 1);
      assert.equal(await damPage.getByTestId("sb-finding-dismiss").first().isDisabled(), false);
    },
  );
});
