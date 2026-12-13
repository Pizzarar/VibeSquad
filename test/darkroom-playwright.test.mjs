import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { handleFileList, handleFsRead } from "../server/file-search.mjs";
import { findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const project = {
  id: "vibesquad", name: "VibeSquad", color: "#b07cf5", paths: ["VibeSquad"],
  lanes: [{ id: "vibesquad", name: "VibeSquad", hub: true, paths: ["VibeSquad"] }],
};

const sendJson = (_res, status, json) => ({ status, json });
const zoomText = (page) => page.getByLabel("Zoom level").textContent();
const imageBounds = (page) => page.locator(".dr-stage-image").boundingBox();

test("Darkroom opens from Code, pans and zooms, and draws, edits and exports image annotations", { timeout: 75000 }, async (t) => {
  const pw = resolvePlaywright({ npx: false });
  const exe = findBrowser();
  assert.ok(pw?.chromium && exe, "Playwright and a Chromium browser are required for the Darkroom smoke test");
  const cwd = await mkdtemp(join(tmpdir(), "vs-darkroom-browser-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, "art"));
  await writeFile(join(cwd, "art", "frame.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><rect x="12" y="12" width="100" height="56" fill="teal"/></svg>');
  await writeFile(join(cwd, "example.ogg"), "");
  await writeFile(join(cwd, "art", "other.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"/>');
  const annotationModule = stripTypeScriptTypes(await readFile(new URL("../src/darkroomAnnotate.ts", import.meta.url), "utf8"));
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, ensure: null }, async ({ baseUrl, openPage }) => {
    const errors = [];
    const { page } = await openPage({
      label: "darkroom",
      contextOptions: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 },
      initScript: `localStorage.setItem("vs.vibeMigratedNormal", "1");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring" }));`,
      routes: (context) => context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        const req = { url: url.pathname + url.search, method: route.request().method() };
        if (url.pathname === "/darkroom-test-annotate.js") {
          return route.fulfill({ contentType: "text/javascript", body: annotationModule });
        }
        if (url.pathname === "/api/teams") return route.fulfill({ json: { teams: [project], revision: "darkroom" } });
        if (url.pathname.startsWith("/api/storybook/")) return route.fulfill({ status: 404 });
        if (url.pathname === "/__vibesquad/files") {
          assert.equal(url.searchParams.get("media"), "1");
          return route.fulfill(await handleFileList(req, {}, [cwd], sendJson, (id) => id === project.id ? cwd : undefined));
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
    await page.goto(`${baseUrl}/?demo=1&team=${project.id}`, { waitUntil: "domcontentloaded" });
    const tab = page.getByTestId("project-tab-darkroom");
    await tab.click();
    await page.waitForURL(/dr=vibesquad/);
    assert.equal(await page.getByTestId("project-tab-storybook").count(), 0);
    const bin = page.getByRole("complementary", { name: "Media bin" });
    await bin.getByRole("button", { name: "example.ogg" }).waitFor();
    await bin.getByRole("button", { name: "Images", exact: true }).click();
    assert.equal(await bin.getByRole("button", { name: "example.ogg" }).count(), 0);
    await bin.getByRole("button", { name: "art/frame.svg" }).click();
    const stage = page.getByTestId("darkroom-stage");
    await page.getByRole("button", { name: "100%", exact: true }).click();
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

    // Exercise the same export builder D3 will call, using the image, geometry and notes from the stage and tray.
    const payload = await page.evaluate(async () => {
      const { buildDarkroomExportPayload } = await import("/darkroom-test-annotate.js");
      const [boxMarker, pinMarker] = document.querySelectorAll(".dr-marker");
      const rect = boxMarker.querySelector(".dr-box");
      const point = pinMarker.querySelector(".dr-badge").transform.baseVal.getItem(0).matrix;
      const [boxNote, pinNote] = document.querySelectorAll(".dr-annotation-card textarea");
      return buildDarkroomExportPayload(document.querySelector(".dr-stage-image"), "art/frame.svg", [
        { id: "1", number: 1, kind: "box", bbox: {
          x: rect.x.baseVal.value, y: rect.y.baseVal.value,
          width: rect.width.baseVal.value, height: rect.height.baseVal.value,
        }, note: boxNote.value },
        { id: "2", number: 2, kind: "pin", point: { x: point.e, y: point.f }, note: pinNote.value },
      ]);
    });
    assert.match(payload.markdown, /bbox \(x=15, y=15, width=50, height=30\)[\s\S]*Brighten the edge/);
    assert.match(payload.markdown, /point \(x=115, y=65\)[\s\S]*Fix highlight/);
    assert.deepEqual(payload.crops.map(({ label, width, height }) => [label, width, height]), [
      ["#1 Box", 50, 30], ["#2 Pin", 96, 96],
    ]);
    assert.equal(payload.overview.width, 160);
    assert.equal(payload.overview.height, 100);
    for (const png of [payload.overview, ...payload.crops]) {
      assert.equal(png.mimeType, "image/png");
      assert.ok(png.data.startsWith("iVBORw0KGgo"));
      assert.equal(Buffer.from(png.data, "base64").subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    }

    await bin.getByRole("button", { name: "art/other.svg" }).click();
    assert.equal(await tray.getByRole("textbox").count(), 0);
    await bin.getByRole("button", { name: "art/frame.svg" }).click();
    assert.equal(await boxNote.inputValue(), "Brighten the edge.");
    await stageBox.waitFor();
    await tray.getByRole("button", { name: "Delete #1 Box" }).click();
    assert.equal(await stageBox.count(), 0);
    assert.equal(await pinNote.inputValue(), "Fix highlight.");

    await page.goBack();
    await page.waitForURL((url) => !url.searchParams.has("dr"));
    await page.getByTestId("project-tab-code").waitFor();
    await page.goForward();
    await bin.waitFor();
    await page.keyboard.press("Escape");
    await page.waitForURL((url) => !url.searchParams.has("dr"));
    await page.keyboard.press("Control+k");
    const palette = page.getByRole("dialog", { name: "Command palette" });
    await palette.locator("input").fill("Open Darkroom");
    await palette.getByText("Open Darkroom: VibeSquad", { exact: true }).click();
    await bin.waitFor();
    await page.keyboard.press("Control+k");
    await palette.locator("input").fill("VibeSquad squad team");
    await page.keyboard.press("Enter");
    await page.waitForURL((url) => !url.searchParams.has("dr"));
    await page.locator(".boring-sidebar").waitFor();
    assert.deepEqual(errors, []);
  });
});
