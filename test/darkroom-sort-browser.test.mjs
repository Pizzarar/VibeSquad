import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PNG } from "pngjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const shotsDir = process.env.VS_TEST_DARKROOM_SORT_SHOTS || join(homedir(), ".cache", "vs-test-tmp", "hub-darkroom-sort-test");
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const project = {
  id: "studio",
  name: "Studio",
  color: "#9b72e8",
  paths: ["Studio"],
  lanes: [{ id: "studio", name: "Studio", hub: true, paths: ["Studio"] }],
};
const TEAMS_REGISTRY = { teams: [project], revision: "darkroom-sort" };

function makeSprite(w, h, bg, fg) {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (w * y + x) << 2;
      const border = x < 3 || y < 3 || x >= w - 3 || y >= h - 3;
      const band = y > h * 0.25 && y < h * 0.55 && x > w * 0.2 && x < w * 0.8;
      const c = border ? [12, 8, 24, 255] : band ? fg : bg;
      png.data[i] = c[0];
      png.data[i + 1] = c[1];
      png.data[i + 2] = c[2];
      png.data[i + 3] = c[3];
    }
  }
  return PNG.sync.write(png);
}

const palette = [
  [[155, 114, 232, 255], [79, 214, 207, 255]],
  [[79, 214, 207, 255], [255, 196, 108, 255]],
  [[255, 104, 168, 255], [247, 240, 255, 255]],
  [[121, 223, 168, 255], [51, 37, 92, 255]],
];
const spriteBytes = palette.map(([a, b]) => makeSprite(64, 64, a, b));

function buildFixture(total) {
  const items = [];
  const folders = ["art/cast", "art/props", "art/rooms", "art/icons"];
  for (let i = 0; i < total; i++) {
    const folder = folders[i % folders.length];
    items.push({
      source: "generated",
      path: `${folder}/piece_${String(i).padStart(4, "0")}.png`,
      name: `piece_${String(i).padStart(4, "0")}.png`,
      ext: "png",
      size: 2048 + (i % 7),
      modifiedAt: "2026-12-20T12:00:00Z",
      unit: folder.split("/")[1],
      kind: "prop",
      verdict: "NEEDS_REVIEW",
    });
  }
  // Exact duplicate pair across working copy
  items.push({
    source: "generated",
    path: "art/cast/shared_hero.png",
    name: "shared_hero.png",
    ext: "png",
    size: 4096,
    contentHash: "deadbeef1234",
    modifiedAt: "2026-12-20T12:00:00Z",
    unit: "cast",
    verdict: "NEEDS_REVIEW",
  });
  items.push({
    source: "generated",
    path: "worktrees/studio/wt-a/art/cast/shared_hero.png",
    name: "shared_hero.png",
    ext: "png",
    size: 4096,
    contentHash: "deadbeef1234",
    modifiedAt: "2026-12-20T12:00:00Z",
    unit: "cast",
    verdict: "NEEDS_REVIEW",
  });
  // Templates and guides
  items.push({
    source: "generated",
    path: "docs/style_sheet.png",
    name: "style_sheet.png",
    ext: "png",
    size: 5120,
    modifiedAt: "2026-12-20T12:00:00Z",
    verdict: "NEEDS_REVIEW",
  });
  items.push({
    source: "generated",
    path: "art/props/box_template.png",
    name: "box_template.png",
    ext: "png",
    size: 5121,
    modifiedAt: "2026-12-20T12:00:00Z",
    verdict: "NEEDS_REVIEW",
  });
  return items;
}

test("Darkroom sort mode keys, bulk remove, undo, restore, delete preview, search, folder jump, and viewports", { skip }, async (t) => {
  mkdirSync(shotsDir, { recursive: true });
  const now = new Date().toISOString();
  const agents = [
    {
      id: "rn-lead", title: "Overlord", provider: "fixture", model: null, status: "idle",
      labels: { team: project.id, lane: project.id, role: "lead" },
      cwd: "/fixture/Studio", createdAt: now, updatedAt: now, pendingPermissions: [], requiresAttention: false,
    },
  ];
  const allItems = buildFixture(80);
  const statusPosts = [];
  const sentMessages = [];
  let failPath = null;
  let statusDelayMs = 0;
  let failSortStatus = false;

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const errors = [];
    const { page } = await openPage({
      label: "darkroom-sort",
      url: null,
      contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.skin", "final-mock");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));`,
      routes: (context) => context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/api/teams") return route.fulfill({ json: TEAMS_REGISTRY });
        if (url.pathname === "/__vibesquad/health") return route.fulfill({ json: { ok: true, role: "owner" } });
        if (url.pathname === "/__vibesquad/runner/status") return route.fulfill({ json: { enabled: true } });
        if (url.pathname === "/__vibesquad/runner/events") {
          return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ kind: "roster", agents })}\n\n` });
        }
        if (url.pathname.endsWith("/input")) {
          sentMessages.push({ path: url.pathname, body: route.request().postData() });
          return route.fulfill({ json: { ok: true } });
        }
        if (url.pathname === "/__vibesquad/files") {
          return route.fulfill({ json: { cwd: "/fixture/Studio", files: [], truncated: false } });
        }
        if (url.pathname === "/__vibesquad/darkroom/status") {
          const data = route.request().postDataJSON();
          statusPosts.push(data);
          if (statusDelayMs > 0) await new Promise((r) => setTimeout(r, statusDelayMs));
          if (failSortStatus) {
            return route.fulfill({ status: 400, json: { ok: false, error: "Invalid Darkroom request or inaccessible asset" } });
          }
          if (failPath && Array.isArray(data.items)) {
            const bad = data.items.filter((i) => i.path === failPath);
            if (bad.length) {
              const okCount = data.items.length - bad.length;
              return route.fulfill({
                json: {
                  ok: okCount > 0,
                  updatedCount: okCount,
                  failed: bad.map((i) => ({ source: i.source, path: i.path, error: "file not found" })),
                },
              });
            }
          }
          return route.fulfill({ json: { ok: true, updatedCount: data.items?.length ?? 1 } });
        }
        if (url.pathname === "/__vibesquad/darkroom/generated") {
          const offset = Number(url.searchParams.get("offset") ?? "0");
          const limit = Number(url.searchParams.get("limit") ?? "1000");
          const slice = allItems.slice(offset, offset + limit);
          const hasMore = offset + slice.length < allItems.length;
          return route.fulfill({
            json: {
              items: slice,
              total: allItems.length,
              offset,
              limit,
              hasMore,
              nextOffset: hasMore ? offset + slice.length : null,
              counts: { generated: allItems.length, scratch: 0, repoScratch: 0 },
              verdicts: {},
              truncated: false,
              skippedFolders: [],
            },
          });
        }
        if (url.pathname === "/__vibesquad/darkroom/asset") {
          const idx = Math.abs((url.searchParams.get("path") ?? "").length) % spriteBytes.length;
          return route.fulfill({ contentType: "image/png", body: spriteBytes[idx] });
        }
        if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
        if (url.pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
        return route.continue();
      }),
      defaultTimeout: 15_000,
    });
    page.on("pageerror", (e) => errors.push(e.message));

    await page.goto(`${baseUrl}/?team=${project.id}`, { waitUntil: "domcontentloaded" });
    await page.locator("#station-tab-darkroom").click();
    await page.getByTestId("dr-browse").waitFor();

    // Large project defaults to To review with groups collapsed except first, and templates collapsed
    const groupButtons = page.locator(".dr-browse-group-toggle");
    assert.equal(await groupButtons.first().getAttribute("aria-expanded"), "true");
    assert.equal(await groupButtons.nth(1).getAttribute("aria-expanded"), "false");
    assert.equal(await page.locator('.dr-browse-group[data-template="true"] .dr-browse-group-toggle').getAttribute("aria-expanded"), "false");

    // Duplicate badge shows 2 copies for shared_hero.png
    await page.getByText("2 copies").waitFor();

    // Search filters by name/folder; typing 'k' or 'x' in search box must NOT trigger sort shortcuts
    const search = page.getByRole("searchbox", { name: "Search name or folder" });
    await search.fill("kx");
    assert.equal(await page.getByTestId("dr-sort-mode").count(), 0);
    await search.fill("box_template");
    await page.getByText("box_template.png").waitFor();
    await search.fill("");

    // Folder jump expands target folder
    await page.locator(".dr-folder-sidebar").getByRole("button", { name: /art\/props/ }).click();
    await page.locator('.dr-browse-group[data-folder-id="art/props"] .dr-browse-group-toggle[aria-expanded="true"]').waitFor();

    // Folder Select all -> bulk Hide -> single Undo restores all
    const propsGroup = page.locator('.dr-browse-group[data-folder-id="art/props"]');
    await propsGroup.getByRole("button", { name: "Select all", exact: true }).click();
    await page.getByTestId("dr-bulk-bar").waitFor();
    assert.match(await page.getByTestId("dr-bulk-bar").textContent(), /20 selected/);
    assert.match(await page.getByTestId("dr-bulk-hide-hint").textContent(), /Hides only\. Files stay\./);
    await page.getByTestId("dr-bulk-bar").getByRole("button", { name: "Hide", exact: true }).click();
    await page.getByRole("button", { name: /Hidden 20/ }).waitFor();

    // Desktop clutter checks: Folders/Close hidden, 4 mode tabs hidden in Review pile, first card starts above y=266
    assert.equal(await page.locator(".dr-browse-folders-toggle").isVisible(), false, "Folders toggle hidden on desktop");
    assert.equal(await page.locator(".dr-folder-sidebar-close").isVisible(), false, "Close button hidden on desktop");
    assert.equal(await page.locator(".dr-mock-modes").count(), 0, "Mode tabs hidden while Review pile is open");
    const firstCardBox = await page.getByTestId("dr-browse-card").first().boundingBox();
    assert.ok(firstCardBox && firstCardBox.y < 266, `Expected first card y < 266 at 1920x1080, got ${firstCardBox?.y}`);

    // Open Hidden filter -> verify Delete preview does NOT send until user presses Send request
    await page.getByRole("button", { name: /Hidden 20/ }).click();
    assert.match(await page.getByTestId("dr-removed-banner").textContent(), /20 hidden/i);
    assert.equal(await page.locator(".dr-browse-card .dr-browse-status").first().textContent(), "Hidden");
    assert.equal(await page.locator(".dr-browse-alert").filter({ hasText: /^(Removed|Hidden):/ }).count(), 0, "Hidden count merged into banner");
    await page.getByTestId("dr-removed-banner").getByRole("button", { name: "Ask to delete files…" }).click();
    await page.getByTestId("dr-delete-preview").waitFor();
    assert.equal(sentMessages.length, 0, "Preview must never auto-send");
    const previewText = await page.getByTestId("dr-delete-preview").locator("textarea").inputValue();
    assert.match(previewText, /new branch/);
    assert.match(previewText, /normal review/);
    await page.getByTestId("dr-delete-preview").getByRole("button", { name: "Send request", exact: true }).click();
    assert.equal(sentMessages.length, 1);

    // Undo restores all 20 hidden pictures in one action
    await page.getByRole("button", { name: "Undo", exact: true }).first().click();
    await page.getByRole("button", { name: /Hidden 0/ }).waitFor();

    // Redo filter: mark selected items Redo and verify partial bulk failure names the failed item while rest apply
    await page.getByRole("button", { name: /To review/ }).click();
    await page.locator(".dr-folder-sidebar").getByRole("button", { name: /art\/props/ }).click();
    await propsGroup.getByRole("button", { name: "Select all", exact: true }).click();
    failPath = "art/props/piece_0001.png";
    await page.getByTestId("dr-bulk-bar").getByRole("button", { name: "Redo", exact: true }).click();
    await page.getByLabel("Shared redo note").fill("Sharper edges");
    await page.getByRole("button", { name: "Mark redo", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "piece_0001.png" }).waitFor();
    failPath = null;
    await page.getByRole("button", { name: /Redo 19/ }).click();
    await page.getByRole("button", { name: "Undo", exact: true }).first().click();
    await page.getByRole("button", { name: /Redo 0/ }).waitFor();

    // Back to To review -> Enter Sort mode via "Go through them"
    await page.getByRole("button", { name: /To review/ }).click();
    await page.getByTestId("dr-go-through-btn").click();
    await page.getByTestId("dr-sort-mode").waitFor();
    const initialCounter = await page.getByTestId("dr-sort-counter").textContent();
    assert.match(initialCounter, /^1 of 83$/);

    // "To review" appears once in the sort header when filter === item status
    assert.equal(await page.locator(".dr-sort-filter-pill").count(), 0, "Duplicate To review pill omitted");
    // Remove reassurance hint is shown near Remove
    assert.match(await page.locator(".dr-sort-remove-hint").textContent(), /hides only/i);

    // Small 64x64 sprite scales to whole-number integer factor > 1x in Fit mode, and 1x/Fit toggle works
    const img = page.locator(".dr-sort-media").first();
    await img.waitFor();
    await page.waitForFunction(() => {
      const el = document.querySelector(".dr-sort-media");
      return el && Number(el.getAttribute("data-scale")) > 1;
    });
    const fitScale = Number(await img.getAttribute("data-scale"));
    assert.ok(Number.isInteger(fitScale) && fitScale > 1, `Expected integer scale > 1, got ${fitScale}`);
    await page.getByRole("group", { name: "Picture size" }).getByRole("button", { name: "1x", exact: true }).click();
    assert.equal(await img.getAttribute("data-scale"), "1");
    await page.getByRole("group", { name: "Picture size" }).getByRole("button", { name: "Fit", exact: true }).click();
    assert.ok(Number(await img.getAttribute("data-scale")) > 1);

    // ArrowRight moves to 2 of 83; K keeps and stays at 2 of 82; X removes and stays at 2 of 81; U undoes back to 82
    await page.keyboard.press("ArrowRight");
    assert.match(await page.getByTestId("dr-sort-counter").textContent(), /^2 of 83$/);
    await page.keyboard.press("k");
    await page.waitForFunction(() => document.querySelector('[data-testid="dr-sort-counter"]')?.textContent === "2 of 82");
    await page.locator(".dr-sort-btn-undo:not([disabled])").waitFor();
    await page.keyboard.press("x");
    await page.waitForFunction(() => document.querySelector('[data-testid="dr-sort-counter"]')?.textContent === "2 of 81");
    await page.locator(".dr-sort-btn-undo:not([disabled])").waitFor();
    await page.keyboard.press("u");
    await page.waitForFunction(() => document.querySelector('[data-testid="dr-sort-counter"]')?.textContent?.endsWith(" of 82"));
    await page.locator(".dr-sort-btn-undo:not([disabled])").waitFor();

    // Fast keys queue: 3 rapid presses during slow 120ms saves all apply in order with zero lost keys
    statusDelayMs = 120;
    const beforeFast = statusPosts.length;
    await page.keyboard.press("k");
    await page.keyboard.press("k");
    await page.keyboard.press("x");
    await page.waitForFunction(() => document.querySelector('[data-testid="dr-sort-counter"]')?.textContent?.endsWith(" of 79"), undefined, { timeout: 10_000 });
    statusDelayMs = 0;
    assert.equal(statusPosts.length - beforeFast, 3, "All 3 fast keys should have been saved");
    const last3Verdicts = statusPosts.slice(-3).map((p) => p.verdict);
    assert.deepEqual(last3Verdicts, ["PASS", "PASS", "REMOVED"]);

    // R opens inline Redo note box inside sort mode (never leaves sort mode or claims Overlord was asked)
    await page.keyboard.press("r");
    await page.getByTestId("dr-sort-inline-redo").waitFor();
    await page.getByLabel("Redo note").fill("kxu fix lines");
    // Esc inside inline redo cancels without leaving sort mode
    await page.keyboard.press("Escape");
    assert.equal(await page.getByTestId("dr-sort-inline-redo").count(), 0);
    await page.getByTestId("dr-sort-mode").waitFor();
    assert.match(await page.getByTestId("dr-sort-counter").textContent(), / of 79$/);
    // R -> Enter marks Redo with note and advances while staying in sort mode
    await page.keyboard.press("r");
    await page.getByTestId("dr-sort-inline-redo").waitFor();
    await page.getByLabel("Redo note").fill("sharper rim");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector('[data-testid="dr-sort-counter"]')?.textContent?.endsWith(" of 78"));
    await page.getByTestId("dr-sort-mode").waitFor();
    const redoAlert = await page.getByTestId("dr-sort-alert").textContent();
    assert.doesNotMatch(redoAlert ?? "", /overlord/i);

    // Server 400 error in sort mode shows alert visibly instead of failing silently
    failSortStatus = true;
    await page.keyboard.press("k");
    await page.locator('[data-testid="dr-sort-alert"][role="alert"]').waitFor();
    assert.match(await page.getByTestId("dr-sort-counter").textContent(), / of 78$/);
    failSortStatus = false;

    // Annotate button still opens the full stage editor; Esc returns to sort mode
    await page.getByRole("button", { name: "Annotate", exact: true }).click();
    await page.getByTestId("darkroom-stage").waitFor();
    await page.keyboard.press("Escape");
    await page.getByTestId("dr-sort-mode").waitFor();

    // Esc leaves Sort mode back to the grid
    await page.keyboard.press("Escape");
    await page.getByTestId("dr-browse").waitFor();

    // Check viewports: 1366x768, 1920x1080, 2560x1440, 390x844 (phone)
    for (const vp of [
      { width: 1366, height: 768 },
      { width: 1920, height: 1080 },
      { width: 2560, height: 1440 },
    ]) {
      await page.setViewportSize(vp);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert.equal(overflow, false, `No horizontal overflow at ${vp.width}x${vp.height}`);
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${baseUrl}/?team=${project.id}&dr=${project.id}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("dr-browse").waitFor();
    const phoneCard = page.getByTestId("dr-browse-card").first();
    const checkBox = await phoneCard.locator(".dr-browse-check").boundingBox();
    const keepBox = await phoneCard.locator(".dr-browse-quick button", { hasText: "Keep" }).boundingBox();
    const removeBox = await phoneCard.locator(".dr-browse-quick button", { hasText: "Hide" }).boundingBox();
    assert.ok(checkBox && checkBox.height >= 44 && checkBox.width >= 44, `Phone select box < 44px: ${JSON.stringify(checkBox)}`);
    assert.ok(keepBox && keepBox.height >= 44, `Phone Keep button < 44px: ${JSON.stringify(keepBox)}`);
    assert.ok(removeBox && removeBox.height >= 44, `Phone Hide button < 44px: ${JSON.stringify(removeBox)}`);
    await page.getByTestId("dr-go-through-btn").click();
    await page.getByTestId("dr-sort-mode").waitFor();
    const phoneOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(phoneOverflow, false, "No horizontal overflow on phone sort mode 390x844");
    assert.equal(await page.getByRole("button", { name: /Keep/ }).isVisible(), true);
    assert.equal(await page.getByRole("button", { name: /Hide/ }).isVisible(), true);
    assert.equal(await page.getByRole("button", { name: /Redo/ }).isVisible(), true);
    await page.keyboard.press("Escape");

    assert.deepEqual(errors, []);
  });
});

test("Darkroom 5,000-item fixture virtualizes DOM and stays responsive", { skip }, async (t) => {
  const now = new Date().toISOString();
  const agents = [
    {
      id: "rn-lead", title: "Overlord", provider: "fixture", model: null, status: "idle",
      labels: { team: project.id, lane: project.id, role: "lead" },
      cwd: "/fixture/Studio", createdAt: now, updatedAt: now, pendingPermissions: [], requiresAttention: false,
    },
  ];
  const bigItems = buildFixture(5000);

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    await openPage({
      label: "darkroom-5000",
      url: null,
      contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.skin", "final-mock");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));`,
      routes: (context) => context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/api/teams") return route.fulfill({ json: TEAMS_REGISTRY });
        if (url.pathname === "/__vibesquad/health") return route.fulfill({ json: { ok: true, role: "owner" } });
        if (url.pathname === "/__vibesquad/runner/status") return route.fulfill({ json: { enabled: true } });
        if (url.pathname === "/__vibesquad/runner/events") {
          return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ kind: "roster", agents })}\n\n` });
        }
        if (url.pathname === "/__vibesquad/files") {
          return route.fulfill({ json: { cwd: "/fixture/Studio", files: [], truncated: false } });
        }
        if (url.pathname === "/__vibesquad/darkroom/generated") {
          const offset = Number(url.searchParams.get("offset") ?? "0");
          const limit = Number(url.searchParams.get("limit") ?? "1000");
          const slice = bigItems.slice(offset, offset + limit);
          const hasMore = offset + slice.length < bigItems.length;
          return route.fulfill({
            json: {
              items: slice,
              total: bigItems.length,
              offset,
              limit,
              hasMore,
              nextOffset: hasMore ? offset + slice.length : null,
              counts: { generated: bigItems.length, scratch: 0, repoScratch: 0 },
              verdicts: {},
              truncated: false,
              skippedFolders: [],
            },
          });
        }
        if (url.pathname === "/__vibesquad/darkroom/asset") {
          return route.fulfill({ contentType: "image/png", body: spriteBytes[0] });
        }
        if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
        if (url.pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
        return route.continue();
      }),
      defaultTimeout: 20_000,
    }).then(async ({ page }) => {
      await page.goto(`${baseUrl}/?team=${project.id}`, { waitUntil: "domcontentloaded" });
      await page.locator("#station-tab-darkroom").click();
      await page.getByTestId("dr-browse").waitFor();

      // Confirm all 5,000+ items are loaded without truncation warning
      await page.getByRole("button", { name: /To review 5003/ }).waitFor();
      assert.equal(await page.getByTestId("dr-skipped-warning").count(), 0);

      // Virtualization: rendered DOM cards are far fewer than the 1,250 items in the open folder
      const cardCount = await page.getByTestId("dr-browse-card").count();
      assert.ok(cardCount > 0 && cardCount < 160, `expected virtualized slice, got ${cardCount}`);

      // Scrolling down mounts new rows smoothly
      await page.getByTestId("dr-browse-scroll").evaluate((el) => { el.scrollTop = 10_000; });
      await page.waitForTimeout(200);
      const scrolledCount = await page.getByTestId("dr-browse-card").count();
      assert.ok(scrolledCount > 0 && scrolledCount < 160, `expected virtualized slice after scroll, got ${scrolledCount}`);
    });
  });
});
