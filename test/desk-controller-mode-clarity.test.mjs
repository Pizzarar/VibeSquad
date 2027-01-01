import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { transformSync } from "rolldown/utils";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const flipDir = mkdtempSync(join(tmpdir(), "vs-desk-mode-clarity-"));
test.after(() => rmSync(flipDir, { recursive: true, force: true }));
const reactUrl = import.meta.resolve("react");
writeFileSync(join(flipDir, "BoringShellV2.mjs"), "export const RevertToClassic = () => null;\n");
writeFileSync(join(flipDir, "shellV2Logic.mjs"), "export const oneChatLaneIds = () => [];\n");
writeFileSync(join(flipDir, "teams.mjs"), "export const saveController = async () => {};\n");
const flipSrc = readFileSync(resolve(import.meta.dirname, "..", "src", "DeskControllerFlip.tsx"), "utf8");
const flipCode = transformSync("DeskControllerFlip.tsx", flipSrc, { lang: "tsx", jsx: { runtime: "classic" } })
  .code.replace(/^/, `import React from ${JSON.stringify(reactUrl)};\n`)
  .replace(/from "react"/, `from ${JSON.stringify(reactUrl)}`)
  .replace(/from "\.\/(\w+)"/g, (_m, n) => `from "./${n}.mjs"`);
writeFileSync(join(flipDir, "DeskControllerFlip.mjs"), flipCode);
const {
  CLASSIC_DISTINCTION,
  ONE_CHAT_DISTINCTION,
  controllerModeCopy,
} = await import(pathToFileURL(join(flipDir, "DeskControllerFlip.mjs")).href);

const exe = findBrowser();
const pw = resolvePlaywright({ npx: false });
const skip = browserSkipReason({ pw, exe });
const startingRevision = "a".repeat(40);
const shotsDir = process.env.VS_TEST_MODE_SHOTS || "";

async function snap(page, name) {
  if (!shotsDir) return;
  mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({ path: join(shotsDir, name), animations: "disabled" });
}

test("controllerModeCopy states project default, deduplicates overrides, and distinguishes Classic vs One Chat", () => {
  const plainClassic = controllerModeCopy({ id: "p", name: "P", color: "#fff", paths: [], lanes: [{ id: "a", name: "A" }] });
  assert.equal(plainClassic.defaultLabel, "Default: Classic");
  assert.equal(plainClassic.classicOverrides, 0);
  assert.equal(plainClassic.oneChatOverrides, 0);
  assert.equal(plainClassic.overridesNote, "");
  assert.equal(plainClassic.modeSummary, "Default: Classic · no overrides");
  assert.equal(plainClassic.distinction, CLASSIC_DISTINCTION);
  assert.match(plainClassic.entryTitle, /Default: Classic \(persistent lanes\)/);
  assert.match(plainClassic.entryTitle, /temporary specialist teams/);

  const classicPinned = controllerModeCopy({
    id: "p",
    name: "P",
    color: "#fff",
    paths: [],
    lanes: [{ id: "old", name: "Old", controller: "classic" }],
  });
  assert.equal(classicPinned.overridesNote, "1 lane override pinned Classic");
  assert.equal(classicPinned.modeSummary, "Default: Classic");
  assert.match(classicPinned.entryTitle, /1 lane override stays Classic/);

  const classicOneChatOverrides = controllerModeCopy({
    id: "p",
    name: "P",
    color: "#fff",
    paths: [],
    lanes: [
      { id: "a", name: "A", controller: "one-chat" },
      { id: "b", name: "B", controller: "one-chat" },
    ],
  });
  assert.equal(classicOneChatOverrides.overridesNote, "2 lane overrides on One Chat");
  assert.equal(classicOneChatOverrides.modeSummary, "Default: Classic");
  assert.match(classicOneChatOverrides.entryTitle, /2 lane overrides are already on One Chat/);

  const classicMixedDup = controllerModeCopy({
    id: "p",
    name: "P",
    color: "#fff",
    paths: [],
    lanes: [
      { id: "old", name: "Old", controller: "classic" },
      { id: "OLD", name: "Old Dup", controller: "classic" },
      { id: "exp", name: "Exp", controller: "one-chat" },
      { id: "EXP", name: "Exp Dup", controller: "one-chat" },
    ],
  });
  assert.equal(classicMixedDup.classicOverrides, 1);
  assert.equal(classicMixedDup.oneChatOverrides, 1);
  assert.equal(classicMixedDup.overridesNote, "1 lane override pinned Classic · 1 lane override on One Chat");

  const oneChatClean = controllerModeCopy({
    id: "p",
    name: "P",
    color: "#fff",
    paths: [],
    controller: "one-chat",
    lanes: [{ id: "a", name: "A" }],
  });
  assert.equal(oneChatClean.defaultLabel, "Default: One Chat");
  assert.equal(oneChatClean.overridesNote, "");
  assert.equal(oneChatClean.modeSummary, "Default: One Chat · no overrides");
  assert.equal(oneChatClean.distinction, ONE_CHAT_DISTINCTION);

  const oneChatWithClassic = controllerModeCopy({
    id: "p",
    name: "P",
    color: "#fff",
    paths: [],
    controller: "one-chat",
    lanes: [{ id: "old", name: "Old", controller: "classic" }],
  });
  assert.equal(oneChatWithClassic.modeSummary, "Default: One Chat");

  const oneChatWithMixed = controllerModeCopy({
    id: "p",
    name: "P",
    color: "#fff",
    paths: [],
    controller: "one-chat",
    lanes: [
      { id: "old", name: "Old", controller: "classic" },
      { id: "exp", name: "Exp", controller: "one-chat" },
    ],
  });
  assert.equal(oneChatWithMixed.modeSummary, "Default: One Chat · 1 lane override on One Chat");
});

async function openDesk(openPage, baseUrl, {
  width,
  height,
  skin = null,
  shell = null,
  readOnly = false,
  oneChat = false,
  laneOverrides = {},
  colorScheme = "dark",
}) {
  const registry = structuredClone(TEAMS_REGISTRY);
  registry.revision = startingRevision;
  delete registry.teams[0].direction;
  if (!registry.teams[0].lanes.some(l => l.id === "old-work")) {
    registry.teams[0].lanes.push({ id: "old-work", name: "Old Work" });
  }
  if (!registry.teams[0].lanes.some(l => l.id === "ui-bois")) {
    registry.teams[0].lanes.push({ id: "ui-bois", name: "UI Bois" });
  }
  if (oneChat) registry.teams[0].controller = "one-chat";
  for (const [laneId, controller] of Object.entries(laneOverrides)) {
    const lane = registry.teams[0].lanes.find(l => l.id === laneId);
    if (lane) lane.controller = controller;
  }
  const patches = [];
  const { page } = await openPage({
    url: `${baseUrl}/?demo=1&riff=1&team=vibesquad${width <= 390 ? "&focus=needs-you" : ""}`,
    defaultTimeout: 10_000,
    contextOptions: {
      viewport: { width, height },
      isMobile: width <= 390,
      hasTouch: width <= 390,
      colorScheme,
    },
    initScript: [
      skin !== null ? `localStorage.setItem("vs.skin", ${JSON.stringify(skin)});` : "",
      `localStorage.setItem("vs.vibePicked", "1");`,
      shell !== null ? `localStorage.setItem("vs.shell", ${JSON.stringify(shell)});` : "",
    ].filter(Boolean).join(" "),
    routeHandlers: [
      ["**/__vibesquad/health", route => route.fulfill({ json: { localAccess: readOnly ? "read-only" : "owner" } })],
      ["**/api/teams", async route => {
        if (route.request().method() !== "PATCH") return route.fulfill({ json: registry });
        const op = route.request().postDataJSON();
        patches.push(op);
        const team = registry.teams.find(t => t.id === op.teamId);
        if (op.op === "revertAllControllers") {
          const reverted = (team.lanes ?? [])
            .filter(l => (l.controller ?? team.controller ?? "classic") === "one-chat")
            .map(l => l.id);
          const cleared = (team.lanes ?? []).filter(l => l.controller !== undefined).map(l => l.id);
          team.controller = "classic";
          for (const l of team.lanes ?? []) delete l.controller;
          registry.revision = patches.length.toString(16).padStart(40, "0");
          return route.fulfill({ json: { ok: true, teamId: team.id, reverted, cleared, revision: registry.revision } });
        }
        const target = op.op === "setLaneController" ? team.lanes.find(l => l.id === op.laneId) : team;
        target.controller = op.controller;
        registry.revision = patches.length.toString(16).padStart(40, "0");
        return route.fulfill({ json: { ok: true, ...registry } });
      }],
    ],
  });
  return { page, patches, registry };
}

test("desktop More menu, Classic overview, and phone drawer clearly show default, overrides, and Classic vs One Chat distinction", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    // 1. Desktop final-mock (1440x900) Classic default with no overrides.
    {
      const { page } = await openDesk(openPage, baseUrl, { width: 1440, height: 900 });
      await page.getByTestId("shell-v2-cockpit-grid").waitFor();
      await page.getByTestId("shell-v2-mock-more-trigger").click();
      const moreMenu = page.getByTestId("shell-v2-mock-more-menu");
      await moreMenu.waitFor();
      assert.equal(await moreMenu.getByTestId("controller-overrides-note").count(), 0);
      const modeNote = moreMenu.getByTestId("controller-mode-note");
      await modeNote.waitFor();
      const text = await modeNote.innerText();
      assert.match(text, /Default: Classic · no overrides/);
      assert.match(text, /Classic keeps persistent lanes\. One Chat uses temporary specialist teams\./);
      const fit = await page.evaluate(() => {
        const menu = document.querySelector('[data-testid="shell-v2-mock-more-menu"]').getBoundingClientRect();
        const note = document.querySelector('[data-testid="controller-mode-note"]').getBoundingClientRect();
        return { menuR: menu.right, menuB: menu.bottom, noteR: note.right, noteB: note.bottom };
      });
      assert.ok(fit.noteR <= fit.menuR + 1 && fit.noteB <= fit.menuB + 1, `desktop clean note unclipped: ${JSON.stringify(fit)}`);
      await snap(page, "mode-desktop-1440-classic-clean.png");
    }

    // 2. Desktop final-mock (1440x900) Classic default with mixed overrides -> flip to One Chat -> revert to Classic.
    {
      const { page } = await openDesk(openPage, baseUrl, {
        width: 1440,
        height: 900,
        laneOverrides: { "old-work": "classic", "ui-bois": "one-chat" },
      });
      await page.getByTestId("shell-v2-cockpit-grid").waitFor();
      await page.getByTestId("shell-v2-mock-more-trigger").click();
      const moreMenu = page.getByTestId("shell-v2-mock-more-menu");
      await moreMenu.waitFor();
      assert.equal(
        await moreMenu.getByTestId("controller-overrides-note").innerText(),
        "1 lane override pinned Classic · 1 lane override on One Chat",
      );
      const beforeNote = await moreMenu.getByTestId("controller-mode-note").innerText();
      assert.match(beforeNote, /Default: Classic/);
      assert.match(beforeNote, /persistent lanes/);
      assert.match(beforeNote, /temporary specialist teams/);
      await snap(page, "mode-desktop-1440-classic-mixed.png");

      await moreMenu.getByTestId("project-controller-flip-btn").click();
      await moreMenu.getByTestId("project-controller-flip-btn").filter({ hasText: "Leave One Chat (back to lanes)" }).waitFor();
      assert.equal(await moreMenu.getByTestId("controller-overrides-note").count(), 1);
      assert.equal(await moreMenu.getByTestId("controller-mode-note").count(), 1);
      assert.match(await moreMenu.getByTestId("controller-overrides-note").innerText(), /1 lane override kept Classic/);
      const afterNote = await moreMenu.getByTestId("controller-mode-note").innerText();
      assert.match(afterNote, /Default: One Chat · 1 lane override on One Chat/);
      assert.match(afterNote, /One Chat uses temporary specialist teams\. Classic keeps persistent lanes\./);
      await snap(page, "mode-desktop-1440-onechat-mixed.png");

      // Revert clears default and all overrides; mode note updates cleanly with zero duplicates.
      await moreMenu.getByTestId("project-controller-flip-btn").click();
      await moreMenu.getByTestId("shell-v2-revert-yes").click();
      await moreMenu.getByTestId("project-controller-flip-btn").filter({ hasText: "Try One Chat" }).waitFor();
      assert.equal(await moreMenu.getByTestId("controller-overrides-note").count(), 0);
      assert.equal(await moreMenu.getByTestId("controller-mode-note").count(), 1);
      assert.match(await moreMenu.getByTestId("controller-mode-note").innerText(), /Default: Classic · no overrides/);
    }

    // 3. Desktop final-mock (1280x720) One Chat clean state fits unclipped with confirm dialog.
    {
      const { page } = await openDesk(openPage, baseUrl, { width: 1280, height: 720, oneChat: true });
      await page.getByTestId("shell-v2-cockpit-grid").waitFor();
      await page.getByTestId("shell-v2-mock-more-trigger").click();
      const moreMenu = page.getByTestId("shell-v2-mock-more-menu");
      await moreMenu.waitFor();
      assert.equal(await moreMenu.getByTestId("controller-overrides-note").count(), 0);
      assert.match(await moreMenu.getByTestId("controller-mode-note").innerText(), /Default: One Chat · no overrides/);
      await moreMenu.getByTestId("project-controller-flip-btn").click();
      const confirm = moreMenu.getByTestId("shell-v2-revert-confirm");
      await confirm.waitFor();
      const fit = await page.evaluate(() => {
        const menu = document.querySelector('[data-testid="shell-v2-mock-more-menu"]').getBoundingClientRect();
        const box = document.querySelector('[data-testid="shell-v2-revert-confirm"]').getBoundingClientRect();
        return { menuB: menu.bottom, confirmB: box.bottom, vh: window.innerHeight };
      });
      assert.ok(fit.confirmB <= fit.menuB + 1 && fit.confirmB <= fit.vh, `1280x720 confirm unclipped: ${JSON.stringify(fit)}`);
      await snap(page, "mode-desktop-1280-onechat-confirm.png");
    }

    // 4. Classic Project Overview (skin=off, 1440x900) shows note cleanly below switch.
    {
      const { page } = await openDesk(openPage, baseUrl, {
        width: 1440,
        height: 900,
        skin: "off",
        shell: "classic",
        laneOverrides: { "old-work": "classic" },
      });
      await page.getByTestId("boring-station-bar").getByRole("button", { name: "Projects", exact: true }).click();
      await page.locator("#station-projects-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
      const overview = page.getByTestId("boring-project-view");
      await overview.waitFor();
      assert.match(await overview.getByTestId("controller-overrides-note").innerText(), /1 lane override pinned Classic/);
      assert.match(await overview.getByTestId("controller-mode-note").innerText(), /Default: Classic/);
      assert.match(await overview.getByTestId("controller-mode-note").innerText(), /temporary specialist teams/);
      const ovFit = await page.evaluate(() => {
        const bar = document.querySelector(".boring-overview-bar").getBoundingClientRect();
        const btn = document.querySelector('[data-testid="project-controller-flip-btn"]').getBoundingClientRect();
        const note = document.querySelector('[data-testid="controller-mode-note"]').getBoundingClientRect();
        const dir = document.querySelector(".boring-direction-menu").getBoundingClientRect();
        return {
          noteBelowBtn: note.top >= btn.bottom - 1,
          insideBar: note.left >= bar.left - 1 && note.right <= bar.right + 1,
          noOverlapDir: note.right <= dir.left + 1 || note.top >= dir.bottom - 1,
          rects: { bar: [bar.left, bar.right], btn: [btn.bottom], note: [note.left, note.top, note.right, note.bottom], dir: [dir.left, dir.bottom] },
        };
      });
      assert.ok(ovFit.noteBelowBtn && ovFit.insideBar && ovFit.noOverlapDir, `overview layout: ${JSON.stringify(ovFit)}`);
      await snap(page, "mode-classic-overview-1440.png");
    }

    // 5. Phone narrow (320x800 and 390x844) drawer: fits horizontally with no clipping across flip.
    for (const [width, height] of [[320, 800], [390, 844]]) {
      const { page } = await openDesk(openPage, baseUrl, {
        width,
        height,
        laneOverrides: { "old-work": "classic", "ui-bois": "one-chat" },
      });
      await page.getByTestId("phone-more").click();
      const drawer = page.getByTestId("phone-drawer");
      await drawer.waitFor();
      const modeNote = drawer.getByTestId("controller-mode-note");
      await modeNote.waitFor();
      assert.match(await drawer.getByTestId("controller-overrides-note").innerText(), /1 lane override pinned Classic · 1 lane override on One Chat/);
      assert.match(await modeNote.innerText(), /Default: Classic/);
      assert.match(await modeNote.innerText(), /temporary specialist teams/);
      const fitClassic = await modeNote.evaluate(el => {
        const r = el.getBoundingClientRect();
        return { x: r.x, right: r.right, vw: window.innerWidth };
      });
      assert.ok(fitClassic.x >= 0 && fitClassic.right <= width + 0.5, `phone ${width} classic note overflows: ${JSON.stringify(fitClassic)}`);
      await snap(page, `mode-phone-${width}-classic-mixed.png`);

      await drawer.getByTestId("project-controller-flip-btn").click();
      await page.locator('[data-testid="phone-cockpit"][data-surface="overlord"]').waitFor();
      await page.getByTestId("phone-more").click();
      assert.equal(await drawer.getByTestId("controller-overrides-note").count(), 1);
      assert.equal(await drawer.getByTestId("controller-mode-note").count(), 1);
      assert.match(await drawer.getByTestId("controller-overrides-note").innerText(), /1 lane override kept Classic/);
      assert.match(await drawer.getByTestId("controller-mode-note").innerText(), /Default: One Chat · 1 lane override on One Chat/);
      const fitOneChat = await drawer.getByTestId("controller-mode-note").evaluate(el => {
        const r = el.getBoundingClientRect();
        return { x: r.x, right: r.right, vw: window.innerWidth };
      });
      assert.ok(fitOneChat.x >= 0 && fitOneChat.right <= width + 0.5, `phone ${width} onechat note overflows: ${JSON.stringify(fitOneChat)}`);
      await snap(page, `mode-phone-${width}-onechat-mixed.png`);
    }

    // 6. Read-only remains owner-only: no switch, no override note, no mode note.
    {
      const { page } = await openDesk(openPage, baseUrl, {
        width: 1440,
        height: 900,
        skin: "off",
        shell: "classic",
        readOnly: true,
        laneOverrides: { "old-work": "classic" },
      });
      await page.getByTestId("read-only-banner").waitFor();
      assert.equal(await page.getByTestId("project-controller-flip-btn").count(), 0);
      assert.equal(await page.getByTestId("controller-overrides-note").count(), 0);
      assert.equal(await page.getByTestId("controller-mode-note").count(), 0);
    }
  });
});
