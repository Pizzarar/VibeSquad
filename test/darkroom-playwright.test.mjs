import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { PNG } from "pngjs";
import { handleFileList, handleFsRead } from "../server/file-search.mjs";
import { findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const project = {
  id: "vibesquad", name: "VibeSquad", color: "#b07cf5", paths: ["VibeSquad"],
  lanes: [{ id: "vibesquad", name: "VibeSquad", hub: true, paths: ["VibeSquad"] }],
};

const sendJson = (_res, status, json) => ({ status, json });
const zoomText = (page) => page.getByLabel("Zoom level").textContent();
const imageBounds = (page) => page.locator(".dr-stage-image").boundingBox();

function silentWav(seconds) {
  const rate = 8000;
  const bytes = Buffer.alloc(44 + seconds * rate, 128);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24);
  bytes.writeUInt32LE(rate, 28);
  bytes.writeUInt16LE(1, 32);
  bytes.writeUInt16LE(8, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  return bytes;
}

test("Darkroom project and generated media support navigation, annotations, crops, and dispatch", async (t) => {
  const pw = resolvePlaywright({ npx: false });
  const exe = findBrowser();
  assert.ok(pw?.chromium && exe, "Playwright and a Chromium browser are required for the Darkroom smoke test");
  const cwd = await mkdtemp(join(tmpdir(), "vs-darkroom-browser-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, "art"));
  await writeFile(join(cwd, "art", "frame.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><rect x="12" y="12" width="100" height="56" fill="teal"/></svg>');
  const audioBytes = silentWav(20);
  await writeFile(join(cwd, "example.wav"), audioBytes);
  await writeFile(join(cwd, "art", "other.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"/>');
  await writeFile(join(cwd, "art", "darkroom-board.json"), JSON.stringify({ slots: [
    { title: "Pack Mule", kind: "cast", brief: "A patient mule" },
    { title: "Frame", kind: "ui" },
  ] }));
  const now = new Date().toISOString();
  const generated = {
    source: "generated", path: "lighttable/D4b/ink + dusk.png", name: "ink + dusk.png", ext: "png",
    size: 0, modifiedAt: now, lane: "lighttable", unit: "D4b", round: 2, kind: "cast",
    verdict: "PASS", tags: ["edge detail"], prompt: "Ink against frosted glass", promotedTo: "art/frame.svg",
  };
  const draft = { ...generated, path: "lighttable/D4b/AI_gemini_2026-12-14_Dockmaster_Boss_v2.png",
    verdict: undefined, promotedTo: undefined };
  const alternate = { ...draft, path: "lighttable/D4b/AI_codex_2026-12-14_Dockmaster_Boss_v3.png",
    modifiedAt: "2026-12-14T00:00:00Z", size: 1048576 };
  const pinned = { ...alternate, path: "lighttable/D4b/Dockmaster_Boss_duet.png", pinned: true, verdict: "REJECTED" };
  const pruned = { ...alternate, path: "lighttable/D4b/Dockmaster_Boss_r4.png", takeLabel: "r4", pruned: true };
  const persisted = { source: "generated", path: "lighttable/D4b/lobby.wav", kind: "office" };
  const prunedAudio = { ...persisted, path: "lighttable/D4b/deleted.wav", pruned: true };
  const history = { ...generated, path: "lighttable/D4b/delisted.png", pruned: true, promotedTo: undefined };
  const trash = { ...draft, path: "lighttable/D4b/Bunker_Hall.png", kind: "office" };
  const legacyItems = [
    { source: "scratch", path: "scratch.webm", size: 1048576 },
    { source: "scratch", path: "scratch-second.webm", size: 1048576 },
    { source: "repo-scratch", path: "repo-scratch.webm" },
  ];
  const png = new PNG({ width: 160, height: 100 });
  png.data.fill(255);
  const pngBytes = PNG.sync.write(png);
  generated.size = pngBytes.length;
  const agents = ["Art Director", "Art Painter", "Lead"].map((profile, index) => ({
    id: `rn-test-${index}`, title: `Test ${profile}`, provider: "fixture", model: null, status: "idle",
    labels: {
      team: project.id, lane: project.id, role: index === 2 ? "lead" : "worker", profile,
      ...(index === 2 ? { "needs-you": "Review the project" } : {}),
    },
    cwd, createdAt: now, updatedAt: now, pendingPermissions: [], requiresAttention: false,
  }));
  const requests = [];
  let mediaRequests = 0;
  let generatedRequests = 0;
  let noiseRequests = 0;
  let historyReads = 0;
  let alternateReads = 0;
  const mutations = [];
  const noise = { source: "repo-scratch", path: "shots/noisy.webm" };
  const retry = Promise.withResolvers();
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 75000, chromium: pw.chromium, exe, ensure: null }, async ({ baseUrl, openPage }) => {
    const errors = [];
    const { page } = await openPage({
      label: "darkroom",
      contextOptions: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibeMigratedNormal", "1");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring" }));`,
      routes: (context) => context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        const req = { url: url.pathname + url.search, method: route.request().method() };
        if (url.pathname === "/__vibesquad/runner/status") return route.fulfill({ json: { enabled: true } });
        if (url.pathname === "/__vibesquad/runner/events") {
          return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ kind: "roster", agents })}\n\n` });
        }
        if (url.pathname.endsWith("/input")) {
          const body = route.request().postDataJSON();
          if (body.text.includes("Generate a take for this Darkroom art slot")) {
            requests.push({ path: url.pathname, body });
            return route.fulfill({ json: { ok: true } });
          }
          requests.push({ path: url.pathname, body });
          if (requests.length === 1 || body.text.includes("First shadow note")) {
            return route.fulfill({ status: 503, json: { error: "Runner unavailable" } });
          }
          await retry.promise;
          return route.fulfill({ json: { ok: true } });
        }
        if (url.pathname === "/__vibesquad/first-run/status") return route.fulfill({ status: 404 });
        if (url.pathname === "/__vibesquad/log") return route.fulfill({ json: [] });
        if (url.pathname === "/api/teams") return route.fulfill({ json: { teams: [project], revision: "darkroom" } });
        if (url.pathname.startsWith("/api/storybook/")) return route.fulfill({ status: 404 });
        if (url.pathname === "/__vibesquad/files") {
          assert.equal(url.searchParams.get("media"), "1");
          mediaRequests += 1;
          if (mediaRequests === 1) return route.fulfill({ contentType: "text/html", body: "<!doctype html>" });
          if (mediaRequests === 2) return route.fulfill({ contentType: "application/json", body: "{" });
          return route.fulfill(await handleFileList(req, {}, [cwd], sendJson, (id) => id === project.id ? cwd : undefined));
        }
        if (/^\/__vibesquad\/darkroom\/(status|pin|prune)$/.test(url.pathname)) {
          const body = route.request().postDataJSON();
          mutations.push({ path: url.pathname, body });
          assert.equal(body.project, basename(cwd));
          assert.equal(body.cwd, cwd);
          return route.fulfill({ json: { ok: true, reclaimedBytes: body.items?.length === 2 ? 2097152 : 4096 } });
        }
        if (url.pathname === "/__vibesquad/darkroom/generated" || url.pathname === "/__vibesquad/darkroom/asset") {
          assert.equal(url.searchParams.get("project"), basename(cwd));
          assert.equal(url.searchParams.get("cwd"), cwd);
          if (url.pathname.endsWith("/generated")) {
            generatedRequests += 1;
            if (generatedRequests === 1) return route.fulfill({ status: 503 });
            const includeNoise = url.searchParams.get("includeNoise") === "1";
            if (includeNoise) noiseRequests++;
            return route.fulfill({ json: {
              items: [generated, draft, alternate, pinned, pruned, trash, persisted, prunedAudio, history, ...legacyItems, ...(includeNoise ? [noise] : [])],
              verdicts: { ["generated:" + persisted.path]: "PASS" }, truncated: false,
            } });
          }
          assert.equal(url.searchParams.get("source"), "generated");
          const path = url.searchParams.get("path");
          if (path === persisted.path) return route.fulfill({ contentType: "audio/wav", body: audioBytes });
          if (path === history.path || path === pruned.path) historyReads++;
          if (path === alternate.path) alternateReads++;
          assert.ok([generated.path, draft.path, alternate.path, pinned.path, trash.path].includes(path), path);
          return route.fulfill({ contentType: "image/png", body: pngBytes });
        }
        if (url.pathname === "/__vibesquad/fs/read") {
          const headers = {};
          const res = { setHeader: (key, value) => { headers[key] = value; } };
          res.end = (body) => route.fulfill({ status: res.statusCode, headers, body });
          return handleFsRead(req, res, [cwd], (_res, status, json) => route.fulfill({ status, json }));
        }
        if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
        return route.continue();
      }),
      url: null,
      defaultTimeout: 10000,
    });
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`${baseUrl}/?team=${project.id}`, { waitUntil: "domcontentloaded" });
    const tab = page.getByTestId("project-tab-darkroom");
    await tab.click();
    await page.waitForURL(/dr=vibesquad/);
    assert.equal(await page.getByTestId("project-tab-storybook").count(), 0);
    // Light theme: boring.css loads after darkroom.css and its lilac active pill must not win here.
    const pillStyle = await page.evaluate(() => {
      const root = document.documentElement;
      root.dataset.vibe = "boring";
      root.dataset.theme = "light";
      const pill = document.querySelector('[data-testid="project-tab-darkroom"]');
      const style = getComputedStyle(pill);
      return { color: style.color, boxShadow: style.boxShadow, className: pill.className, theme: root.dataset.theme };
    });
    assert.equal(pillStyle.theme, "light");
    assert.match(pillStyle.className, /\bon\b/);
    assert.equal(pillStyle.color, "rgb(79, 214, 207)");
    assert.notEqual(pillStyle.color, "rgb(29, 26, 36)");
    assert.equal(pillStyle.boxShadow, "none");
    await page.evaluate(() => {
      document.documentElement.dataset.vibe = "boring";
      delete document.documentElement.dataset.theme;
    });
    const board = page.getByRole("region", { name: "Art Board" });
    const status = (name) => board.getByRole("button", { name: new RegExp("^" + name + " \\d+$") });
    const card = (name) => board.getByRole("button", { name, exact: true });
    const mediaError = board.getByRole("alert");
    const retryMedia = board.getByRole("button", { name: "Retry", exact: true });
    const backToBoard = page.getByRole("button", { name: "← Board", exact: true });
    for (const attempt of [1, 2]) {
      await mediaError.waitFor();
      assert.equal(await mediaError.textContent(), "Could not load project media.");
      assert.equal(mediaRequests, attempt);
      await retryMedia.click();
    }
    await mediaError.waitFor();
    assert.equal(await mediaError.textContent(), "Could not load generated media.");
    await retryMedia.click();
    await card("Dockmaster Boss").waitFor();
    assert.equal(await retryMedia.count(), 0);
    assert.equal(mediaRequests, 3);
    assert.equal(noiseRequests, 0);
    assert.match(await status("Needs Review").textContent(), /2$/);
    const grid = board.locator(".dr-board-grid");
    assert.ok((await grid.boundingBox()).width > 1150);
    const tile = await card("Dockmaster Boss").boundingBox();
    assert.ok(tile.width >= 180 && tile.width <= 220);
    assert.ok(tile.height > 145);
    for (const theme of ["dark", "light"]) {
      await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
      assert.equal(await status("Needs Review").evaluate((button) => getComputedStyle(button).color),
        theme === "light" ? "rgb(0, 106, 104)" : "rgb(79, 214, 207)");
      assert.equal(await status("Needs Review").getAttribute("aria-pressed"), "true");
    }
    const dock = page.getByRole("region", { name: "Audio Dock" });
    const player = dock.locator("audio");
    const list = dock.getByRole("button", { name: "▲ List" });
    const audioSearch = dock.getByRole("searchbox", { name: "Search audio tracks" });
    await dock.getByText("♫ Audio (2)", { exact: true }).waitFor();
    assert.equal(await list.getAttribute("aria-expanded"), "false");
    assert.equal(await audioSearch.count(), 0);
    await dock.getByText("0:00 / 0:00", { exact: true }).waitFor();

    for (const [width, height, zoom] of [[1280, 800, 1], [1920, 1080, 1], [3840, 2160, 1.2]]) {
      await page.setViewportSize({ width, height });
      for (const theme of ["dark", "light"]) {
        await page.evaluate(({ theme, zoom }) => {
          document.documentElement.dataset.theme = theme;
          document.documentElement.style.zoom = zoom;
        }, { theme, zoom });
        const layout = await dock.evaluate((el) => {
          const box = el.getBoundingClientRect();
          const grid = document.querySelector(".dr-board-scroll").getBoundingClientRect();
          return { height: box.height, bottom: box.bottom, top: box.top, gridBottom: grid.bottom,
            width: box.width, color: getComputedStyle(el).color, fits: el.scrollWidth === el.clientWidth };
        });
        assert.ok(Math.abs(layout.height - 40 * zoom) < 2, JSON.stringify(layout));
        assert.ok(Math.abs(layout.bottom - height) < 2 && Math.abs(layout.width - width) < 2);
        assert.ok(layout.gridBottom <= layout.top && layout.fits);
        assert.equal(layout.color, theme === "light" ? "rgb(36, 25, 52)" : "rgb(247, 240, 255)");
      }
    }
    await page.evaluate(() => { document.documentElement.style.zoom = ""; });
    await page.setViewportSize({ width: 1280, height: 800 });
    await dock.getByRole("button", { name: "Play audio" }).click();
    await dock.getByRole("button", { name: "Pause audio" }).waitFor();
    await page.waitForFunction(() => document.querySelector(".dr-audio-dock audio").duration === 20);
    const originalPlayer = await player.elementHandle();
    const firstSrc = await player.getAttribute("src");
    await list.click();
    await audioSearch.fill("deleted");
    await dock.getByText("No matching tracks.").waitFor();
    await audioSearch.fill("lobby");
    assert.equal(await dock.getByRole("button", { name: "Play Example", exact: true }).count(), 0);
    const lobby = dock.getByRole("button", { name: "Play Lobby", exact: true });
    assert.equal(await lobby.getAttribute("title"), persisted.path);
    await lobby.click();
    await page.waitForFunction((src) => {
      const audio = document.querySelector(".dr-audio-dock audio");
      return audio.src !== src && !audio.paused && audio.duration === 20;
    }, firstSrc);
    assert.equal(await lobby.getAttribute("aria-pressed"), "true");
    await dock.getByRole("slider", { name: "Audio progress" }).fill("8");
    assert.ok(await player.evaluate((el) => el.currentTime >= 8));
    const lobbySrc = await player.getAttribute("src");
    const assertPlayingThroughNavigation = async () => {
      assert.equal(await player.evaluate((el, original) => el === original && !el.paused, originalPlayer), true);
      assert.equal(await player.getAttribute("src"), lobbySrc);
    };
    await dock.getByRole("button", { name: "▼ Hide" }).click();
    await card("Dockmaster Boss").click();
    await assertPlayingThroughNavigation();
    await page.keyboard.press("2");
    await assertPlayingThroughNavigation();
    const canvas = page.getByTestId("darkroom-stage");
    const annotationPanel = page.getByRole("complementary", { name: "Annotations" });
    const drawer = dock.locator(".dr-audio-drawer");
    await canvas.waitFor();
    for (const theme of ["light", "dark"]) {
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      const canvasBefore = await canvas.boundingBox();
      const panelBefore = await annotationPanel.boundingBox();
      const dockBefore = await dock.boundingBox();
      await list.click();
      assert.deepEqual(await canvas.boundingBox(), canvasBefore);
      assert.deepEqual(await annotationPanel.boundingBox(), panelBefore);
      assert.deepEqual(await dock.boundingBox(), dockBefore);
      const overlay = await drawer.boundingBox();
      assert.ok(overlay.y < dockBefore.y);
      assert.equal(await drawer.evaluate(el => getComputedStyle(el).position), "absolute");
      await dock.getByRole("button", { name: "▼ Hide" }).click();
    }
    await page.getByRole("button", { name: "Pin", exact: true }).click();
    await page.locator(".dr-stage-image").waitFor({ state: "visible" });
    await page.getByTestId("darkroom-stage").click();
    const deletePin = page.getByRole("button", { name: "Delete #1 Pin", exact: true });
    await deletePin.waitFor();
    await assertPlayingThroughNavigation();
    await deletePin.click();
    await page.getByRole("button", { name: "← Board", exact: true }).click();
    await status("Good").click();
    await assertPlayingThroughNavigation();
    await dock.getByRole("button", { name: "Pause audio" }).click();
    await status("Good").click();
    await card("Frame").waitFor();
    assert.equal(await card("Lobby").count(), 0);
    assert.equal(await card("Dockmaster Boss").count(), 0);
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await page.waitForURL((url) => !url.searchParams.has("dr"));
    await page.getByTestId("project-tab-code").waitFor();
    await page.goForward();
    await board.waitFor();
    await page.keyboard.press("Escape");
    await page.waitForURL((url) => !url.searchParams.has("dr"));
    await page.keyboard.press("Control+k");
    const palette = page.getByRole("dialog", { name: "Command palette" });
    await palette.locator("input").fill("Open Darkroom");
    await palette.getByText("Open Darkroom: VibeSquad", { exact: true }).click();
    await board.waitFor();
    await page.keyboard.press("Control+k");
    await palette.locator("input").fill("VibeSquad squad team");
    await page.keyboard.press("Enter");
    await page.waitForURL((url) => !url.searchParams.has("dr"));
    await page.locator(".boring-station-bar").waitFor();
    await tab.click();
    await status("Good").click();
    await card("Frame").waitFor();
    assert.equal(await card("Example").count(), 0);
    await board.getByRole("combobox", { name: "Kind" }).selectOption("image");
    await card("Frame").click();
    const stage = page.getByTestId("darkroom-stage");
    await page.getByRole("button", { name: "100%", exact: true }).click();
    await page.getByRole("button", { name: "Send image", exact: true }).waitFor();
    assert.equal(await zoomText(page), "100%");
    assert.equal((await imageBounds(page)).width, 160);
    const { x, y, width, height } = await stage.boundingBox();
    await page.mouse.move(x + width / 2, y + height / 2);
    await page.mouse.wheel(0, -180);
    await page.waitForFunction(() => parseInt(document.querySelector("output[aria-label='Zoom level']").textContent) > 100);

    await page.getByRole("button", { name: "Box", exact: true }).click();
    await page.mouse.move(x + width / 2, y + height / 2);
    const before = await imageBounds(page);
    await page.mouse.down({ button: "middle" });
    await page.mouse.move(x + width / 2 + 45, y + height / 2 + 32, { steps: 4 });
    await page.mouse.up({ button: "middle" });
    const after = await imageBounds(page);
    assert.ok(Math.abs(after.x - before.x - 45) < 1);
    assert.ok(Math.abs(after.y - before.y - 32) < 1);

    await stage.focus();
    await page.keyboard.down("Space");
    await page.mouse.down();
    await page.mouse.move(x + width / 2 + 65, y + height / 2 + 62, { steps: 4 });
    await page.mouse.up();
    await page.keyboard.up("Space");
    const spaceDrag = await imageBounds(page);
    assert.ok(Math.abs(spaceDrag.x - after.x - 20) < 1);
    assert.ok(Math.abs(spaceDrag.y - after.y - 30) < 1);

    await page.getByRole("button", { name: "200%", exact: true }).click();
    const frame = await imageBounds(page);
    const moveTo = (x, y) => page.mouse.move(frame.x + x * 2, frame.y + y * 2);
    await moveTo(65, 45);
    await page.mouse.down();
    await moveTo(15, 15);
    await page.mouse.up();

    await page.getByRole("button", { name: "Pin", exact: true }).click();
    await moveTo(115, 65);
    await page.mouse.down();
    await page.mouse.up();

    const tray = page.getByRole("complementary", { name: "Annotations" });
    const boxNote = tray.getByRole("textbox", { name: "Fix note for #1 Box" });
    const pinNote = tray.getByRole("textbox", { name: "Fix note for #2 Pin" });
    await boxNote.fill("Brighten the edge.");
    await pinNote.fill("Fix highlight.");
    const cropImages = tray.locator("img.dr-crop");
    await page.waitForFunction(() => {
      const images = [...document.querySelectorAll("img.dr-crop")];
      return images.length === 2 && images.every((img) => img.complete && img.naturalWidth > 0);
    });
    assert.equal(await cropImages.count(), 2);

    const trayBox = tray.getByRole("button", { name: "#1 Box", exact: true });
    const stageBox = stage.getByRole("button", { name: "#1 Box", exact: true });
    await trayBox.click();
    assert.equal(await stageBox.getAttribute("aria-pressed"), "true");
    await stage.getByRole("button", { name: "#2 Pin", exact: true }).locator(".dr-badge rect").click();
    assert.equal(await tray.getByRole("button", { name: "#2 Pin", exact: true }).getAttribute("aria-pressed"), "true");

    await page.setViewportSize({ width: 1100, height: 740 });
    await page.getByRole("button", { name: "100%", exact: true }).click();
    const resized = await imageBounds(page);
    const boxOrigin = () => stageBox.locator(".dr-box").evaluate((rect) => {
      const point = new DOMPoint(rect.x.baseVal.value, rect.y.baseVal.value).matrixTransform(rect.getScreenCTM());
      return { x: point.x, y: point.y };
    });
    const resizedBox = await boxOrigin();
    assert.ok(Math.abs(resizedBox.x - resized.x - 15) < 1);
    assert.ok(Math.abs(resizedBox.y - resized.y - 15) < 1);
    await page.mouse.move(resized.x + 130, resized.y + 75);
    await page.mouse.down({ button: "middle" });
    await page.mouse.move(resized.x + 150, resized.y + 65, { steps: 3 });
    await page.mouse.up({ button: "middle" });
    const panned = await imageBounds(page);
    const pannedBox = await boxOrigin();
    assert.ok(Math.abs(panned.x - resized.x - 20) < 1);
    assert.ok(Math.abs(pannedBox.x - panned.x - 15) < 1);
    assert.ok(Math.abs(pannedBox.y - panned.y - 15) < 1);

    await backToBoard.click();
    await card("Other").click();
    assert.equal(await tray.getByRole("textbox").count(), 0);
    await page.keyboard.press("Escape");
    await card("Frame").click();
    assert.equal(await boxNote.inputValue(), "Brighten the edge.");
    await stageBox.waitFor();
    await page.getByRole("button", { name: "Pin", exact: true }).click();
    const restored = await imageBounds(page);
    await page.mouse.click(restored.x + 5, restored.y + 5);
    await tray.getByRole("button", { name: "Delete #3 Pin" }).click();
    assert.equal(await tray.getByRole("button", { name: "Delete #3 Pin" }).count(), 0);
    assert.equal(await pinNote.inputValue(), "Fix highlight.");

    const picker = tray.getByLabel("Send to", { exact: true });
    assert.equal(await picker.inputValue(), agents[1].id);
    assert.deepEqual(await picker.locator("optgroup").evaluateAll(groups => groups.map(group => group.label)), ["Art Agents", "Other Squad agents"]);
    await picker.selectOption(agents[2].id);
    await tray.getByRole("button", { name: "Send with 2 notes" }).waitFor();
    await picker.selectOption(agents[1].id);
    const send = tray.getByRole("button", { name: "Send to Art Agent" });
    await send.click();
    await tray.getByRole("alert").filter({ hasText: "Runner unavailable" }).waitFor();
    assert.equal(await boxNote.inputValue(), "Brighten the edge.");
    await send.click();
    const sending = tray.getByRole("button", { name: "Sending…" });
    await sending.waitFor();
    assert.ok(await sending.isDisabled());
    assert.equal(await sending.evaluate(button => getComputedStyle(button).opacity), "0.4");
    retry.resolve();
    await tray.getByRole("status").filter({ hasText: "Sent to Test Art Painter" }).waitFor();
    assert.equal(requests.length, 2);
    assert.match(requests[0].body.clientMsgId, /^[0-9a-f-]{36}$/i);
    assert.deepEqual(requests[0], requests[1], "retry reuses the original recipient, payload and dedupe ID");
    assert.equal(requests[1].path, "/__vibesquad/runner/agents/rn-test-1/input");
    const { text, images } = requests[1].body;
    assert.match(text, /## Darkroom annotations[\s\S]*art\/frame.svg/);
    assert.match(text, /#1 Box[\s\S]*bbox \(x=15, y=15, width=50, height=30\)[\s\S]*Brighten the edge/);
    assert.match(text, /#2 Pin[\s\S]*point \(x=115, y=65\)[\s\S]*Fix highlight/);
    assert.deepEqual(images.map(({ data, mimeType }) => {
      assert.equal(mimeType, "image/png");
      const png = Buffer.from(data, "base64");
      assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      return [png.readUInt32BE(16), png.readUInt32BE(20)];
    }), [[160, 100], [50, 30], [96, 96]]);
    await tray.getByRole("button", { name: "Jump to agent" }).click();
    await page.waitForURL(url => !url.searchParams.has("dr") && url.searchParams.get("agent") === agents[1].id);
    await page.locator('[data-testid="boring-agent-header"][data-agent-id="rn-test-1"]').waitFor();
    assert.equal(await board.count(), 0);
    await tab.click();
    await page.getByRole("button", { name: "1 needs you", exact: true }).waitFor();
    await board.getByRole("group", { name: "Tile size" }).getByRole("button", { name: "L", exact: true }).click();
    await status("Good").click();
    await card("Frame").click();
    await page.getByRole("button", { name: "1 needs you", exact: true }).click();
    await page.waitForURL(url => !url.searchParams.has("dr") && url.searchParams.get("view") === "decisions");
    await page.getByTestId("boring-decision-desk").waitFor();
    await page.getByRole("button", { name: "Projects", exact: true }).click();
    await page.locator("#station-projects-list").getByRole("button", { name: project.name, exact: true }).click();
    await tab.click();
    await grid.waitFor();
    assert.equal(await grid.getAttribute("data-size"), "L");
    await board.getByRole("group", { name: "Tile size" }).getByRole("button", { name: "M", exact: true }).click();
    const search = board.getByRole("searchbox");
    await status("Good").click();
    await search.fill("missing fixture");
    await board.getByText("No matching art.").waitFor();
    for (const query of ["cast", "pass", "edge detail", "frosted glass", "r2"]) {
      await search.fill(query);
      await card("Ink + Dusk").waitFor();
    }
    await card("Ink + Dusk").click();
    await page.locator(".dr-manifest").getByText("lighttable · D4b · r2 · PASS").waitFor();
    assert.equal(await page.locator(".dr-source-badge").evaluate((element) => getComputedStyle(element).borderRadius), "999px");
    await page.getByRole("button", { name: "100%", exact: true }).click();
    await page.waitForFunction(() => document.querySelector(".dr-stage-image")?.naturalWidth === 160);
    const generatedFrame = await imageBounds(page);
    await page.getByRole("button", { name: "Box", exact: true }).click();
    await page.mouse.move(generatedFrame.x + 10, generatedFrame.y + 10);
    await page.mouse.down();
    await page.mouse.move(generatedFrame.x + 50, generatedFrame.y + 35);
    await page.mouse.up();
    await page.getByRole("button", { name: "Pin", exact: true }).click();
    await page.mouse.click(generatedFrame.x + 100, generatedFrame.y + 60);
    await boxNote.fill("First shadow note");
    await cropImages.nth(1).waitFor();
    await page.waitForFunction(() => [...document.querySelectorAll(".dr-crop")].every(img => img.naturalWidth > 0));
    await send.click();
    await tray.getByRole("alert").filter({ hasText: "Runner unavailable" }).waitFor();
    const failedGenerated = requests.at(-1).body;
    assert.match(failedGenerated.text, /First shadow note/);
    await boxNote.fill("Refine the shadow.");
    await send.click();
    await tray.getByRole("status").filter({ hasText: "Sent to Test Art Painter" }).waitFor();
    assert.notEqual(requests.at(-1).body.clientMsgId, failedGenerated.clientMsgId, "edited annotations start a distinct send");
    assert.match(requests.at(-1).body.text, /\*\*Source:\*\* generated/);
    assert.match(requests.at(-1).body.text, /Refine the shadow/);
    await page.getByRole("button", { name: "Promoted to art/frame.svg" }).click();
    await page.getByText("art/frame.svg", { exact: true }).waitFor();
    await backToBoard.click();
    assert.equal(await search.inputValue(), "r2");
    await search.clear();
    await status("Needs Review").click();
    const boss = card("Dockmaster Boss");
    const bossCard = board.getByRole("article").filter({ has: page.getByRole("button", { name: "Dockmaster Boss", exact: true }) });
    await boss.click();
    const strip = page.getByRole("group", { name: "Takes", exact: true });
    const triage = page.getByRole("group", { name: "Take triage" });
    const gemini = strip.getByRole("button", { name: /1\s*Gemini/ });
    const codex = strip.getByRole("button", { name: /2\s*Codex/ });
    await gemini.waitFor();
    for (const theme of ["dark", "light"]) {
      await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
      assert.equal(await gemini.evaluate((button) => getComputedStyle(button).color),
        theme === "light" ? "rgb(0, 106, 104)" : "rgb(79, 214, 207)");
    }
    await page.getByRole("button", { name: "200%", exact: true }).click();
    const transform = () => page.locator(".dr-stage-image").evaluate((el) => {
      const { a, e, f } = new DOMMatrix(el.style.transform);
      return { scale: a, x: e, y: f };
    });
    assert.equal(await zoomText(page), "200%");
    const initialTakeBounds = await imageBounds(page);
    const initialTransform = await transform();
    await page.mouse.move(initialTakeBounds.x + 60, initialTakeBounds.y + 60);
    await page.mouse.down();
    await page.mouse.move(initialTakeBounds.x + 91, initialTakeBounds.y + 81);
    await page.mouse.up();
    const locked = await imageBounds(page);
    const lockedTransform = await transform();
    assert.equal(lockedTransform.x - initialTransform.x, 31);
    assert.equal(lockedTransform.y - initialTransform.y, 21);
    await triage.getByRole("button", { name: "✎ Send Fixes" }).click();
    await triage.getByText("Drag a box on the image to mark a fix.").waitFor();
    assert.equal(await page.getByRole("button", { name: "Box", exact: true }).getAttribute("aria-pressed"), "true");
    await page.getByRole("button", { name: "Pin", exact: true }).click();
    await page.mouse.click(locked.x + 50, locked.y + 50);
    await tray.getByRole("textbox", { name: "Fix note for #1 Pin" }).fill("Preserve the profile.");
    await page.keyboard.press("Escape");
    assert.equal(await strip.isVisible(), true);
    await triage.getByRole("button", { name: "✎ Send Fixes" }).click();
    await tray.getByRole("status").filter({ hasText: "Sent to" }).waitFor();
    assert.match(requests.at(-1).body.text, /Preserve the profile/);
    await stage.focus();
    const assertTake = async (button, path) => {
      await page.getByText(path, { exact: true }).waitFor();
      await page.locator(".dr-stage-image").filter({ visible: true }).waitFor();
      assert.equal(await button.getAttribute("aria-pressed"), "true");
      assert.equal(await zoomText(page), "200%");
      assert.deepEqual(await transform(), lockedTransform);
    };
    await page.keyboard.press("2");
    await assertTake(codex, alternate.path);
    assert.equal(await tray.getByRole("textbox").count(), 0);
    await page.keyboard.press("1");
    await assertTake(gemini, draft.path);
    assert.equal(await tray.getByRole("textbox", { name: "Fix note for #1 Pin" }).inputValue(), "Preserve the profile.");
    await page.keyboard.press("ArrowRight");
    await assertTake(codex, alternate.path);
    await gemini.click();
    await assertTake(gemini, draft.path);

    await triage.getByRole("textbox", { name: "Optional take tweak" }).fill("Cooler lighting");
    await triage.getByRole("button", { name: "↻ New Take" }).click();
    await triage.getByRole("status").filter({ hasText: "New take requested" }).waitFor();
    assert.match(requests.at(-1).path, /rn-test-1/);
    assert.match(requests.at(-1).body.text, /Dockmaster Boss[\s\S]*AI_gemini[\s\S]*Cooler lighting/);
    const stageDelete = triage.getByRole("button", { name: "Delete Other 1 Take (1.00 MB)", exact: true });
    const stageConfirm = triage.getByRole("button", { name: "Confirm Delete?", exact: true });
    const beforeStageDelete = mutations.length;
    await stageDelete.click();
    await stageConfirm.waitFor();
    assert.equal(mutations.length, beforeStageDelete);
    await page.keyboard.press("Escape");
    await stageDelete.waitFor();
    assert.equal(await strip.isVisible(), true);
    await stageDelete.click();
    await stageConfirm.waitFor();
    await stageDelete.waitFor({ timeout: 6500 });
    assert.equal(mutations.length, beforeStageDelete);
    await stageDelete.click();
    await stageConfirm.click();
    await triage.getByText("Moved 4.0 KB to trash.").waitFor();
    assert.deepEqual(mutations.at(-1).body.items, [{ source: "generated", path: alternate.path }]);
    const readsBeforePrunedTake = alternateReads;
    await codex.click();
    await page.getByText("Pruned · Metadata only").waitFor();
    assert.equal(alternateReads, readsBeforePrunedTake);
    assert.equal(await page.locator(".dr-stage-image").count(), 0);
    await gemini.click();
    await assertTake(gemini, draft.path);
    await triage.getByRole("button", { name: "★ Pin" }).click();
    await triage.getByText("Pinned.", { exact: true }).waitFor();
    await triage.getByRole("button", { name: "★ Pin" }).click();
    await triage.getByText("Unpinned.", { exact: true }).waitFor();
    await backToBoard.click();
    await boss.hover();
    await bossCard.getByRole("button", { name: "★ Pin" }).click();
    await board.getByText("Pinned.", { exact: true }).waitFor();
    assert.equal(await bossCard.getByRole("button", { name: "★ Pin" }).getAttribute("aria-pressed"), "true");
    await boss.click();
    await triage.getByRole("button", { name: "✓ Good" }).click();
    await triage.getByText("Marked Good.").waitFor();
    assert.equal(await gemini.getAttribute("aria-description"), "Good");
    await backToBoard.click();
    assert.equal(await boss.count(), 0);
    assert.equal(mutations.at(-1).body.verdict, "PASS");
    const hall = card("Bunker Hall");
    await hall.focus();
    const hallCard = board.getByRole("article").filter({
      has: page.getByRole("button", { name: "Bunker Hall", exact: true }),
    });
    const beforeCardDelete = mutations.length;
    await hallCard.getByRole("button", { name: "✕ Delete", exact: true }).click();
    const cardConfirm = hallCard.getByRole("button", { name: "Confirm Delete?", exact: true });
    await cardConfirm.waitFor();
    assert.equal(mutations.length, beforeCardDelete);
    await hall.focus();
    await hallCard.getByRole("button", { name: "✕ Delete", exact: true }).click();
    await cardConfirm.click();
    await board.getByText("Moved 4.0 KB to trash.").waitFor();
    assert.equal(await hall.count(), 0);
    assert.equal(noiseRequests, 0);
    await status("Old / Cleanup").click();
    await card("Noisy").waitFor();
    assert.equal(noiseRequests, 1);
    assert.equal(await board.getByRole("article").filter({ has: page.getByRole("button", { name: "Delisted", exact: true }) }).locator("img").count(), 0);
    assert.equal(await board.getByRole("article").filter({ has: page.getByRole("button", { name: "Bunker Hall", exact: true }) }).locator("img").count(), 0);
    await board.getByRole("checkbox", { name: "scratch.webm · 1.00 MB", exact: true }).check();
    await board.getByRole("checkbox", { name: "scratch-second.webm · 1.00 MB", exact: true }).check();
    const bulkDelete = board.getByRole("button", { name: "Delete Selected (2.00 MB)", exact: true });
    const bulkConfirm = board.getByRole("button", { name: "Confirm Delete?", exact: true });
    const beforeBulkDelete = mutations.length;
    await bulkDelete.click();
    await bulkConfirm.waitFor();
    assert.equal(mutations.length, beforeBulkDelete);
    const second = board.getByRole("checkbox", { name: "scratch-second.webm · 1.00 MB", exact: true });
    await second.uncheck();
    await board.getByRole("button", { name: "Delete Selected (1.00 MB)", exact: true }).waitFor();
    await second.check();
    await bulkDelete.click();
    await bulkConfirm.click();
    await board.getByText("Moved 2.00 MB to trash.").waitFor();
    assert.equal(mutations.at(-1).body.items.length, 2);
    assert.equal(historyReads, 0);
    await status("Missing").click();
    await board.getByText("Pack Mule", { exact: true }).waitFor();
    assert.equal(await board.getByText("Frame", { exact: true }).count(), 0);
    const addSlot = board.getByRole("button", { name: "+ Add Slot", exact: true });
    await addSlot.click();
    await page.getByRole("heading", { name: "Add Missing Art Slot" }).waitFor();
    const anchor = await addSlot.boundingBox();
    const popover = await page.locator("#dr-add-slot").boundingBox();
    assert.ok(Math.abs(popover.y - (anchor.y + anchor.height)) < 16);
    assert.ok(popover.x <= anchor.x + anchor.width && popover.x + popover.width >= anchor.x);
    await page.getByLabel("Title", { exact: true }).fill("Lantern");
    await page.locator("#dr-add-slot").getByLabel("Kind", { exact: true }).fill("cast");
    await page.getByLabel("Brief / notes").fill("A warm brass lantern");
    await page.getByRole("button", { name: "Save slot", exact: true }).click();
    await board.getByRole("article").filter({ hasText: "Lantern" }).getByRole("button", { name: "Generate", exact: true }).click();
    await board.getByText("Sent to Test Art Painter.").waitFor();
    assert.match(requests.at(-1).path, /rn-test-1/);
    assert.match(requests.at(-1).body.text, /Lantern[\s\S]*A warm brass lantern/);
    await page.reload({ waitUntil: "domcontentloaded" });
    await status("Missing").click();
    await board.getByText("Lantern", { exact: true }).waitFor();
    await page.goto(`${baseUrl}/?demo=1&dr=${project.id}`, { waitUntil: "domcontentloaded" });
    await status("Good").click();
    await card("Frame").click();
    const demoSend = tray.getByRole("button", { name: "Send image", exact: true });
    await demoSend.waitFor();
    assert.ok(await demoSend.isDisabled());
    assert.equal(await picker.inputValue(), "demo-art-o");
    assert.deepEqual(await picker.locator('optgroup[label="Art Agents"] option').evaluateAll(options =>
      options.map(option => option.value)), ["demo-art-o", "demo-art-g"]);
    assert.deepEqual(errors, []);
  });
});

test("Darkroom restores contact-sheet scroll and focus after Stage", async (t) => {
  const pw = resolvePlaywright({ npx: false });
  const exe = findBrowser();
  assert.ok(pw?.chromium && exe, "Playwright and a Chromium browser are required for the Darkroom smoke test");
  const filesIn = (folder, count) =>
    Array.from({ length: count }, (_, i) => `${folder}/clip-${String(i).padStart(3, "0")}.webm`);
  const first = filesIn("alpha", 125);
  const second = filesIn("beta", 90);
  const promotedTo = second.at(-1);
  const generated = { source: "generated", path: "draft/clip.webm", promotedTo };
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 75000, chromium: pw.chromium, exe, ensure: null }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      label: "darkroom-batches",
      url: null,
      defaultTimeout: 10000,
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibeMigratedNormal", "1");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring" }));`,
      routes: (context) => context.route("**/*", (route) => {
        const { pathname } = new URL(route.request().url());
        if (pathname === "/__vibesquad/runner/status") return route.fulfill({ json: { enabled: true } });
        if (pathname === "/__vibesquad/runner/events") {
          return route.fulfill({ contentType: "text/event-stream", body: 'data: {"kind":"roster","agents":[]}\n\n' });
        }
        if (pathname === "/__vibesquad/first-run/status") return route.fulfill({ status: 404 });
        if (pathname === "/api/teams") return route.fulfill({ json: { teams: [project], revision: "darkroom" } });
        if (pathname.startsWith("/api/storybook/")) return route.fulfill({ status: 404 });
        if (pathname === "/__vibesquad/files") return route.fulfill({
          json: { cwd: "/fixture/VibeSquad", files: [...first, ...second], truncated: false },
        });
        if (pathname === "/__vibesquad/darkroom/generated") return route.fulfill({
          json: { items: [generated], counts: { generated: 1, scratch: 0, repoScratch: 0 }, truncated: false },
        });
        if (pathname === "/__vibesquad/fs/read") return route.fulfill({ status: 404, json: { error: "not found" } });
        if (pathname === "/__vibesquad/log") return route.fulfill({ json: [] });
        if (pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
        return route.continue();
      }),
    });
    await page.goto(`${baseUrl}/?team=${project.id}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("project-tab-darkroom").click();
    const board = page.getByRole("region", { name: "Art Board" });
    await board.getByRole("button", { name: /^Good / }).click();
    const search = board.getByRole("searchbox");
    const scroll = board.locator(".dr-board-scroll");
    const rows = board.locator(".dr-board-card");
    // Identically named legacy takes collapse even across folders.
    await rows.nth(125).waitFor();
    assert.equal(await page.getByRole("region", { name: "Audio Dock" }).count(), 0);
    assert.equal(await rows.count(), 126);
    await search.fill("clip");
    const last = board.getByRole("button", { name: "Clip 124", exact: true });
    await last.scrollIntoViewIfNeeded();
    const position = await scroll.evaluate((el) => el.scrollTop);
    assert.ok(position > 100);
    await last.click();
    const back = page.getByRole("button", { name: "← Board", exact: true });
    await back.waitFor();
    await page.keyboard.press("Escape");
    await last.waitFor();
    assert.equal(await scroll.evaluate((el) => el.scrollTop), position);
    assert.equal(await last.evaluate((el) => el === document.activeElement), true);
    assert.equal(await search.inputValue(), "clip");
    await last.click();
    await back.click();
    assert.equal(await scroll.evaluate((el) => el.scrollTop), position);
  });
});
