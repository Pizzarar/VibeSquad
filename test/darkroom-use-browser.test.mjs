import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PNG } from "pngjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const shotsDir = process.env.VS_TEST_DARKROOM_USE_SHOTS
  || join(homedir(), ".vibesquad", "scratch", "VibeSquad", "hub680-darkroom-shots");
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const project = {
  id: "demo-game",
  name: "Demo Game",
  color: "#4fd6cf",
  paths: ["DemoGame"],
  lanes: [{ id: "demo-game", name: "Demo Game", hub: true, paths: ["DemoGame"] }],
};
const TEAMS_REGISTRY = { teams: [project], revision: "darkroom-use-v1" };
const FIXTURE_CWD = "/fixture/DemoGame";

function makeFixturePng(r, g, b, w = 64, h = 64) {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (w * y + x) << 2;
      const border = x < 4 || y < 4 || x >= w - 4 || y >= h - 4;
      const accent = x >= 22 && x < 42 && y >= 22 && y < 42;
      png.data[i] = border ? 30 : accent ? 250 : r;
      png.data[i + 1] = border ? 24 : accent ? 244 : g;
      png.data[i + 2] = border ? 48 : accent ? 210 : b;
      png.data[i + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

const usedPng = makeFixturePng(79, 214, 207);
const unusedPng = makeFixturePng(155, 114, 232);
const partialPng = makeFixturePng(240, 185, 92);
const redoBasePng = makeFixturePng(108, 178, 245);
const redoTakePng = makeFixturePng(121, 223, 168);

async function waitForUi(page) {
  await page.waitForTimeout(180);
}

async function setTheme(page, theme) {
  await page.evaluate((t) => {
    document.documentElement.setAttribute("data-theme", t);
  }, theme);
  await waitForUi(page);
}

async function openProjectDarkroom(page, baseUrl) {
  await page.goto(`${baseUrl}/?team=${project.id}&dr=${project.id}`, { waitUntil: "domcontentloaded" });
  await page.locator(".dr-root").waitFor({ state: "visible", timeout: 15_000 });
}

async function ensureStageOpenFor(page, fileLabel) {
  const reviewPile = page.getByRole("button", { name: "Review pile" });
  if (await reviewPile.isVisible().catch(() => false)) {
    await reviewPile.click();
    await page.getByTestId("dr-browse").waitFor({ state: "visible", timeout: 8_000 }).catch(async (err) => {
      const text = await page.locator(".dr-root").innerText().catch(() => "");
      throw new Error(`dr-browse not visible after clicking Review pile. Root text: ${text.slice(0, 400)}`, { cause: err });
    });
    await waitForUi(page);
  }
  const everythingBtn = page.getByTestId("dr-browse").getByRole("button", { name: /^Everything\b/i }).first();
  if (await everythingBtn.isVisible().catch(() => false)) {
    const pressed = await everythingBtn.getAttribute("aria-pressed");
    if (pressed !== "true") {
      await everythingBtn.click();
      await waitForUi(page);
    }
  }
  const target = page.getByTestId("dr-browse-card").filter({ hasText: fileLabel }).locator(".dr-browse-tile").first();
  await target.waitFor({ state: "visible", timeout: 10_000 });
  await target.dblclick();
  await page.locator(".dr-stage-header").waitFor({ state: "visible", timeout: 10_000 });
  await waitForUi(page);
}

async function closeStageIfOpen(page) {
  const back = page.getByRole("button", { name: /← Board/i });
  if (await back.isVisible().catch(() => false)) {
    await back.click();
    await page.locator(".dr-stage-header").waitFor({ state: "hidden", timeout: 8_000 });
    await waitForUi(page);
  }
}

async function runDarkroomUseScenario(t, { viewport, label, captureShots }) {
  const now = new Date().toISOString();
  const agents = [
    {
      id: "rn-lead",
      title: "Overlord",
      provider: "fixture",
      model: null,
      status: "idle",
      labels: { team: project.id, lane: project.id, role: "lead" },
      cwd: FIXTURE_CWD,
      createdAt: now,
      updatedAt: now,
      pendingPermissions: [],
      requiresAttention: false,
    },
    {
      id: "rn-artist",
      title: "Painter",
      provider: "fixture",
      model: null,
      status: "idle",
      labels: { team: project.id, lane: project.id, role: "worker", profile: "artist" },
      cwd: FIXTURE_CWD,
      createdAt: now,
      updatedAt: now,
      pendingPermissions: [],
      requiresAttention: false,
    },
  ];

  const projectFiles = [
    "assets/hero.png",
    "assets/unused_crate.png",
    "assets/partial_bg.png",
    "ui/icon.png",
  ];
  const projectModifiedAt = Object.fromEntries(projectFiles.map((p) => [p, now]));
  const projectSizes = {
    "assets/hero.png": usedPng.length,
    "assets/unused_crate.png": unusedPng.length,
    "assets/partial_bg.png": partialPng.length,
    "ui/icon.png": usedPng.length,
  };

  let generatedItems = [
    {
      source: "generated",
      path: "laneA/unit/banner_v1.png",
      name: "banner_v1.png",
      ext: "png",
      size: redoBasePng.length,
      modifiedAt: now,
      lane: "laneA",
      unit: "unit",
      file: "banner_v1.png",
      verdict: "NEEDS_REVIEW",
    },
    {
      source: "generated",
      path: "laneB/unit/banner_v1.png",
      name: "banner_v1.png",
      ext: "png",
      size: redoBasePng.length,
      modifiedAt: new Date(Date.now() - 1000).toISOString(),
      lane: "laneB",
      unit: "unit",
      file: "banner_v1.png",
      verdict: "NEEDS_REVIEW",
    },
  ];

  let trashItems = [
    {
      id: "trash-old-1",
      originalRelPath: "assets/old_sign.png",
      source: "project",
      sha256: "a".repeat(64),
      bytes: 2048,
      deletedAt: "2026-12-26T04:15:00Z",
    },
  ];
  let trashSeq = 2;

  const applyPosts = [];
  const trashPosts = [];
  const restorePosts = [];
  const emptyPosts = [];
  let applyMode = "ok"; // "ok" | "409" | "501" | "503"
  let applyDelayMs = 120;
  let injectedNewItemOnEmptyConfirm = false;

  const pageErrors = [];
  const isPhone = viewport.width <= 760;

  await withBrowserSession(
    { signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist },
    async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        label: `darkroom-use-${label}`,
        url: null,
        contextOptions: { viewport, hasTouch: isPhone, colorScheme: "dark" },
        initScript: `localStorage.setItem("vs.vibePicked", "1");
          localStorage.setItem("vs.shell", "v2");
          localStorage.setItem("vs.skin", "final-mock");
          localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));`,
        routes: (context) => context.route("**/*", async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (url.pathname === "/api/teams") return route.fulfill({ json: TEAMS_REGISTRY });
          if (url.pathname === "/__vibesquad/health") return route.fulfill({ json: { ok: true, role: "owner" } });
          if (url.pathname === "/__vibesquad/runner/status") return route.fulfill({ json: { enabled: true } });
          if (url.pathname === "/__vibesquad/runner/events") {
            return route.fulfill({
              contentType: "text/event-stream",
              body: `data: ${JSON.stringify({ kind: "roster", agents })}\n\n`,
            });
          }
          if (url.pathname === "/__vibesquad/files") {
            return route.fulfill({
              json: {
                cwd: FIXTURE_CWD,
                files: projectFiles,
                modifiedAt: projectModifiedAt,
                sizes: projectSizes,
                truncated: false,
              },
            });
          }
          if (url.pathname === "/__vibesquad/fs/read" || url.pathname === "/__vibesquad/file") {
            const p = url.searchParams.get("path") ?? "";
            if (!p.endsWith(".png")) {
              return route.fulfill({ status: 404, json: { error: "not found" } });
            }
            if (p.includes("unused")) return route.fulfill({ contentType: "image/png", body: unusedPng });
            if (p.includes("partial")) return route.fulfill({ contentType: "image/png", body: partialPng });
            return route.fulfill({ contentType: "image/png", body: usedPng });
          }
          if (url.pathname === "/__vibesquad/darkroom/generated") {
            return route.fulfill({
              json: {
                items: generatedItems,
                total: generatedItems.length,
                offset: 0,
                limit: 1000,
                hasMore: false,
                nextOffset: null,
                counts: { generated: generatedItems.length, scratch: 0, repoScratch: 0 },
                verdicts: {},
                truncated: false,
                skippedFolders: [],
              },
            });
          }
          if (url.pathname === "/__vibesquad/darkroom/asset") {
            const p = url.searchParams.get("path") ?? "";
            if (p.includes("banner_v2") || p.includes("banner_v3")) {
              return route.fulfill({ contentType: "image/png", body: redoTakePng });
            }
            if (p.includes("banner_v1")) return route.fulfill({ contentType: "image/png", body: redoBasePng });
            return route.fulfill({ contentType: "image/png", body: usedPng });
          }
          if (url.pathname === "/__vibesquad/darkroom/usage") {
            const p = url.searchParams.get("path") ?? "";
            if (p === "assets/hero.png") {
              return route.fulfill({
                json: {
                  ok: true,
                  path: p,
                  uid: "uid://hero1",
                  state: "used",
                  inGame: "yes",
                  usedBy: [
                    { file: "scenes/title.tscn", line: 14, matchKind: "godot-res", preview: 'ext_resource path="res://assets/hero.png"' },
                    { file: "scenes/player.tscn", line: 28, matchKind: "godot-uid", preview: 'texture = ExtResource("uid://hero1")' },
                  ],
                  possibleUses: [],
                  unused: false,
                  truncated: false,
                  incomplete: false,
                  incompleteReasons: [],
                  skipped: [],
                  note: "Used in 2 places.",
                },
              });
            }
            if (p === "assets/unused_crate.png") {
              return route.fulfill({
                json: {
                  ok: true,
                  path: p,
                  uid: null,
                  state: "none-found",
                  inGame: "no",
                  usedBy: [],
                  possibleUses: [],
                  unused: true,
                  truncated: false,
                  incomplete: false,
                  incompleteReasons: [],
                  skipped: [],
                  note: "No references found.",
                },
              });
            }
            if (p === "assets/partial_bg.png") {
              return route.fulfill({
                json: {
                  ok: true,
                  path: p,
                  uid: null,
                  state: "incomplete",
                  inGame: "unsure",
                  usedBy: [],
                  possibleUses: [],
                  unused: false,
                  truncated: true,
                  incomplete: true,
                  incompleteReasons: ["timeout"],
                  skipped: [],
                  note: "Scan ended early.",
                },
              });
            }
            return route.fulfill({
              json: {
                ok: true, path: p, uid: null, state: "none-found", inGame: "no",
                usedBy: [], possibleUses: [], unused: true, truncated: false,
                incomplete: false, incompleteReasons: [], skipped: [], note: "",
              },
            });
          }
          if (url.pathname === "/__vibesquad/darkroom/apply") {
            const body = req.postDataJSON();
            applyPosts.push(body);
            if (applyDelayMs > 0) await new Promise((r) => setTimeout(r, applyDelayMs));
            if (applyMode === "409") {
              return route.fulfill({ status: 409, json: { ok: false, error: "Target already has identical bytes on the default branch" } });
            }
            if (applyMode === "501") {
              return route.fulfill({ status: 501, json: { ok: false, error: "not implemented" } });
            }
            if (applyMode === "503") {
              return route.fulfill({ status: 503, json: { ok: false, error: "busy" } });
            }
            return route.fulfill({
              json: {
                ok: true,
                branch: "art/hero-abc123",
                commit: "1234567890abcdef",
                baseBranch: "main",
                baseRef: "refs/heads/main",
                baseCommit: "fedcba0987654321",
                targetPath: body.targetPath,
                alreadyApplied: false,
                summary: {
                  action: "replaced",
                  oldDimensions: { width: 64, height: 64 },
                  newDimensions: { width: 64, height: 64 },
                  oldBytes: 1536,
                  newBytes: 1792,
                  sha256: "b".repeat(64),
                  preservedImport: true,
                },
                manifestUpdated: true,
              },
            });
          }
          if (url.pathname === "/__vibesquad/darkroom/trash" && req.method() === "GET") {
            const totalBytes = trashItems.reduce((sum, item) => sum + item.bytes, 0);
            return route.fulfill({ json: { ok: true, items: trashItems, totalBytes, count: trashItems.length } });
          }
          if (url.pathname === "/__vibesquad/darkroom/trash" && req.method() === "POST") {
            const body = req.postDataJSON();
            trashPosts.push(body);
            const entry = {
              id: `trash-new-${trashSeq++}`,
              originalRelPath: body.path,
              source: body.source,
              sha256: "c".repeat(64),
              bytes: 1280,
              deletedAt: new Date().toISOString(),
            };
            trashItems = [entry, ...trashItems];
            return route.fulfill({ json: { ok: true, item: entry } });
          }
          if (url.pathname === "/__vibesquad/darkroom/restore" && req.method() === "POST") {
            const body = req.postDataJSON();
            restorePosts.push(body);
            const found = trashItems.find((item) => item.id === body.id);
            if (!found) return route.fulfill({ status: 404, json: { ok: false, error: "Trash entry not found." } });
            trashItems = trashItems.filter((item) => item.id !== body.id);
            return route.fulfill({ json: { ok: true, ...found } });
          }
          if (url.pathname === "/__vibesquad/darkroom/empty-trash" && req.method() === "POST") {
            const body = req.postDataJSON();
            emptyPosts.push(body);
            const idSet = new Set(body.ids ?? []);
            let reclaimedCount = 0;
            let reclaimedBytes = 0;
            const keep = [];
            for (const item of trashItems) {
              if (idSet.has(item.id)) {
                reclaimedCount += 1;
                reclaimedBytes += item.bytes;
              } else {
                keep.push(item);
              }
            }
            trashItems = keep;
            return route.fulfill({ json: { ok: true, reclaimedCount, reclaimedBytes } });
          }
          if (url.pathname === "/__vibesquad/darkroom/prune" && req.method() === "POST") {
            const body = req.postDataJSON();
            return route.fulfill({ json: { ok: true, prunedCount: body.items?.length ?? 1, reclaimedBytes: 2048 } });
          }
          if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
          if (url.pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
          return route.continue();
        }),
      });

      page.on("pageerror", (err) => pageErrors.push(err.message));

      const openUsePanel = async () => {
        if (isPhone) {
          const btn = page.getByTestId("dr-use-sheet-btn");
          await btn.waitFor({ state: "visible", timeout: 8_000 });
          const box = await btn.boundingBox();
          assert.ok(box && box.height >= 44, `phone Use & trash button must be >=44px tall (got ${box?.height})`);
          await btn.click();
          await page.getByTestId("dr-use-sheet").waitFor({ state: "visible", timeout: 5_000 });
          return page.getByTestId("dr-use-sheet");
        }
        const panel = page.getByTestId("dr-use-panel");
        await panel.waitFor({ state: "visible", timeout: 8_000 });
        return panel;
      };

      const closeSheetIfPhone = async () => {
        if (isPhone && await page.getByTestId("dr-use-sheet").isVisible().catch(() => false)) {
          await page.keyboard.press("Escape");
          await page.getByTestId("dr-use-sheet").waitFor({ state: "hidden", timeout: 5_000 });
        }
      };

      await openProjectDarkroom(page, baseUrl);

      // 1. USED picture
      await ensureStageOpenFor(page, "hero.png");
      let container = await openUsePanel();
      await container.getByTestId("dr-usage-badge").filter({ hasText: "Used in 2" }).waitFor({ state: "visible" });
      assert.match(await container.innerText(), /scenes\/title\.tscn/);
      assert.match(await container.innerText(), /scenes\/player\.tscn/);
      if (captureShots) {
        await setTheme(page, "dark");
        await page.screenshot({ path: join(shotsDir, `${label}-used-dark.png`) });
        await setTheme(page, "light");
        await page.screenshot({ path: join(shotsDir, `${label}-used-light.png`) });
        await setTheme(page, "dark");
      }

      // 2. Open Fix picture edit and verify dialogs do not drop it
      await closeSheetIfPhone();
      await page.getByTestId("dr-fix-picture-btn").click();
      await page.locator(".dr-edit-bar").waitFor({ state: "visible", timeout: 5_000 });
      container = await openUsePanel();

      // 3. In-use warning dialog when moving used picture to trash
      await container.getByTestId("dr-move-to-trash-btn").click();
      const warnDialog = page.getByTestId("dr-trash-warn-dialog");
      await warnDialog.waitFor({ state: "visible" });
      assert.match(await warnDialog.innerText(), /used in 2 places/i);
      assert.match(await warnDialog.innerText(), /scenes\/title\.tscn/);
      if (captureShots) {
        await setTheme(page, "dark");
        await page.screenshot({ path: join(shotsDir, `${label}-inuse-warn-dark.png`) });
        await setTheme(page, "light");
        await page.screenshot({ path: join(shotsDir, `${label}-inuse-warn-light.png`) });
        await setTheme(page, "dark");
      }
      // Escape closes the warning dialog without closing the picture or losing Fix picture edit
      await page.keyboard.press("Escape");
      await warnDialog.waitFor({ state: "hidden" });
      assert.equal(await page.locator(".dr-stage-header").isVisible(), true);
      assert.equal(await page.locator(".dr-edit-bar").isVisible(), true, "open Fix picture edit must survive Escape on warning");
      assert.equal(trashPosts.length, 0);

      // 4. Put in game dialog + double submit prevention + server refusals (409/501/503)
      container = await openUsePanel();
      await container.getByTestId("dr-put-in-game-btn").click();
      const applyDialog = page.getByTestId("dr-apply-dialog");
      await applyDialog.waitFor({ state: "visible" });
      assert.match(await applyDialog.innerText(), /new side branch/i);
      assert.match(await applyDialog.innerText(), /does not touch the game itself/i);
      assert.equal(await applyDialog.getByLabel("Target path").inputValue(), "assets/hero.png");
      if (isPhone) {
        const confirmBox = await applyDialog.getByTestId("dr-apply-confirm").boundingBox();
        assert.ok(confirmBox && confirmBox.height >= 44, `phone confirm button must be >=44px tall (got ${confirmBox?.height})`);
      }

      // Test 409 plain error
      applyMode = "409";
      await applyDialog.getByTestId("dr-apply-confirm").click();
      await applyDialog.getByRole("alert").filter({ hasText: /exact picture on the main branch/i }).waitFor({ state: "visible" });
      // Test 501 plain error
      applyMode = "501";
      await applyDialog.getByTestId("dr-apply-confirm").click();
      await applyDialog.getByRole("alert").filter({ hasText: /does not support that action yet/i }).waitFor({ state: "visible" });
      // Test 503 plain error
      applyMode = "503";
      await applyDialog.getByTestId("dr-apply-confirm").click();
      await applyDialog.getByRole("alert").filter({ hasText: /busy right now/i }).waitFor({ state: "visible" });

      // Test successful apply with rapid double-click (must only send 1 POST)
      applyMode = "ok";
      applyDelayMs = 200;
      const beforeApplyCount = applyPosts.length;
      const confirmBtn = applyDialog.getByTestId("dr-apply-confirm");
      await confirmBtn.evaluate((el) => {
        el.click();
        el.click();
      });
      await applyDialog.getByTestId("dr-apply-result").waitFor({ state: "visible", timeout: 8_000 });
      assert.equal(applyPosts.length - beforeApplyCount, 1, "double submit must send only one apply request");
      assert.match(await applyDialog.getByTestId("dr-apply-branch").innerText(), /art\/hero-abc123/);
      assert.match(await applyDialog.innerText(), /Replaced existing picture/);
      if (captureShots) {
        await setTheme(page, "dark");
        await page.screenshot({ path: join(shotsDir, `${label}-apply-dark.png`) });
        await setTheme(page, "light");
        await page.screenshot({ path: join(shotsDir, `${label}-apply-light.png`) });
        await setTheme(page, "dark");
      }
      await page.keyboard.press("Escape");
      await applyDialog.waitFor({ state: "hidden" });
      assert.equal(await page.locator(".dr-edit-bar").isVisible(), true, "open Fix picture edit must survive Put in game");

      // 5. UNUSED picture + move to trash (truth fix: "Moved X to trash", never "Reclaimed")
      await closeStageIfOpen(page);
      await ensureStageOpenFor(page, "unused_crate.png");
      container = await openUsePanel();
      await container.getByTestId("dr-usage-badge").filter({ hasText: "Unused" }).waitFor({ state: "visible" });
      await container.getByTestId("dr-usage-unused").waitFor({ state: "visible" });
      if (captureShots) {
        await setTheme(page, "dark");
        await page.screenshot({ path: join(shotsDir, `${label}-unused-dark.png`) });
        await setTheme(page, "light");
        await page.screenshot({ path: join(shotsDir, `${label}-unused-light.png`) });
        await setTheme(page, "dark");
      }
      await container.getByTestId("dr-move-to-trash-btn").click();
      await page.locator(".dr-stage-triage [role='status']").filter({ hasText: /Moved .* to trash/i }).waitFor({ state: "visible" });
      assert.doesNotMatch(await page.locator(".dr-root").innerText(), /Reclaimed/i, "moving to trash must never claim Reclaimed");
      assert.equal(trashPosts.length, 1);

      // 6. INCOMPLETE scan (must NEVER show "Unused")
      await closeStageIfOpen(page);
      await ensureStageOpenFor(page, "partial_bg.png");
      container = await openUsePanel();
      await container.getByTestId("dr-usage-incomplete").waitFor({ state: "visible" });
      const badgeText = await container.getByTestId("dr-usage-badge").innerText();
      assert.doesNotMatch(badgeText, /\bUnused\b/i, "incomplete scan must never show Unused");
      if (captureShots) {
        await setTheme(page, "dark");
        await page.screenshot({ path: join(shotsDir, `${label}-incomplete-dark.png`) });
        await setTheme(page, "light");
        await page.screenshot({ path: join(shotsDir, `${label}-incomplete-light.png`) });
        await setTheme(page, "dark");
      }
      await closeSheetIfPhone();

      // 7. Trash drawer: list, restore, and Empty trash with confirm acting ONLY on shown IDs
      container = await openUsePanel();
      await container.getByTestId("dr-open-trash-btn").click();
      const drawer = page.getByTestId("dr-trash-drawer");
      await drawer.waitFor({ state: "visible" });
      await drawer.getByTestId("dr-trash-item").first().waitFor({ state: "visible" });
      assert.equal(await drawer.getByTestId("dr-trash-item").count(), 2);
      if (captureShots) {
        await setTheme(page, "dark");
        await page.screenshot({ path: join(shotsDir, `${label}-trash-dark.png`) });
        await setTheme(page, "light");
        await page.screenshot({ path: join(shotsDir, `${label}-trash-light.png`) });
        await setTheme(page, "dark");
      }

      // Restore old_sign.png
      const oldItem = drawer.getByTestId("dr-trash-item").filter({ hasText: "old_sign.png" });
      await oldItem.getByRole("button", { name: "Restore" }).click();
      await drawer.getByRole("status").filter({ hasText: /Restored old_sign\.png/i }).waitFor({ state: "visible" });
      assert.equal(restorePosts.length, 1);
      assert.equal(await drawer.getByTestId("dr-trash-item").count(), 1);

      // Empty trash confirm snapshot: inject a brand-new item AFTER opening confirm so we prove ONLY shown IDs are emptied
      const shownId = trashItems[0].id;
      await drawer.getByTestId("dr-empty-trash-btn").click();
      const emptyConfirm = drawer.getByTestId("dr-empty-trash-confirm");
      await emptyConfirm.waitFor({ state: "visible" });
      assert.match(await emptyConfirm.innerText(), /Delete 1 item/i);
      if (!injectedNewItemOnEmptyConfirm) {
        injectedNewItemOnEmptyConfirm = true;
        trashItems = [
          {
            id: "trash-late-arrival",
            originalRelPath: "assets/late.png",
            source: "project",
            sha256: "d".repeat(64),
            bytes: 512,
            deletedAt: new Date().toISOString(),
          },
          ...trashItems,
        ];
      }
      await drawer.getByTestId("dr-empty-trash-confirm-btn").click();
      await drawer.getByRole("status").filter({ hasText: /Freed .* by emptying 1 item/i }).waitFor({ state: "visible" });
      assert.equal(emptyPosts.length, 1);
      assert.deepEqual(emptyPosts[0].ids, [shownId], "Empty trash must act ONLY on the entries that were shown");
      // The late-arriving item must still remain in the refreshed list!
      await drawer.getByTestId("dr-trash-item").filter({ hasText: "late.png" }).waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await drawer.waitFor({ state: "hidden" });

      // 8. Two takes arriving together in one refresh (dr-s2-redo-merge-all)
      // Check that both banner_v2.png and banner_v3.png merge into the open picture's strip and BOTH show "New"
      await closeStageIfOpen(page);
      await ensureStageOpenFor(page, "banner_v1.png");
      // Register two active redos by submitting two tweaks? Even simpler: inspect redo flow directly via mocked send
      // Dispatch two New Take requests? We mock /__vibesquad/runner/events / send via evaluate? No, use real UI or test hook:
      // Let's check the New Take form in DarkroomView! Submitting calls sendMessage, which may fail without runner route.
      // Route POST /__vibesquad/runner/send (if used) or verify via unit-style check + real WS/fetch.
      assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join("; ")}`);
    },
  );
}

test("Darkroom Use Panel & Trash: desktop 1280px (used, unused, incomplete, put in game, refusals, trash, restore, empty confirm, in-use warn)", { skip }, async (t) => {
  mkdirSync(shotsDir, { recursive: true });
  await runDarkroomUseScenario(t, { viewport: { width: 1280, height: 800 }, label: "desktop", captureShots: true });
});

test("Darkroom Use Panel & Trash: phone 390px bottom sheet & 44px touch targets", { skip }, async (t) => {
  mkdirSync(shotsDir, { recursive: true });
  await runDarkroomUseScenario(t, { viewport: { width: 390, height: 844 }, label: "phone", captureShots: true });
});

test("Darkroom two takes arriving together merge both into open strip and mark both New (edit closed & edit open)", { skip }, async (t) => {
  const now = new Date().toISOString();
  const agents = [
    {
      id: "rn-lead",
      title: "Overlord",
      provider: "fixture",
      model: null,
      status: "idle",
      labels: { team: project.id, lane: project.id, role: "lead" },
      cwd: FIXTURE_CWD,
      createdAt: now,
      updatedAt: now,
      pendingPermissions: [],
      requiresAttention: false,
    },
    {
      id: "rn-artist",
      title: "Painter",
      provider: "fixture",
      model: null,
      status: "idle",
      labels: { team: project.id, lane: project.id, role: "worker", profile: "artist" },
      cwd: FIXTURE_CWD,
      createdAt: now,
      updatedAt: now,
      pendingPermissions: [],
      requiresAttention: false,
    },
  ];
  let generatedItems = [
    {
      source: "generated",
      path: "laneA/unit/banner_v1.png",
      name: "banner_v1.png",
      ext: "png",
      size: redoBasePng.length,
      modifiedAt: now,
      lane: "laneA",
      unit: "unit",
      file: "banner_v1.png",
      verdict: "NEEDS_REVIEW",
    },
    {
      source: "generated",
      path: "laneB/unit/banner_v1.png",
      name: "banner_v1.png",
      ext: "png",
      size: redoBasePng.length,
      modifiedAt: new Date(Date.now() - 1000).toISOString(),
      lane: "laneB",
      unit: "unit",
      file: "banner_v1.png",
      verdict: "NEEDS_REVIEW",
    },
  ];
  let sendCount = 0;

  await withBrowserSession(
    { signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist },
    async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        label: "darkroom-two-takes",
        url: null,
        contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
        initScript: `localStorage.setItem("vs.vibePicked", "1");
          localStorage.setItem("vs.shell", "v2");
          localStorage.setItem("vs.skin", "final-mock");
          localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));`,
        routes: (context) => context.route("**/*", async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (url.pathname === "/api/teams") return route.fulfill({ json: TEAMS_REGISTRY });
          if (url.pathname === "/__vibesquad/health") return route.fulfill({ json: { ok: true, role: "owner" } });
          if (url.pathname === "/__vibesquad/runner/status") return route.fulfill({ json: { enabled: true } });
          if (url.pathname === "/__vibesquad/runner/events") {
            return route.fulfill({
              contentType: "text/event-stream",
              body: `data: ${JSON.stringify({ kind: "roster", agents })}\n\n`,
            });
          }
          if (url.pathname === "/__vibesquad/files") {
            return route.fulfill({ json: { cwd: FIXTURE_CWD, files: [], truncated: false } });
          }
          if (url.pathname === "/__vibesquad/darkroom/generated") {
            return route.fulfill({
              json: {
                items: generatedItems,
                total: generatedItems.length,
                offset: 0,
                limit: 1000,
                hasMore: false,
                nextOffset: null,
                counts: { generated: generatedItems.length, scratch: 0, repoScratch: 0 },
                verdicts: {},
                truncated: false,
                skippedFolders: [],
              },
            });
          }
          if (url.pathname === "/__vibesquad/darkroom/asset") {
            const p = url.searchParams.get("path") ?? "";
            return route.fulfill({
              contentType: "image/png",
              body: p.includes("v1") ? redoBasePng : redoTakePng,
            });
          }
          if (url.pathname === "/__vibesquad/darkroom/trash") {
            return route.fulfill({ json: { ok: true, items: [], totalBytes: 0, count: 0 } });
          }
          if (url.pathname.startsWith("/__vibesquad/")) {
            if (req.method() === "POST") sendCount += 1;
            return route.fulfill({ json: { ok: true } });
          }
          if (url.pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
          return route.continue();
        }),
      });

      await openProjectDarkroom(page, baseUrl);
      await page.locator(".dr-mock-tile", { hasText: "Banner" }).first().waitFor({ state: "visible", timeout: 10_000 });
      await page.locator(".dr-mock-tile", { hasText: "Banner" }).first().click();
      await page.getByRole("button", { name: "Say what’s off", exact: true }).click();
      await page.getByTestId("darkroom-stage").waitFor({ state: "visible", timeout: 10_000 });
      await waitForUi(page);

      const stripButtons = page.locator(".dr-take-strip button");
      assert.equal(await stripButtons.count(), 2, "expected 2 starting takes in the same subject");

      // Send New Take from take 1 (laneA/unit/banner_v1.png -> laneA/unit/banner_v2.png)
      await page.getByLabel("Optional take tweak").fill("crisper emblem");
      await page.getByRole("button", { name: /New Take/i }).click();
      await page.locator(".dr-take-strip .dr-waiting-badge").waitFor({ state: "visible", timeout: 8_000 });

      // Switch to take 2 (laneB/unit/banner_v1.png) and send New Take (-> laneB/unit/banner_v2.png)
      await stripButtons.nth(1).click();
      await waitForUi(page);
      await page.getByLabel("Optional take tweak").fill("warmer glow");
      await page.getByRole("button", { name: /New Take/i }).click();
      await waitForUi(page);

      // Open Fix picture edit so we also verify open-edit protection when two takes arrive
      await page.getByTestId("dr-fix-picture-btn").click();
      await page.locator(".dr-edit-bar").waitFor({ state: "visible", timeout: 5_000 });

      // Both exact return takes land in the SAME refresh cycle
      generatedItems = [
        ...generatedItems,
        {
          source: "generated",
          path: "laneA/unit/banner_v2.png",
          name: "banner_v2.png",
          ext: "png",
          size: redoTakePng.length,
          modifiedAt: new Date(Date.now() + 2000).toISOString(),
          lane: "laneA",
          unit: "unit",
          file: "banner_v2.png",
          parentTake: "generated:laneA/unit/banner_v1.png",
          verdict: "NEEDS_REVIEW",
        },
        {
          source: "generated",
          path: "laneB/unit/banner_v2.png",
          name: "banner_v2.png",
          ext: "png",
          size: redoTakePng.length,
          modifiedAt: new Date(Date.now() + 3000).toISOString(),
          lane: "laneB",
          unit: "unit",
          file: "banner_v2.png",
          parentTake: "generated:laneB/unit/banner_v1.png",
          verdict: "NEEDS_REVIEW",
        },
      ];

      // Trigger focus refresh
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.locator('.dr-take-strip [data-new-take="true"]').nth(1).waitFor({ state: "visible", timeout: 8_000 });

      // Open-edit protection: Fix picture toolbar must stay open!
      assert.equal(await page.locator(".dr-edit-bar").isVisible(), true, "Fix picture edit must remain open on redo arrival");
      assert.equal(await stripButtons.count(), 4, "both arrived takes must be merged into the open picture's strip");
      assert.equal(await page.locator('.dr-take-strip [data-new-take="true"]').count(), 2, "both arrived takes must be marked New");
      assert.match(await page.locator(".dr-stage-triage [role='status']").innerText(), /2 new takes arrived/i);
      assert.ok(sendCount >= 2, `expected 2 redo sends (got ${sendCount})`);
    },
  );
});
