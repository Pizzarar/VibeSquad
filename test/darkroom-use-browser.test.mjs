import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { PNG } from "pngjs";
import { handleDarkroomTrash } from "../server/darkroom-trash.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const shotsDir = process.env.VS_TEST_DARKROOM_USE_SHOTS
  || join(homedir(), ".vibesquad", "scratch", "VibeSquad", "hub687-darkroom-shots");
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
  let trashMode = "ok"; // "ok" | "eacces"
  let trashGetFail = false;
  let failFilesRefresh = false;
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
            if (failFilesRefresh) {
              return route.fulfill({ status: 500, json: { error: "files unavailable" } });
            }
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
                    { file: "scenes/levels/world_one/very/deep/nested/final_room.tscn", line: 14, matchKind: "godot-res", preview: 'ext_resource path="res://assets/hero.png"' },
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
                  skipped: ["node_modules", ".godot"],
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
            if (trashGetFail) return route.fulfill({ status: 500, json: { ok: false, error: "trash list unavailable" } });
            const totalBytes = trashItems.reduce((sum, item) => sum + item.bytes, 0);
            return route.fulfill({ json: { ok: true, items: trashItems, totalBytes, count: trashItems.length } });
          }
          if (url.pathname === "/__vibesquad/darkroom/trash" && req.method() === "POST") {
            const body = req.postDataJSON();
            trashPosts.push(body);
            if (trashMode === "eacces") {
              return route.fulfill({
                status: 500,
                json: { ok: false, error: "EACCES: permission denied, rename '/home/user/game/assets/x.png' -> '.trash/abc'" },
              });
            }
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
            return route.fulfill({ json: { ok: true, prunedCount: body.items?.length ?? 1, trashedBytes: 2048 } });
          }
          if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
          if (url.pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
          return route.continue();
        }),
      });

      page.on("pageerror", (err) => pageErrors.push(err.message));

      const assertOnScreen = async (locator, desc) => {
        const box = await locator.boundingBox();
        assert.ok(box && box.width > 0 && box.height > 0, `${desc} must be visible with non-zero box`);
        assert.ok(
          box.x >= -1 && box.y >= -1 && box.x + box.width <= viewport.width + 1 && box.y + box.height <= viewport.height + 1,
          `${desc} must fit on screen ${viewport.width}x${viewport.height} (got x=${box.x.toFixed(1)}, y=${box.y.toFixed(1)}, w=${box.width.toFixed(1)}, h=${box.height.toFixed(1)})`,
        );
        return box;
      };

      const getUseContainer = async () => {
        if (isPhone) {
          const bar = page.getByTestId("dr-use-mobile-bar");
          await bar.waitFor({ state: "visible", timeout: 8_000 });
          return bar;
        }
        const panel = page.getByTestId("dr-use-panel");
        await panel.waitFor({ state: "visible", timeout: 8_000 });
        return panel;
      };

      const openUseDetailsIfPhone = async () => {
        if (!isPhone) return page.getByTestId("dr-use-panel");
        const bar = page.getByTestId("dr-use-mobile-bar");
        await bar.waitFor({ state: "visible", timeout: 8_000 });
        const toggle = bar.getByTestId("dr-use-sheet-btn");
        if (await toggle.isVisible().catch(() => false)) {
          const expanded = await toggle.getAttribute("aria-expanded");
          if (expanded !== "true") {
            const box = await toggle.boundingBox();
            assert.ok(box && box.height >= 44, `phone details toggle must be >=44px tall (got ${box?.height})`);
            await toggle.click();
          }
          await bar.getByTestId("dr-use-sheet").waitFor({ state: "visible", timeout: 5_000 });
          return bar.getByTestId("dr-use-sheet");
        }
        return bar;
      };

      const closeDetailsIfPhone = async () => {
        if (!isPhone) return;
        const bar = page.getByTestId("dr-use-mobile-bar");
        const toggle = bar.getByTestId("dr-use-sheet-btn");
        if (await toggle.isVisible().catch(() => false) && await toggle.getAttribute("aria-expanded") === "true") {
          await toggle.click();
          await bar.getByTestId("dr-use-sheet").waitFor({ state: "hidden", timeout: 5_000 });
        }
      };

      await openProjectDarkroom(page, baseUrl);

      // 0. Item 2: Board Trash button reachable on Views screen at both 1280 and 390 without sideways scroll
      const boardTrashBtn = page.getByTestId("dr-board-trash-btn");
      await boardTrashBtn.waitFor({ state: "visible", timeout: 10_000 });
      await assertOnScreen(boardTrashBtn, "board Trash button on Views screen");
      if (isPhone) {
        const vbBox = await boardTrashBtn.boundingBox();
        assert.ok(vbBox && vbBox.height >= 44, `phone board Trash button must be >=44px tall (got ${vbBox?.height})`);
      }
      if (captureShots) {
        await setTheme(page, "dark");
        await page.screenshot({ path: join(shotsDir, `${label}-board-trash-dark.png`) });
        await setTheme(page, "light");
        await page.screenshot({ path: join(shotsDir, `${label}-board-trash-light.png`) });
        await setTheme(page, "dark");
      }

      // 1. USED picture + compact phone dock (Item 3) + middle-truncated path & details toggle (Item 5)
      await ensureStageOpenFor(page, "hero.png");
      let container = await getUseContainer();
      const badgeLocator = isPhone ? container.getByTestId("dr-mobile-usage-badge") : container.getByTestId("dr-usage-badge");
      await badgeLocator.filter({ hasText: "Used in 2" }).waitFor({ state: "visible" });
      if (isPhone) {
        // Verify compact row shows badge + all 3 action buttons at >=44px height on screen without opening sheet!
        await assertOnScreen(badgeLocator, "phone compact badge");
        for (const tid of ["dr-put-in-game-btn", "dr-move-to-trash-btn", "dr-open-trash-btn"]) {
          const box = await assertOnScreen(container.getByTestId(tid), `phone compact ${tid}`);
          assert.ok(box.height >= 44, `phone compact ${tid} must be >=44px tall (got ${box.height})`);
        }
        assert.equal(await container.getByTestId("dr-use-sheet").count(), 0, "Used in list must start collapsed behind toggle on phone");
        const stageBox = await page.locator(".dr-stage").boundingBox();
        assert.ok(stageBox && stageBox.height >= 200, `picture stage must stay prominently visible on phone (got ${stageBox?.height})`);
      }
      if (captureShots) {
        await setTheme(page, "dark");
        await page.screenshot({ path: join(shotsDir, `${label}-compact-dark.png`) });
        await setTheme(page, "light");
        await page.screenshot({ path: join(shotsDir, `${label}-compact-light.png`) });
        await setTheme(page, "dark");
      }

      const detailsContainer = await openUseDetailsIfPhone();
      const listText = await detailsContainer.innerText();
      assert.match(listText, /final_room\.tscn\s*:14/, "filename and line must stay visible after middle truncation");
      assert.match(listText, /player\.tscn\s*:28/);
      // Code snippet, Res path, UID must be hidden behind toggle by default
      assert.equal(await detailsContainer.getByTestId("dr-usage-kind").count(), 0, "match kind pills must be hidden behind toggle");
      assert.equal(await detailsContainer.getByTestId("dr-usage-snippet").count(), 0, "code snippets must be hidden behind toggle");
      // Verify full path is in title attribute
      const longTitle = await detailsContainer.locator(".dr-use-path").first().getAttribute("title");
      assert.equal(longTitle, "scenes/levels/world_one/very/deep/nested/final_room.tscn:14");
      // Toggle details open and verify Res path / UID / code preview appear
      await detailsContainer.getByTestId("dr-usage-details-toggle").click();
      await detailsContainer.getByTestId("dr-usage-kind").first().waitFor({ state: "visible" });
      assert.match(await detailsContainer.innerText(), /Res path/);
      assert.match(await detailsContainer.innerText(), /UID/);
      assert.match(await detailsContainer.innerText(), /ext_resource/);
      if (isPhone) {
        // Verify picture is NOT covered by a blocking backdrop while details are open!
        const hitStage = await page.evaluate(() => {
          const el = document.querySelector(".dr-stage");
          if (!el) return false;
          const r = el.getBoundingClientRect();
          const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return Boolean(top && (el.contains(top) || top.closest(".dr-preview")));
        });
        assert.equal(hitStage, true, "picture must remain uncovered and interactive with phone details open");
      }

      // 2. Open Fix picture edit and verify picture & crop handles remain usable (Item 3)
      await closeDetailsIfPhone();
      await page.getByTestId("dr-fix-picture-btn").click();
      await page.locator(".dr-edit-bar").waitFor({ state: "visible", timeout: 5_000 });
      await waitForUi(page);
      const fixStageBox = await page.locator(".dr-stage").boundingBox();
      assert.ok(fixStageBox && fixStageBox.height >= (isPhone ? 150 : 250), `picture must remain usable with Fix picture open (got ${fixStageBox?.height})`);
      if (isPhone) {
        const hitFixStage = await page.evaluate(() => {
          const el = document.querySelector(".dr-stage");
          if (!el) return false;
          const r = el.getBoundingClientRect();
          const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return Boolean(top && (el.contains(top) || top.closest(".dr-preview")));
        });
        assert.equal(hitFixStage, true, "picture & crop handles must remain interactive with Fix picture open on phone");
      }
      if (captureShots) {
        await setTheme(page, "dark");
        await page.screenshot({ path: join(shotsDir, `${label}-fix-open-dark.png`) });
        await setTheme(page, "light");
        await page.screenshot({ path: join(shotsDir, `${label}-fix-open-light.png`) });
        await setTheme(page, "dark");
      }

      // 3. In-use warning dialog when moving used picture to trash + failed trash stays INSIDE warn dialog (Item 1 & Item 4)
      container = await getUseContainer();
      await container.getByTestId("dr-move-to-trash-btn").click();
      const warnDialog = page.getByTestId("dr-trash-warn-dialog");
      await warnDialog.waitFor({ state: "visible" });
      assert.match(await warnDialog.innerText(), /used in 2 places/i);
      assert.match(await warnDialog.innerText(), /final_room\.tscn\s*:14/);
      assert.match(await warnDialog.getByTestId("dr-usage-runtime-note").innerText(), /names built while the game runs/i);
      trashMode = "eacces";
      trashGetFail = true;
      await warnDialog.getByTestId("dr-trash-warn-confirm").click();
      const warnErr = warnDialog.getByTestId("dr-trash-warn-error");
      await warnErr.waitFor({ state: "visible" });
      assert.match(await warnErr.innerText(), /Could not confirm whether this picture moved to trash\./);
      assert.doesNotMatch(await warnErr.innerText(), /still where it was/i, "5xx must never claim the picture is still where it was");
      assert.doesNotMatch(await warnErr.innerText(), /EACCES|rename/i, "raw system error must stay collapsed under Details");
      assert.doesNotMatch(await warnErr.innerText(), /Check your selection/i);
      assert.equal(await page.locator(".dr-stage-triage [role='alert']").count(), 0, "trash failure must NOT appear in top toolbar");
      await warnErr.locator("summary", { hasText: "Details" }).click();
      assert.match(await warnErr.innerText(), /EACCES/);
      // Now allow GET /trash to succeed -> red alert is replaced with "Still in the folder." and "Try again"
      trashGetFail = false;
      await warnDialog.getByTestId("dr-trash-warn-confirm").click();
      await warnDialog.getByTestId("dr-trash-warn-checked").filter({ hasText: "Still in the folder." }).waitFor({ state: "visible" });
      assert.equal(await warnDialog.getByTestId("dr-trash-warn-error").count(), 0, "red alert must be replaced after checked refresh");
      assert.equal(await warnDialog.getByTestId("dr-trash-warn-confirm").innerText(), "Try again");
      trashMode = "ok";
      trashPosts.length = 0;

      // Escape closes the warning dialog without closing the picture or losing Fix picture edit
      await page.keyboard.press("Escape");
      await warnDialog.waitFor({ state: "hidden" });
      assert.equal(await page.locator(".dr-stage-header").isVisible(), true);
      assert.equal(await page.locator(".dr-edit-bar").isVisible(), true, "open Fix picture edit must survive Escape on warning");

      // 4. Put in game dialog + replace warning (Item 8) + path error wording (Item 6) + close/reopen mid-save lock (Item 8) + server refusals
      container = await getUseContainer();
      await container.getByTestId("dr-put-in-game-btn").click();
      const applyDialog = page.getByTestId("dr-apply-dialog");
      await applyDialog.waitFor({ state: "visible" });
      assert.match(await applyDialog.innerText(), /new side branch/i);
      assert.match(await applyDialog.innerText(), /does not touch the game itself/i);
      assert.equal(await applyDialog.getByLabel("Target path").inputValue(), "assets/hero.png");
      // Item 8: replace warning when target already holds a picture
      await applyDialog.getByTestId("dr-apply-replace-warn").filter({ hasText: "This replaces the picture already there" }).waitFor({ state: "visible" });
      // Item 6: exact disallowed path wording
      await applyDialog.getByLabel("Target path").fill("../../etc/passwd");
      await applyDialog.getByTestId("dr-apply-hint").filter({ hasText: "That path isn't allowed. Use a folder and file name, like assets/hero.png." }).waitFor({ state: "visible" });
      await applyDialog.getByLabel("Target path").fill("assets/hero.png");
      if (isPhone) {
        const confirmBox = await applyDialog.getByTestId("dr-apply-confirm").boundingBox();
        assert.ok(confirmBox && confirmBox.height >= 44, `phone confirm button must be >=44px tall (got ${confirmBox?.height})`);
      }

      // Test 409/501/503 plain errors
      applyMode = "409";
      await applyDialog.getByTestId("dr-apply-confirm").click();
      await applyDialog.getByRole("alert").filter({ hasText: /exact picture on the main branch/i }).waitFor({ state: "visible" });
      applyMode = "501";
      await applyDialog.getByTestId("dr-apply-confirm").click();
      await applyDialog.getByRole("alert").filter({ hasText: /does not support that action yet/i }).waitFor({ state: "visible" });
      applyMode = "503";
      await applyDialog.getByTestId("dr-apply-confirm").click();
      await applyDialog.getByRole("alert").filter({ hasText: /busy right now/i }).waitFor({ state: "visible" });

      // Test closing and reopening mid-save prevents a second apply AND finished result still reaches the owner!
      applyMode = "ok";
      applyDelayMs = 450;
      const beforeApplyCount = applyPosts.length;
      await applyDialog.getByTestId("dr-apply-confirm").click();
      await applyDialog.getByTestId("dr-apply-saving").waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await applyDialog.waitFor({ state: "hidden" });
      // Reopen mid-save — confirm button must stay disabled (no second apply possible!)
      await container.getByTestId("dr-put-in-game-btn").click();
      await applyDialog.waitFor({ state: "visible" });
      assert.equal(await applyDialog.getByTestId("dr-apply-confirm").isDisabled(), true, "reopening mid-save must not allow a second apply");
      await applyDialog.getByTestId("dr-apply-result").waitFor({ state: "visible", timeout: 8_000 });
      assert.equal(applyPosts.length - beforeApplyCount, 1, "closing and reopening mid-save must send only one apply request");
      assert.match(await applyDialog.getByTestId("dr-apply-branch").innerText(), /art\/hero-abc123/);
      assert.match(await applyDialog.innerText(), /Replaced existing picture/);
      await applyDialog.getByRole("button", { name: "Done" }).click();
      await applyDialog.waitFor({ state: "hidden" });
      assert.equal(await page.locator(".dr-edit-bar").isVisible(), true, "open Fix picture edit must survive Put in game");

      // 5. UNUSED picture (Item 7: runtime names + skipped folders) + failed trash inline (Item 1 & Item 4) + move to trash with refresh failing (Item 1) + Undo!
      await closeStageIfOpen(page);
      await ensureStageOpenFor(page, "unused_crate.png");
      container = await getUseContainer();
      const unusedBadge = isPhone ? container.getByTestId("dr-mobile-usage-badge") : container.getByTestId("dr-usage-badge");
      await unusedBadge.filter({ hasText: "Unused" }).waitFor({ state: "visible" });
      const unusedDetails = await openUseDetailsIfPhone();
      const unusedText = await unusedDetails.getByTestId("dr-usage-unused").innerText();
      assert.match(unusedText, /name built while the game runs/i, "Unused text must mention runtime-built names");
      assert.match(unusedText, /node_modules/, "Unused text must mention skipped folders");
      assert.match(unusedText, /\.godot/);
      await closeDetailsIfPhone();

      // Failed trash inline inside panel/bar (NOT top toolbar): 500 must say unconfirmed when Trash can't be checked,
      // then replace the red alert with "Still in the folder." + "Try again" once Trash refresh succeeds.
      trashMode = "eacces";
      trashGetFail = true;
      await container.getByTestId("dr-move-to-trash-btn").click();
      const inlineTrashErr = isPhone ? container.getByTestId("dr-mobile-trash-error") : container.getByTestId("dr-trash-error");
      await inlineTrashErr.waitFor({ state: "visible" });
      assert.match(await inlineTrashErr.innerText(), /Could not confirm whether this picture moved to trash\./);
      assert.doesNotMatch(await inlineTrashErr.innerText(), /still where it was/i, "5xx must never claim the picture is still where it was");
      assert.doesNotMatch(await inlineTrashErr.innerText(), /EACCES|rename/i);
      assert.equal(await page.locator(".dr-stage-triage [role='alert']").count(), 0, "trash failure must NOT appear in top toolbar");
      await assertOnScreen(inlineTrashErr, "inline trash failure alert");
      if (captureShots) {
        await setTheme(page, "dark");
        await page.screenshot({ path: join(shotsDir, `${label}-trash-fail-dark.png`) });
        await setTheme(page, "light");
        await page.screenshot({ path: join(shotsDir, `${label}-trash-fail-light.png`) });
        await setTheme(page, "dark");
      }
      trashGetFail = false;
      await container.getByTestId("dr-move-to-trash-btn").click();
      await container.getByTestId("dr-trash-checked").filter({ hasText: "Still in the folder." }).waitFor({ state: "visible" });
      assert.equal(await inlineTrashErr.count(), 0, "red alert must be replaced after checked refresh");
      assert.equal(await container.getByTestId("dr-trash-checked").getByRole("button", { name: "Try again" }).isVisible(), true);

      // Now succeed at Move to trash on a PROJECT file even while /__vibesquad/files refresh fails!
      trashMode = "ok";
      failFilesRefresh = true;
      trashPosts.length = 0;
      await container.getByTestId("dr-move-to-trash-btn").click();
      const movedBanner = container.getByTestId("dr-trash-moved-banner");
      await movedBanner.waitFor({ state: "visible" });
      assert.match(await movedBanner.innerText(), /Moved unused_crate\.png to trash\./);
      assert.equal(await page.locator(".dr-stage-triage").getByText(/Moved unused_crate\.png to trash\./).count(), 0, "trash moved message must not duplicate in stage header");
      assert.doesNotMatch(await page.locator(".dr-root").innerText(), /Reclaimed/i, "moving to trash must never claim Reclaimed");
      // Must be on screen at 390px WITHOUT scrolling!
      await assertOnScreen(movedBanner, "after-trash banner");
      await assertOnScreen(movedBanner.getByTestId("dr-trash-undo-btn"), "after-trash Undo button");
      // Panel must become "In trash" with Restore, and Put in game + Move to trash must be GONE!
      await badgeLocator.filter({ hasText: "In trash" }).waitFor({ state: "visible" });
      assert.equal(await container.getByTestId("dr-trash-restore-btn").isVisible(), true);
      assert.equal(await container.getByTestId("dr-put-in-game-btn").count(), 0, "Put in game must be gone once trashed");
      assert.equal(await container.getByTestId("dr-move-to-trash-btn").count(), 0, "Move to trash must be gone once trashed");
      assert.equal(trashPosts.length, 1);
      if (captureShots) {
        await setTheme(page, "dark");
        await page.screenshot({ path: join(shotsDir, `${label}-after-trash-dark.png`) });
        await setTheme(page, "light");
        await page.screenshot({ path: join(shotsDir, `${label}-after-trash-light.png`) });
        await setTheme(page, "dark");
      }

      // Undo restores it directly and brings the normal panel back!
      failFilesRefresh = false;
      await movedBanner.getByTestId("dr-trash-undo-btn").click();
      await container.getByTestId("dr-put-in-game-btn").waitFor({ state: "visible", timeout: 8_000 });
      assert.equal(await container.getByTestId("dr-move-to-trash-btn").isVisible(), true);
      assert.equal(restorePosts.length, 1);
      // Move to trash again so the Trash drawer test still sees 2 items
      await container.getByTestId("dr-move-to-trash-btn").click();
      await container.getByTestId("dr-trash-moved-banner").waitFor({ state: "visible" });

      // 6. INCOMPLETE scan (must NEVER show "Unused")
      await closeStageIfOpen(page);
      await ensureStageOpenFor(page, "partial_bg.png");
      container = await getUseContainer();
      const partialDetails = await openUseDetailsIfPhone();
      await partialDetails.getByTestId("dr-usage-incomplete").waitFor({ state: "visible" });
      const badgeText = await (isPhone ? container.getByTestId("dr-mobile-usage-badge") : container.getByTestId("dr-usage-badge")).innerText();
      assert.doesNotMatch(badgeText, /\bUnused\b/i, "incomplete scan must never show Unused");
      await closeDetailsIfPhone();

      // 7. Trash drawer: list, restore, and Empty trash with confirm acting ONLY on shown IDs
      container = await getUseContainer();
      await container.getByTestId("dr-open-trash-btn").click();
      const drawer = page.getByTestId("dr-trash-drawer");
      await drawer.waitFor({ state: "visible" });
      await drawer.getByTestId("dr-trash-item").first().waitFor({ state: "visible" });
      assert.equal(await drawer.getByTestId("dr-trash-item").count(), 2);

      // Restore old_sign.png
      const oldItem = drawer.getByTestId("dr-trash-item").filter({ hasText: "old_sign.png" });
      await oldItem.getByRole("button", { name: "Restore" }).click();
      await drawer.getByRole("status").filter({ hasText: /Restored old_sign\.png/i }).waitFor({ state: "visible" });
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
      await drawer.getByTestId("dr-trash-item").filter({ hasText: "late.png" }).waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await drawer.waitFor({ state: "hidden" });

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

test("Darkroom Trash drawer ignores late trash list from previous project", { skip }, async (t) => {
  const now = new Date().toISOString();
  const projectA = {
    id: "proj-a",
    name: "Project A",
    color: "#4fd6cf",
    paths: ["ProjA"],
    lanes: [{ id: "proj-a", name: "Project A", hub: true, paths: ["ProjA"] }],
  };
  const projectB = {
    id: "proj-b",
    name: "Project B",
    color: "#9b72e8",
    paths: ["ProjB"],
    lanes: [{ id: "proj-b", name: "Project B", hub: true, paths: ["ProjB"] }],
  };
  let releaseLateA;
  const lateAPromise = new Promise((resolve) => { releaseLateA = resolve; });
  let aTrashHits = 0;

  await withBrowserSession(
    { signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist },
    async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        label: "darkroom-trash-race",
        url: null,
        contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
        initScript: `localStorage.setItem("vs.vibePicked", "1");
          localStorage.setItem("vs.shell", "v2");
          localStorage.setItem("vs.skin", "final-mock");
          localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));`,
        routes: (context) => context.route("**/*", async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (url.pathname === "/api/teams") return route.fulfill({ json: { teams: [projectA, projectB], revision: "r1" } });
          if (url.pathname === "/__vibesquad/health") return route.fulfill({ json: { ok: true, role: "owner" } });
          if (url.pathname === "/__vibesquad/runner/status") return route.fulfill({ json: { enabled: true } });
          if (url.pathname === "/__vibesquad/runner/events") {
            return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ kind: "roster", agents: [] })}\n\n` });
          }
          if (url.pathname === "/__vibesquad/files") {
            const p = url.searchParams.get("project") ?? "";
            return route.fulfill({
              json: {
                cwd: p === "proj-a" ? "/fixture/ProjA" : "/fixture/ProjB",
                files: ["assets/pic.png"],
                modifiedAt: { "assets/pic.png": now },
                sizes: { "assets/pic.png": usedPng.length },
                truncated: false,
              },
            });
          }
          if (url.pathname === "/__vibesquad/darkroom/generated") {
            return route.fulfill({
              json: { items: [], total: 0, offset: 0, limit: 1000, hasMore: false, nextOffset: null, counts: { generated: 0, scratch: 0, repoScratch: 0 }, verdicts: {}, truncated: false, skippedFolders: [] },
            });
          }
          if (url.pathname === "/__vibesquad/darkroom/trash" && req.method() === "GET") {
            const p = url.searchParams.get("project") ?? "";
            if (p === "proj-a") {
              aTrashHits += 1;
              if (aTrashHits >= 2) await lateAPromise;
              return route.fulfill({
                json: {
                  ok: true,
                  items: [{ id: "a-stale-1", originalRelPath: "assets/stale_from_a.png", source: "project", sha256: "a".repeat(64), bytes: 1024, deletedAt: now }],
                  totalBytes: 1024,
                  count: 1,
                },
              });
            }
            return route.fulfill({
              json: {
                ok: true,
                items: [{ id: "b-fresh-1", originalRelPath: "assets/fresh_from_b.png", source: "project", sha256: "b".repeat(64), bytes: 2048, deletedAt: now }],
                totalBytes: 2048,
                count: 1,
              },
            });
          }
          if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
          if (url.pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
          return route.continue();
        }),
      });

      await page.goto(`${baseUrl}/?team=proj-a&dr=proj-a`, { waitUntil: "domcontentloaded" });
      await page.locator(".dr-root").waitFor({ state: "visible", timeout: 15_000 });
      await page.getByTestId("dr-board-trash-btn").click();
      await page.getByTestId("dr-trash-drawer").waitFor({ state: "visible" });
      await page.getByRole("button", { name: "Refresh" }).click();
      await waitForUi(page);

      // Switch to Project B while Project A's trash response is still in flight
      await page.goto(`${baseUrl}/?team=proj-b&dr=proj-b`, { waitUntil: "domcontentloaded" });
      await page.locator(".dr-root").waitFor({ state: "visible", timeout: 15_000 });
      await page.getByTestId("dr-board-trash-btn").click();
      await page.getByTestId("dr-trash-drawer").getByTestId("dr-trash-item").filter({ hasText: "fresh_from_b.png" }).waitFor({ state: "visible" });

      // Release Project A's late response and confirm Project B's list is NOT overwritten
      releaseLateA();
      await waitForUi(page);
      const drawerText = await page.getByTestId("dr-trash-drawer").innerText();
      assert.match(drawerText, /fresh_from_b\.png/);
      assert.doesNotMatch(drawerText, /stale_from_a\.png/);
    },
  );
});

test("Darkroom real trash server round trip: Move to trash, Undo, Move to trash, Restore from drawer", { skip }, async (t) => {
  const baseTmp = join(process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp", "hub687"), `real-trash-${Date.now()}`);
  const vsHome = join(baseTmp, "vs-home");
  const projRoot = join(baseTmp, "DemoGame");
  const assetsDir = join(projRoot, "assets");
  const cratePath = join(assetsDir, "unused_crate.png");
  mkdirSync(assetsDir, { recursive: true });
  mkdirSync(vsHome, { recursive: true });
  writeFileSync(cratePath, unusedPng);

  const now = new Date().toISOString();
  const realProj = {
    id: "demo-game",
    name: "Demo Game",
    color: "#4fd6cf",
    paths: [projRoot],
    lanes: [{ id: "demo-game", name: "Demo Game", hub: true, paths: [projRoot] }],
  };

  async function callRealTrash(reqUrl, method, bodyObj) {
    let status = 200;
    let payload = null;
    const headers = {};
    const req = { url: reqUrl, method };
    const isThumb = reqUrl.startsWith("/__vibesquad/darkroom/trash-thumb");
    const res = isThumb
      ? Object.assign(new PassThrough(), {
          statusCode: 200,
          setHeader(k, v) { headers[k.toLowerCase()] = v; },
        })
      : {};
    const sendJson = (_r, s, p) => { status = s; payload = p; };
    const readBody = async () => bodyObj;
    const chunks = [];
    if (isThumb) res.on("data", (c) => chunks.push(c));
    await handleDarkroomTrash(req, res, [projRoot], sendJson, readBody, true, { vibesquadHome: vsHome });
    if (isThumb && payload === null) {
      return { status: res.statusCode, headers, body: Buffer.concat(chunks) };
    }
    return { status, payload };
  }

  t.after(() => {
    try { rmSync(baseTmp, { recursive: true, force: true }); } catch { /* Best-effort cleanup. */ }
  });

  await withBrowserSession(
    { signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist },
    async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        label: "darkroom-real-trash",
        url: null,
        contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
        initScript: `localStorage.setItem("vs.vibePicked", "1");
          localStorage.setItem("vs.shell", "v2");
          localStorage.setItem("vs.skin", "final-mock");
          localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));`,
        routes: (context) => context.route("**/*", async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (url.pathname === "/api/teams") return route.fulfill({ json: { teams: [realProj], revision: "real-1" } });
          if (url.pathname === "/__vibesquad/health") return route.fulfill({ json: { ok: true, role: "owner" } });
          if (url.pathname === "/__vibesquad/runner/status") return route.fulfill({ json: { enabled: true } });
          if (url.pathname === "/__vibesquad/runner/events") {
            return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ kind: "roster", agents: [] })}\n\n` });
          }
          if (url.pathname === "/__vibesquad/files") {
            const files = existsSync(cratePath) ? ["assets/unused_crate.png"] : [];
            return route.fulfill({
              json: {
                cwd: projRoot,
                files,
                modifiedAt: files.length ? { "assets/unused_crate.png": now } : {},
                sizes: files.length ? { "assets/unused_crate.png": unusedPng.length } : {},
                truncated: false,
              },
            });
          }
          if (url.pathname === "/__vibesquad/fs/read" || url.pathname === "/__vibesquad/file") {
            const p = url.searchParams.get("path") ?? "";
            if (p.endsWith(".png") && existsSync(cratePath)) {
              return route.fulfill({ contentType: "image/png", body: readFileSync(cratePath) });
            }
            return route.fulfill({ status: 404, json: { error: "not found" } });
          }
          if (url.pathname === "/__vibesquad/darkroom/generated") {
            return route.fulfill({
              json: { items: [], total: 0, offset: 0, limit: 1000, hasMore: false, nextOffset: null, counts: { generated: 0, scratch: 0, repoScratch: 0 }, verdicts: {}, truncated: false, skippedFolders: [] },
            });
          }
          if (url.pathname === "/__vibesquad/darkroom/usage") {
            return route.fulfill({
              json: { ok: true, path: "assets/unused_crate.png", uid: null, state: "none-found", inGame: "no", usedBy: [], possibleUses: [], unused: true, truncated: false, incomplete: false, incompleteReasons: [], skipped: [], note: "" },
            });
          }
          if (url.pathname === "/__vibesquad/darkroom/trash-thumb") {
            const out = await callRealTrash(`${url.pathname}${url.search}`, req.method(), undefined);
            if (out.body) {
              return route.fulfill({
                status: out.status,
                contentType: out.headers["content-type"] || "image/png",
                body: out.body,
              });
            }
            return route.fulfill({ status: out.status, json: out.payload });
          }
          if (url.pathname === "/__vibesquad/darkroom/trash" || url.pathname === "/__vibesquad/darkroom/restore" || url.pathname === "/__vibesquad/darkroom/empty-trash") {
            const body = req.method() === "POST" ? req.postDataJSON() : undefined;
            const out = await callRealTrash(`${url.pathname}${url.search}`, req.method(), body);
            return route.fulfill({ status: out.status, json: out.payload });
          }
          if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
          if (url.pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
          return route.continue();
        }),
      });

      await openProjectDarkroom(page, baseUrl);
      await ensureStageOpenFor(page, "unused_crate.png");
      const panel = page.getByTestId("dr-use-panel");
      await panel.getByTestId("dr-usage-badge").filter({ hasText: "Unused" }).waitFor({ state: "visible" });

      // 1. Move to trash via REAL server code
      assert.equal(existsSync(cratePath), true);
      await panel.getByTestId("dr-move-to-trash-btn").click();
      await panel.getByTestId("dr-trash-moved-banner").filter({ hasText: "Moved unused_crate.png to trash." }).waitFor({ state: "visible" });
      await panel.getByTestId("dr-usage-badge").filter({ hasText: "In trash" }).waitFor({ state: "visible" });
      assert.equal(existsSync(cratePath), false, "real trash server must move file off disk into .trash/");
      assert.equal(await panel.getByTestId("dr-put-in-game-btn").count(), 0);
      assert.equal(await panel.getByTestId("dr-move-to-trash-btn").count(), 0);

      // 2. Undo via REAL server code
      await panel.getByTestId("dr-trash-undo-btn").click();
      await panel.getByTestId("dr-put-in-game-btn").waitFor({ state: "visible", timeout: 8_000 });
      assert.equal(existsSync(cratePath), true, "real Undo restore must bring file back on disk");
      assert.deepEqual(readFileSync(cratePath), unusedPng, "restored bytes must match original PNG");

      // 3. Move to trash again, then Restore from the Trash drawer via REAL server code
      await panel.getByTestId("dr-move-to-trash-btn").click();
      await panel.getByTestId("dr-trash-moved-banner").waitFor({ state: "visible" });
      assert.equal(existsSync(cratePath), false);

      await panel.getByTestId("dr-open-trash-btn").click();
      const drawer = page.getByTestId("dr-trash-drawer");
      const item = drawer.getByTestId("dr-trash-item").filter({ hasText: "unused_crate.png" });
      await item.waitFor({ state: "visible" });
      // Real thumbnail route serves the trashed PNG bytes without exposing a path param
      const thumbImg = item.getByTestId("dr-trash-thumb");
      await thumbImg.waitFor({ state: "visible" });
      const thumbSrc = (await thumbImg.getAttribute("src")) ?? "";
      assert.match(thumbSrc, /\/__vibesquad\/darkroom\/trash-thumb\?/);
      assert.doesNotMatch(thumbSrc, /[?&]path=/);
      await page.waitForFunction((el) => el instanceof HTMLImageElement && el.complete && el.naturalWidth > 0, await thumbImg.elementHandle());
      await item.getByRole("button", { name: "Restore" }).click();
      await drawer.getByRole("status").filter({ hasText: /Restored unused_crate\.png/i }).waitFor({ state: "visible" });
      assert.equal(existsSync(cratePath), true, "real drawer Restore must bring file back on disk");
      assert.deepEqual(readFileSync(cratePath), unusedPng);
      await page.keyboard.press("Escape");
      await panel.getByTestId("dr-put-in-game-btn").waitFor({ state: "visible" });
    },
  );
});

test("Darkroom honest states (items 1-5): 4xx vs 5xx/network, per-picture apply & trash, ghost pruned, skipped empty-trash", { skip }, async (t) => {
  const now = new Date().toISOString();
  const agents = [
    {
      id: "hs-lead",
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
  ];
  let trashListCalls = 0;
  let trashItems = [
    {
      id: "trash-keep-1",
      originalRelPath: "laneA/unit/keep_me.png",
      source: "generated",
      sha256: "a".repeat(64),
      bytes: 1024,
      deletedAt: now,
    },
    {
      id: "trash-skip-2",
      originalRelPath: "laneA/unit/skip_me.png",
      source: "generated",
      sha256: "b".repeat(64),
      bytes: 6 * 1024 * 1024,
      deletedAt: now,
    },
  ];
  const thumbRequestedIds = [];
  const generatedItems = [
    {
      source: "generated",
      path: "laneA/unit/alpha_pic.png",
      name: "alpha_pic.png",
      ext: "png",
      size: usedPng.length,
      modifiedAt: now,
      lane: "laneA",
      unit: "unit",
      file: "alpha_pic.png",
      verdict: "NEEDS_REVIEW",
    },
    {
      source: "generated",
      path: "laneA/unit/beta_pic.png",
      name: "beta_pic.png",
      ext: "png",
      size: unusedPng.length,
      modifiedAt: now,
      lane: "laneA",
      unit: "unit",
      file: "beta_pic.png",
      verdict: "NEEDS_REVIEW",
    },
    {
      source: "generated",
      path: "laneA/unit/ghost_old.png",
      name: "ghost_old.png",
      ext: "png",
      size: 0,
      modifiedAt: now,
      lane: "laneA",
      unit: "unit",
      file: "ghost_old.png",
      pruned: true,
      verdict: "NEEDS_REVIEW",
    },
  ];

  let trashPostBehavior = "403"; // "403" | "500-moved" | "network" | "hold"
  let restorePostBehavior = "500"; // "500" | "403" | "network"
  let emptyPostBehavior = "500"; // "500" | "403" | "skip-one"
  let holdTrashRelease;
  const applyResolvers = new Map();

  await withBrowserSession(
    { signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist },
    async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        label: "darkroom-honest-states",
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
            return route.fulfill({ contentType: "image/png", body: usedPng });
          }
          if (url.pathname === "/__vibesquad/darkroom/usage") {
            return route.fulfill({
              json: {
                ok: true,
                path: url.searchParams.get("path"),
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
                note: "",
              },
            });
          }
          if (url.pathname === "/__vibesquad/darkroom/apply" && req.method() === "POST") {
            const body = req.postDataJSON();
            const action = await new Promise((resolve) => {
              applyResolvers.set(body.path, resolve);
            });
            if (action === "network-fail") return route.abort("failed");
            return route.fulfill({
              json: {
                ok: true,
                branch: `darkroom/${body.path.split("/").pop().replace(".png", "")}`,
                commit: "1234567890abcdef",
                baseBranch: "main",
                baseRef: "refs/heads/main",
                baseCommit: "fedcba0987654321",
                targetPath: body.targetPath,
                alreadyApplied: false,
                summary: {
                  action: "new",
                  oldDimensions: null,
                  newDimensions: { width: 64, height: 64 },
                  oldBytes: null,
                  newBytes: 1200,
                  sha256: "d".repeat(64),
                  preservedImport: false,
                },
                manifestUpdated: true,
              },
            });
          }
          if (url.pathname === "/__vibesquad/darkroom/trash-thumb") {
            thumbRequestedIds.push(url.searchParams.get("id"));
            return route.fulfill({ contentType: "image/png", body: usedPng });
          }
          if (url.pathname === "/__vibesquad/darkroom/trash" && req.method() === "GET") {
            trashListCalls += 1;
            const totalBytes = trashItems.reduce((sum, item) => sum + item.bytes, 0);
            return route.fulfill({ json: { ok: true, items: trashItems, totalBytes, count: trashItems.length } });
          }
          if (url.pathname === "/__vibesquad/darkroom/trash" && req.method() === "POST") {
            const body = req.postDataJSON();
            if (trashPostBehavior === "403") {
              return route.fulfill({ status: 403, json: { ok: false, error: "forbidden" } });
            }
            if (trashPostBehavior === "500-moved") {
              trashItems = [
                { id: "trash-moved-500", originalRelPath: body.path, source: body.source, sha256: "e".repeat(64), bytes: 512, deletedAt: new Date().toISOString() },
                ...trashItems,
              ];
              return route.fulfill({ status: 500, json: { ok: false, error: "server exploded" } });
            }
            if (trashPostBehavior === "network") {
              return route.abort("failed");
            }
            if (trashPostBehavior === "hold" && body.path.includes("alpha_pic")) {
              await new Promise((resolve) => { holdTrashRelease = resolve; });
              return route.fulfill({ status: 403, json: { ok: false, error: "held refused" } });
            }
            const entry = {
              id: `trash-ok-${body.path}`,
              originalRelPath: body.path,
              source: body.source,
              sha256: "f".repeat(64),
              bytes: 512,
              deletedAt: new Date().toISOString(),
            };
            trashItems = [entry, ...trashItems];
            return route.fulfill({ json: { ok: true, item: entry } });
          }
          if (url.pathname === "/__vibesquad/darkroom/restore" && req.method() === "POST") {
            const body = req.postDataJSON();
            if (restorePostBehavior === "ok") {
              trashItems = trashItems.filter((item) => item.id !== body.id);
              return route.fulfill({ json: { ok: true, id: body.id, source: body.source, originalRelPath: "laneA/unit/alpha_pic.png", sha256: "e".repeat(64), bytes: 512, deletedAt: now } });
            }
            if (restorePostBehavior === "403") {
              return route.fulfill({ status: 403, json: { ok: false, error: "refused" } });
            }
            if (restorePostBehavior === "network") {
              return route.abort("failed");
            }
            return route.fulfill({ status: 500, json: { ok: false, error: "internal restore failure" } });
          }
          if (url.pathname === "/__vibesquad/darkroom/empty-trash" && req.method() === "POST") {
            if (emptyPostBehavior === "403") {
              return route.fulfill({ status: 403, json: { ok: false, error: "refused" } });
            }
            if (emptyPostBehavior === "skip-one") {
              trashItems = trashItems.filter((item) => item.id === "trash-skip-2");
              return route.fulfill({
                json: {
                  ok: true,
                  reclaimedCount: 1,
                  reclaimedBytes: 1024,
                  unreadable: [{ source: "generated", id: "trash-skip-2", reason: "unreadable entry" }],
                },
              });
            }
            return route.fulfill({ status: 500, json: { ok: false, error: "internal empty failure" } });
          }
          if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
          if (url.pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
          return route.continue();
        }),
      });

      await openProjectDarkroom(page, baseUrl);

      // Item 4a: ghost pruned entry with no trash record must NOT offer Restore or Undo
      await ensureStageOpenFor(page, "ghost_old.png");
      const ghostPanel = page.getByTestId("dr-use-panel");
      await ghostPanel.getByTestId("dr-usage-badge").filter({ hasText: "Removed earlier" }).waitFor({ state: "visible" });
      await ghostPanel.getByTestId("dr-ghost-pruned-note").waitFor({ state: "visible" });
      assert.equal(await ghostPanel.getByTestId("dr-trash-restore-btn").count(), 0, "ghost pruned entry must not offer Restore");
      assert.equal(await ghostPanel.getByTestId("dr-trash-undo-btn").count(), 0, "ghost pruned entry must not offer Undo");

      // Item 4: 403 says still where it was; 500-moved replaces red alert with "Checked: it is in Trash." (with Undo);
      // network when still in folder replaces red alert with "Still in the folder." (with Try again).
      await closeStageIfOpen(page);
      await ensureStageOpenFor(page, "alpha_pic.png");
      const panel = page.getByTestId("dr-use-panel");
      const callsBefore403 = trashListCalls;
      trashPostBehavior = "403";
      await panel.getByTestId("dr-move-to-trash-btn").click();
      const errEl = panel.getByTestId("dr-trash-error");
      await errEl.waitFor({ state: "visible" });
      assert.match(await errEl.innerText(), /The picture is still where it was\./);
      assert.equal(trashListCalls, callsBefore403, "403 refusal need not re-fetch trash");

      trashPostBehavior = "500-moved";
      await panel.getByTestId("dr-move-to-trash-btn").click();
      await panel.getByTestId("dr-trash-moved-banner").filter({ hasText: "Checked: it is in Trash." }).waitFor({ state: "visible" });
      assert.equal(await panel.getByTestId("dr-trash-error").count(), 0, "red alert must be replaced after checked refresh");
      assert.equal(await panel.getByTestId("dr-trash-undo-btn").isVisible(), true, "Undo must be offered");
      await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="dr-open-trash-btn"]')?.textContent?.includes("Trash (3)")), null, { timeout: 5_000 });

      // Undo alpha_pic so we can test network failure leaving it in the folder
      restorePostBehavior = "ok";
      await panel.getByTestId("dr-trash-undo-btn").click();
      await panel.getByTestId("dr-move-to-trash-btn").waitFor({ state: "visible" });

      trashPostBehavior = "network";
      const callsBeforeNet = trashListCalls;
      await panel.getByTestId("dr-move-to-trash-btn").click();
      await panel.getByTestId("dr-trash-checked").filter({ hasText: "Still in the folder." }).waitFor({ state: "visible" });
      assert.equal(await panel.getByTestId("dr-trash-error").count(), 0, "red alert replaced by checked status after refresh");
      assert.equal(await panel.getByTestId("dr-trash-checked").getByRole("button", { name: "Try again" }).isVisible(), true);
      assert.ok(trashListCalls > callsBeforeNet, "lost connection on trash must refresh trash list");

      // Item 3: per-picture applyJobs (saving B while A is in flight) + Failed to fetch under Details
      await panel.getByTestId("dr-put-in-game-btn").click();
      const applyDialog = page.getByTestId("dr-apply-dialog");
      await applyDialog.getByLabel("Target path").fill("assets/alpha_pic.png");
      await applyDialog.getByTestId("dr-apply-confirm").click();
      await applyDialog.getByTestId("dr-apply-saving").waitFor({ state: "visible" });
      await page.keyboard.press("Escape");

      await closeStageIfOpen(page);
      await ensureStageOpenFor(page, "beta_pic.png");
      await panel.getByTestId("dr-put-in-game-btn").click();
      await applyDialog.getByLabel("Target path").fill("assets/beta_pic.png");
      await applyDialog.getByTestId("dr-apply-confirm").click();
      await applyDialog.getByTestId("dr-apply-saving").waitFor({ state: "visible" });

      // Resolve A while B is still saving -> B MUST still show saving!
      // Item 6: toolbar save result starts with picture name and says "Saved to a side copy." with raw branch in tooltip.
      applyResolvers.get("laneA/unit/alpha_pic.png")?.("ok");
      await waitForUi(page);
      assert.equal(await applyDialog.getByTestId("dr-apply-saving").isVisible(), true, "A finishing must not overwrite B's saving state");
      const toolbarSaved = page.locator('.dr-stage-triage [role="status"]').filter({ hasText: "alpha_pic.png: Saved to a side copy." });
      await toolbarSaved.waitFor({ state: "visible" });
      assert.equal(await toolbarSaved.getAttribute("title"), "darkroom/alpha_pic");

      // Fail B with a network error -> plain headline + Failed to fetch under Details
      applyResolvers.get("laneA/unit/beta_pic.png")?.("network-fail");
      const applyErr = applyDialog.locator(".dr-use-error");
      await applyErr.waitFor({ state: "visible" });
      assert.match(await applyErr.innerText(), /Could not save this picture to a branch\. Try again\./);
      assert.doesNotMatch(await applyErr.innerText(), /Failed to fetch/i);
      await applyErr.locator("summary", { hasText: "Details" }).click();
      assert.match(await applyErr.innerText(), /Failed to fetch/i);
      await page.keyboard.press("Escape");

      // Switch back to A -> A must still show its completed side branch result!
      await closeStageIfOpen(page);
      await ensureStageOpenFor(page, "alpha_pic.png");
      await panel.getByTestId("dr-put-in-game-btn").click();
      await applyDialog.getByTestId("dr-apply-result").waitFor({ state: "visible" });
      assert.match(await applyDialog.getByTestId("dr-apply-branch").innerText(), /darkroom\/alpha_pic/);
      await applyDialog.getByRole("button", { name: "Done" }).click();

      // Item 4b: trashing A in flight does NOT block trashing B
      trashPostBehavior = "hold";
      await panel.getByTestId("dr-move-to-trash-btn").click();
      await panel.getByTestId("dr-move-to-trash-btn").filter({ hasText: "Moving…" }).waitFor({ state: "visible" });
      await closeStageIfOpen(page);
      await ensureStageOpenFor(page, "beta_pic.png");
      assert.match(await panel.getByTestId("dr-move-to-trash-btn").innerText(), /Move to trash/);
      trashPostBehavior = "ok";
      await panel.getByTestId("dr-move-to-trash-btn").click();
      await panel.getByTestId("dr-trash-moved-banner").filter({ hasText: "Moved beta_pic.png to trash." }).waitFor({ state: "visible" });
      holdTrashRelease?.();

      // Item 2 & Item 5: Restore/Empty trash 500/403 honest messages + skipped item stays listed
      await panel.getByTestId("dr-open-trash-btn").click();
      const drawer = page.getByTestId("dr-trash-drawer");
      await drawer.getByTestId("dr-trash-item").first().waitFor({ state: "visible" });

      restorePostBehavior = "500";
      const callsBeforeRestore500 = trashListCalls;
      await drawer.getByTestId("dr-trash-item").filter({ hasText: "keep_me.png" }).getByRole("button", { name: "Restore" }).click();
      const drawerErr = drawer.locator(".dr-use-error");
      await drawer.getByTestId("dr-trash-drawer-checked").filter({ hasText: "Checked: still in Trash." }).waitFor({ state: "visible" });
      assert.equal(await drawerErr.count(), 0, "red alert replaced by checked outcome after refresh");
      assert.equal(await drawer.getByTestId("dr-trash-drawer-checked").getByRole("button", { name: "Try again" }).isVisible(), true);
      assert.ok(trashListCalls > callsBeforeRestore500, "500 on restore must refresh trash list");

      // Item 8: oversized skip_me.png shows SVG fallback glyph without fetching /trash-thumb
      const skipRow = drawer.getByTestId("dr-trash-item").filter({ hasText: "skip_me.png" });
      assert.equal(await skipRow.getByTestId("dr-trash-thumb-fallback").locator("svg").count(), 1, "fallback thumbnail must show SVG picture glyph");
      assert.equal(thumbRequestedIds.includes("trash-skip-2"), false, "oversized trash item must not request trash-thumb");

      restorePostBehavior = "403";
      await drawer.getByTestId("dr-trash-item").filter({ hasText: "keep_me.png" }).getByRole("button", { name: "Restore" }).click();
      await drawerErr.filter({ hasText: /It is still in Trash\./ }).waitFor({ state: "visible" });

      emptyPostBehavior = "500";
      const callsBeforeEmpty500 = trashListCalls;
      await drawer.getByTestId("dr-empty-trash-btn").click();
      await drawer.getByTestId("dr-empty-trash-confirm-btn").click();
      await drawer.getByTestId("dr-trash-drawer-checked").filter({ hasText: /Checked: still in Trash/ }).waitFor({ state: "visible" });
      assert.equal(await drawerErr.count(), 0, "red alert replaced by checked outcome after refresh");
      assert.equal(await drawer.getByTestId("dr-trash-drawer-checked").getByRole("button", { name: "Try again" }).isVisible(), true);
      assert.ok(trashListCalls > callsBeforeEmpty500, "500 on empty-trash must refresh trash list");

      emptyPostBehavior = "403";
      await drawer.getByTestId("dr-empty-trash-btn").click();
      await drawer.getByTestId("dr-empty-trash-confirm-btn").click();
      await drawerErr.filter({ hasText: /Your items are still there\./ }).waitFor({ state: "visible" });

      // Item 7: Skipped item stays listed, marked "Couldn't read. Still here.", and ONLY ONE message in drawer (not stage toolbar)
      emptyPostBehavior = "skip-one";
      await drawer.getByTestId("dr-empty-trash-btn").click();
      await drawer.getByTestId("dr-empty-trash-confirm-btn").click();
      await drawer.getByRole("status").filter({ hasText: /skipped/i }).waitFor({ state: "visible" });
      assert.equal(await drawer.getByTestId("dr-trash-item").filter({ hasText: "skip_me.png" }).count(), 1, "skipped item must remain listed in drawer");
      assert.equal(await drawer.getByTestId("dr-trash-item").filter({ hasText: "skip_me.png" }).getByTestId("dr-trash-item-skipped").innerText(), "Couldn't read. Still here.");
      assert.equal(await drawer.getByTestId("dr-trash-item").filter({ hasText: "keep_me.png" }).count(), 0, "emptied item must be removed from drawer");
      assert.equal(await page.locator(".dr-stage-triage").filter({ hasText: /skipped/i }).count(), 0, "skipped message must only appear in drawer");
    },
  );
});

test("Darkroom items 1 & 5: Checking Trash, failed-load Restore lookup, reload after Delete Others, and serverTrashByKey blocks Put in game", { skip }, async (t) => {
  const now = new Date().toISOString();
  const agents = [
    {
      id: "t15-lead",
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
  ];
  let generatedItems = [
    {
      source: "generated",
      path: "laneA/unit/hero_v1.png",
      name: "hero_v1.png",
      ext: "png",
      size: usedPng.length,
      modifiedAt: now,
      lane: "laneA",
      unit: "unit",
      file: "hero_v1.png",
      pruned: true,
      verdict: "NEEDS_REVIEW",
    },
    {
      source: "generated",
      path: "laneA/unit/hero_v2.png",
      name: "hero_v2.png",
      ext: "png",
      size: unusedPng.length,
      modifiedAt: now,
      lane: "laneA",
      unit: "unit",
      file: "hero_v2.png",
      verdict: "NEEDS_REVIEW",
    },
    {
      source: "generated",
      path: "laneA/unit/hero_v3.png",
      name: "hero_v3.png",
      ext: "png",
      size: unusedPng.length,
      modifiedAt: now,
      lane: "laneA",
      unit: "unit",
      file: "hero_v3.png",
      verdict: "NEEDS_REVIEW",
    },
    {
      source: "generated",
      path: "laneA/unit/stale_in_trash.png",
      name: "stale_in_trash.png",
      ext: "png",
      size: unusedPng.length,
      modifiedAt: now,
      lane: "laneA",
      unit: "unit",
      file: "stale_in_trash.png",
      verdict: "NEEDS_REVIEW",
    },
  ];
  let trashItems = [
    {
      id: "trash-take-1",
      originalRelPath: "laneA/unit/hero_v1.png",
      source: "generated",
      sha256: "1".repeat(64),
      bytes: 1024,
      deletedAt: now,
    },
    {
      id: "trash-stale-1",
      originalRelPath: "laneA/unit/stale_in_trash.png",
      source: "generated",
      sha256: "2".repeat(64),
      bytes: 1024,
      deletedAt: now,
    },
  ];
  let trashGetMode = "hold"; // "hold" | "fail" | "ok"
  let releaseTrashGet;
  let trashGetCount = 0;

  await withBrowserSession(
    { signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist },
    async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        label: "darkroom-items-1-and-5",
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
            return route.fulfill({ contentType: "image/png", body: usedPng });
          }
          if (url.pathname === "/__vibesquad/darkroom/usage") {
            return route.fulfill({
              json: { ok: true, path: url.searchParams.get("path"), uid: null, state: "none-found", inGame: "no", usedBy: [], possibleUses: [], unused: true, truncated: false, incomplete: false, incompleteReasons: [], skipped: [], note: "" },
            });
          }
          if (url.pathname === "/__vibesquad/darkroom/trash" && req.method() === "GET") {
            trashGetCount += 1;
            if (trashGetMode === "hold") {
              await new Promise((resolve) => { releaseTrashGet = resolve; });
              return route.fulfill({ status: 500, json: { ok: false, error: "trash list failed" } });
            }
            if (trashGetMode === "fail") {
              return route.fulfill({ status: 500, json: { ok: false, error: "trash list failed" } });
            }
            const totalBytes = trashItems.reduce((sum, item) => sum + item.bytes, 0);
            return route.fulfill({ json: { ok: true, items: trashItems, totalBytes, count: trashItems.length } });
          }
          if (url.pathname === "/__vibesquad/darkroom/prune" && req.method() === "POST") {
            const body = req.postDataJSON();
            const items = body.items ?? [];
            let trashedBytes = 0;
            for (const entry of items) {
              const target = generatedItems.find((g) => g.path === entry.path);
              if (target) {
                target.pruned = true;
                trashedBytes += target.size || 512;
              }
              trashItems = [
                { id: `trash-pruned-${entry.path.split("/").pop()}`, originalRelPath: entry.path, source: entry.source, sha256: "3".repeat(64), bytes: 512, deletedAt: new Date().toISOString() },
                ...trashItems,
              ];
            }
            return route.fulfill({ json: { ok: true, trashedBytes } });
          }
          if (url.pathname === "/__vibesquad/darkroom/restore" && req.method() === "POST") {
            const body = req.postDataJSON();
            const entry = trashItems.find((i) => i.id === body.id);
            if (entry) {
              trashItems = trashItems.filter((i) => i.id !== body.id);
              const g = generatedItems.find((it) => it.path === entry.originalRelPath);
              if (g) g.pruned = false;
            }
            return route.fulfill({ json: { ok: true, ...(entry ?? {}) } });
          }
          if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
          if (url.pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
          return route.continue();
        }),
      });

      await openProjectDarkroom(page, baseUrl);
      await ensureStageOpenFor(page, "hero_v1.png");
      const panel = page.getByTestId("dr-use-panel");

      // Item 1a: While GET /trash is still loading -> shows "Checking Trash…", never "No copy is in Trash"
      await panel.getByTestId("dr-trash-checking-note").filter({ hasText: "Checking Trash…" }).waitFor({ state: "visible" });
      assert.equal(await panel.getByTestId("dr-ghost-pruned-note").count(), 0);

      // Release held GET /trash as 500 -> shows "Couldn't check Trash right now." AND Restore button
      trashGetMode = "fail";
      releaseTrashGet?.();
      await panel.getByTestId("dr-trash-lookup-failed-note").filter({ hasText: "Couldn't check Trash right now." }).waitFor({ state: "visible" });
      assert.equal(await panel.getByTestId("dr-ghost-pruned-note").count(), 0);
      assert.equal(await panel.getByTestId("dr-trash-restore-btn").isVisible(), true);

      // Item 1b: Now server recovers -> clicking Restore looks up the record from server and restores hero_v1.png!
      trashGetMode = "ok";
      await panel.getByTestId("dr-trash-restore-btn").click();
      await panel.getByTestId("dr-trash-restored-banner").filter({ hasText: "Restored hero_v1.png." }).waitFor({ state: "visible" });

      // Item 5: stale_in_trash.png is NOT marked pruned in index, yet IS in server trash list -> MUST count as trashed, no Put in game!
      await closeStageIfOpen(page);
      await ensureStageOpenFor(page, "stale_in_trash.png");
      await panel.getByTestId("dr-usage-badge").filter({ hasText: "In trash" }).waitFor({ state: "visible" });
      assert.equal(await panel.getByTestId("dr-put-in-game-btn").count(), 0, "trashed picture must NEVER offer Put in game");
      assert.equal(await panel.getByTestId("dr-trash-restore-btn").isVisible(), true);

      // Item 1c: Delete Other Takes (opened via overview unit card so all takes share the strip) reloads GET /trash
      // so the pruned take has a Restore record (never "No copy is in Trash")
      await closeStageIfOpen(page);
      const backToViews = page.getByRole("button", { name: "← Views" });
      if (await backToViews.isVisible().catch(() => false)) {
        await backToViews.click();
        await waitForUi(page);
      }
      await page.locator('.dr-mock-tile[title*="hero_v2.png"]').dblclick();
      await page.locator(".dr-stage-header").waitFor({ state: "visible", timeout: 10_000 });
      await page.locator('.dr-take-strip button[title*="hero_v2.png"]').click();
      const getCountBeforePrune = trashGetCount;
      await page.locator(".dr-stage-triage").getByRole("button", { name: /Delete Other/ }).click();
      await page.locator(".dr-stage-triage [data-confirm-delete]").click();
      await page.locator(".dr-stage-triage [role='status']").filter({ hasText: /Moved .* to trash\./ }).waitFor({ state: "visible" });
      await page.waitForTimeout(300);
      assert.ok(trashGetCount > getCountBeforePrune, "Delete Other Takes must reload trash records");

      // Switch to hero_v3.png (deleted by Delete Other Takes) -> must show Restore, NOT "No copy is in Trash"
      await page.locator('.dr-take-strip button[title*="hero_v3.png"]').click();
      await panel.getByTestId("dr-usage-badge").filter({ hasText: "In trash" }).waitFor({ state: "visible" });
      assert.equal(await panel.getByTestId("dr-trash-restore-btn").isVisible(), true, "pruned take must offer Restore after trash reload");
      assert.equal(await panel.getByTestId("dr-ghost-pruned-note").count(), 0, "must not say No copy is in Trash");
    },
  );
});

test("Darkroom Hub800/Hub825 lows: M1 liveExists, L1 read-only, L2 scoped banners, L3 stale panel fetch, runtime note on incomplete, and trashed project stays gone on refresh fail", { skip }, async (t) => {
  const now = new Date().toISOString();
  const projectA = {
    id: project.id,
    name: project.name,
    color: project.color,
    paths: [project.paths[0]],
    lanes: [{ id: project.id, name: project.name, hub: true, paths: [project.paths[0]] }],
  };
  let filesShouldFail = false;
  let ownerMode = true;
  let trashPostMode = "ok"; // "ok" | "500"
  let restoreGate;
  let staleTrashGate;
  let staleTrashStarted;

  const generatedItems = [
    {
      source: "generated",
      path: "laneA/unit/old_pruned.png",
      name: "old_pruned.png",
      ext: "png",
      size: usedPng.length,
      modifiedAt: now,
      lane: "laneA",
      unit: "unit",
      file: "old_pruned.png",
      pruned: true,
      verdict: "NEEDS_REVIEW",
    },
    {
      source: "generated",
      path: "laneA/unit/delayed_restore.png",
      name: "delayed_restore.png",
      ext: "png",
      size: unusedPng.length,
      modifiedAt: now,
      lane: "laneA",
      unit: "unit",
      file: "delayed_restore.png",
      pruned: true,
      verdict: "NEEDS_REVIEW",
    },
  ];
  let trashItems = [
    {
      id: "trash-live-shadow",
      originalRelPath: "assets/recreated.png",
      source: "project",
      sha256: "a".repeat(64),
      bytes: 512,
      deletedAt: now,
      liveExists: true,
    },
    {
      id: "trash-delayed-1",
      originalRelPath: "laneA/unit/delayed_restore.png",
      source: "generated",
      sha256: "b".repeat(64),
      bytes: 512,
      deletedAt: now,
    },
  ];

  await withBrowserSession(
    { signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist },
    async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        label: "darkroom-hub825-lows",
        url: null,
        contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
        initScript: `localStorage.setItem("vs.vibePicked", "1");
          localStorage.setItem("vs.shell", "v2");
          localStorage.setItem("vs.skin", "final-mock");
          localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));`,
        routes: (context) => context.route("**/*", async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (url.pathname === "/api/teams") return route.fulfill({ json: { teams: [projectA], revision: "r1" } });
          if (url.pathname === "/__vibesquad/health") {
            return route.fulfill({ json: { ok: true, role: ownerMode ? "owner" : "viewer" } });
          }
          if (url.pathname === "/__vibesquad/runner/status") return route.fulfill({ json: { enabled: true } });
          if (url.pathname === "/__vibesquad/runner/events") {
            return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ kind: "roster", agents: [] })}\n\n` });
          }
          if (url.pathname === "/__vibesquad/files") {
            if (filesShouldFail) {
              return route.fulfill({ status: 500, json: { error: "files refresh failed" } });
            }
            return route.fulfill({
              json: {
                cwd: FIXTURE_CWD,
                files: ["assets/recreated.png", "assets/drop_me.png", "assets/incomplete_pic.png"],
                modifiedAt: {
                  "assets/recreated.png": now,
                  "assets/drop_me.png": now,
                  "assets/incomplete_pic.png": now,
                },
                sizes: {
                  "assets/recreated.png": usedPng.length,
                  "assets/drop_me.png": unusedPng.length,
                  "assets/incomplete_pic.png": unusedPng.length,
                },
                truncated: false,
              },
            });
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
            return route.fulfill({ contentType: "image/png", body: usedPng });
          }
          if (url.pathname === "/__vibesquad/fs/read" || url.pathname === "/__vibesquad/file") {
            const p = url.searchParams.get("path") ?? "";
            if (p.endsWith(".png")) return route.fulfill({ contentType: "image/png", body: usedPng });
            return route.fulfill({ status: 404, json: { error: "not found" } });
          }
          if (url.pathname === "/__vibesquad/darkroom/usage") {
            const p = url.searchParams.get("path") ?? "";
            if (p === "assets/incomplete_pic.png") {
              return route.fulfill({
                json: {
                  ok: true, path: p, uid: null, state: "incomplete", inGame: "unknown",
                  usedBy: [], possibleUses: [], unused: false,
                  truncated: true, incomplete: true, incompleteReasons: ["timeout"], skipped: [], note: "",
                },
              });
            }
            return route.fulfill({
              json: { ok: true, path: p, uid: null, state: "none-found", inGame: "no", usedBy: [], possibleUses: [], unused: true, truncated: false, incomplete: false, incompleteReasons: [], skipped: [], note: "" },
            });
          }
          if (url.pathname === "/__vibesquad/darkroom/trash" && req.method() === "GET") {
            if (staleTrashGate) {
              const gate = staleTrashGate;
              staleTrashGate = null;
              staleTrashStarted?.();
              await gate.promise;
              return route.fulfill({
                json: {
                  ok: true,
                  items: [{ id: "stale-from-old-fetch", originalRelPath: "assets/old_stale.png", source: "project", sha256: "f".repeat(64), bytes: 128, deletedAt: now }],
                  totalBytes: 128,
                  count: 1,
                },
              });
            }
            const totalBytes = trashItems.reduce((sum, item) => sum + item.bytes, 0);
            return route.fulfill({ json: { ok: true, items: trashItems, totalBytes, count: trashItems.length } });
          }
          if (url.pathname === "/__vibesquad/darkroom/trash" && req.method() === "POST") {
            if (trashPostMode === "500") {
              return route.fulfill({ status: 500, json: { ok: false, error: "disk busy", stateUnknown: true } });
            }
            const body = req.postDataJSON();
            const entry = {
              id: `trash-${body.path.split("/").pop()}`,
              originalRelPath: body.path,
              source: body.source,
              sha256: "c".repeat(64),
              bytes: 256,
              deletedAt: now,
            };
            trashItems = [entry, ...trashItems];
            return route.fulfill({ json: { ok: true, item: entry } });
          }
          if (url.pathname === "/__vibesquad/darkroom/restore" && req.method() === "POST") {
            const body = req.postDataJSON();
            if (body.id === "trash-delayed-1" && restoreGate) {
              await restoreGate.promise;
            }
            const entry = trashItems.find((i) => i.id === body.id);
            trashItems = trashItems.filter((i) => i.id !== body.id);
            const g = generatedItems.find((it) => it.path === entry?.originalRelPath);
            if (g) g.pruned = false;
            return route.fulfill({ json: { ok: true, ...(entry ?? {}) } });
          }
          if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
          if (url.pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
          return route.continue();
        }),
      });

      // --- Part 1: Owner mode (M1, Hub800 #1 incomplete runtime note, Hub800 #2 refresh fail, L2 scoped restore banner) ---
      await openProjectDarkroom(page, baseUrl);
      const panel = page.getByTestId("dr-use-panel");

      // M1: assets/recreated.png has a liveExists: true entry in Trash -> must NOT show "In trash"!
      await ensureStageOpenFor(page, "recreated.png");
      await panel.getByTestId("dr-usage-badge").filter({ hasText: "Unused" }).waitFor({ state: "visible" });
      assert.equal(await panel.getByTestId("dr-put-in-game-btn").isVisible(), true, "live file shadowed by trash entry must still offer Put in game");
      assert.equal(await panel.getByTestId("dr-move-to-trash-btn").isVisible(), true);
      await panel.getByTestId("dr-open-trash-btn").click();
      const drawer = page.getByTestId("dr-trash-drawer");
      await drawer.getByTestId("dr-trash-item-live-exists").filter({ hasText: "A newer file is at this path." }).waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await drawer.waitFor({ state: "hidden" });

      // Hub800 #1: incomplete usage check still displays runtime-name note
      await closeStageIfOpen(page);
      await ensureStageOpenFor(page, "incomplete_pic.png");
      await panel.getByTestId("dr-usage-incomplete").waitFor({ state: "visible" });
      assert.match(await panel.getByTestId("dr-usage-runtime-note").innerText(), /names built while the game runs/i);

      // Hub800 #2: trashing a project file when subsequent refresh fails must NOT leave it on the live board
      filesShouldFail = true;
      await closeStageIfOpen(page);
      await ensureStageOpenFor(page, "drop_me.png");
      await panel.getByTestId("dr-move-to-trash-btn").click();
      await panel.getByTestId("dr-trash-moved-banner").filter({ hasText: "Moved drop_me.png to trash." }).waitFor({ state: "visible" });
      await closeStageIfOpen(page);
      await waitForUi(page);
      assert.equal(await page.locator('.dr-mock-tile[title*="drop_me.png"]').count(), 0, "trashed project file must not remain visible as live after refresh failure");
      filesShouldFail = false;

      // L2: restore delayed_restore.png, switch to incomplete_pic.png before it resolves -> banner must NOT bleed onto incomplete_pic.png
      let releaseRestore;
      restoreGate = { promise: new Promise((resolve) => { releaseRestore = resolve; }) };
      await ensureStageOpenFor(page, "delayed_restore.png");
      await panel.getByTestId("dr-trash-restore-btn").click();
      await closeStageIfOpen(page);
      await ensureStageOpenFor(page, "incomplete_pic.png");
      releaseRestore();
      await waitForUi(page);
      assert.equal(await panel.getByTestId("dr-trash-restored-banner").count(), 0, "restored banner from picture A must not bleed onto picture B");

      // L3: unconfirmed trash triggers syncServerTrash (slow/stale) AND panel fetchGuardedTrash (fast/fresh).
      // The shared serverTrashSeqRef guard must drop the late syncServerTrash response so fresh state stays.
      let releaseStaleTrash;
      let markStaleStarted;
      const staleStartedPromise = new Promise((resolve) => { markStaleStarted = resolve; });
      staleTrashStarted = markStaleStarted;
      staleTrashGate = { promise: new Promise((resolve) => { releaseStaleTrash = resolve; }) };
      trashPostMode = "500";
      await panel.getByTestId("dr-move-to-trash-btn").click();
      const warn = page.getByTestId("dr-trash-warn-dialog");
      await warn.waitFor({ state: "visible" });
      await warn.getByTestId("dr-trash-warn-confirm").click();
      await staleStartedPromise;
      // Wait for the panel's faster fetchGuardedTrash to finish and replace the red error with "Still in the folder."
      await warn.getByTestId("dr-trash-warn-checked").filter({ hasText: "Still in the folder." }).waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await warn.waitFor({ state: "hidden" });
      // Release the stale syncServerTrash response and confirm it did NOT overwrite the fresh trash count / list
      releaseStaleTrash();
      await waitForUi(page);
      assert.equal(await panel.getByTestId("dr-open-trash-btn").innerText(), `Trash (${trashItems.length})`);
      trashPostMode = "ok";

      // --- Part 2: L1 read-only mode never gets stuck on "Checking Trash…" ---
      ownerMode = false;
      await page.goto(`${baseUrl}/?team=${encodeURIComponent(project.id)}&dr=${encodeURIComponent(project.id)}`, { waitUntil: "domcontentloaded" });
      await page.locator(".dr-root").waitFor({ state: "visible", timeout: 15_000 });
      await ensureStageOpenFor(page, "old_pruned.png");
      await panel.getByTestId("dr-trash-unavailable-note").filter({ hasText: "Trash can't be checked in read-only mode." }).waitFor({ state: "visible" });
      assert.equal(await panel.getByTestId("dr-trash-checking-note").count(), 0, "read-only mode must never stick on Checking Trash…");
      assert.equal(await panel.getByTestId("dr-ghost-pruned-note").count(), 0, "read-only mode must not claim No copy is in Trash");
    },
  );
});
