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

test("Darkroom project and generated media support navigation, annotations, crops, and dispatch", { timeout: 75000 }, async (t) => {
  const pw = resolvePlaywright({ npx: false });
  const exe = findBrowser();
  assert.ok(pw?.chromium && exe, "Playwright and a Chromium browser are required for the Darkroom smoke test");
  const cwd = await mkdtemp(join(tmpdir(), "vs-darkroom-browser-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, "art"));
  await writeFile(join(cwd, "art", "frame.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><rect x="12" y="12" width="100" height="56" fill="teal"/></svg>');
  await writeFile(join(cwd, "example.ogg"), "");
  await writeFile(join(cwd, "art", "other.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"/>');
  const now = new Date().toISOString();
  const generated = {
    source: "generated", path: "lighttable/D4b/ink + dusk.png", name: "ink + dusk.png", ext: "png",
    size: 0, modifiedAt: now, lane: "lighttable", unit: "D4b", round: 2, kind: "cast",
    verdict: "PASS", tags: ["edge detail"], prompt: "Ink against frosted glass", promotedTo: "art/frame.svg",
  };
  const longKind = "long-manifest-kind-that-must-fit-within-the-media-bin";
  const otherGenerated = { source: "generated", path: "other.ogg", kind: longKind };
  const legacyItems = [
    { source: "scratch", path: "scratch.ogg" },
    { source: "repo-scratch", path: "repo-scratch.ogg" },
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
  const retry = Promise.withResolvers();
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
        if (url.pathname === "/__vibesquad/runner/status") return route.fulfill({ json: { enabled: true } });
        if (url.pathname === "/__vibesquad/runner/events") {
          return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ kind: "roster", agents })}\n\n` });
        }
        if (url.pathname.endsWith("/input")) {
          requests.push({ path: url.pathname, body: route.request().postDataJSON() });
          if (requests.length === 1) return route.fulfill({ status: 503, json: { error: "Runner unavailable" } });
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
        if (url.pathname === "/__vibesquad/darkroom/generated" || url.pathname === "/__vibesquad/darkroom/asset") {
          assert.equal(url.searchParams.get("project"), basename(cwd));
          assert.equal(url.searchParams.get("cwd"), cwd);
          if (url.pathname.endsWith("/generated")) {
            generatedRequests += 1;
            if (generatedRequests === 1) return route.fulfill({ status: 503 });
            return route.fulfill({ json: {
              items: [generated, otherGenerated, ...legacyItems], counts: { generated: 2, scratch: 1, repoScratch: 1 }, truncated: false,
            } });
          }
          assert.equal(url.searchParams.get("source"), "generated");
          assert.equal(url.searchParams.get("path"), generated.path);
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
    const bin = page.getByRole("complementary", { name: "Media bin" });
    const mediaError = bin.getByRole("alert");
    const retryMedia = bin.getByRole("button", { name: "Retry", exact: true });
    for (const attempt of [1, 2]) {
      await mediaError.waitFor();
      assert.equal(await mediaError.textContent(), "Could not load project media.");
      assert.equal(mediaRequests, attempt);
      await retryMedia.click();
    }
    await bin.getByRole("button", { name: "example.ogg" }).waitFor();
    await mediaError.waitFor();
    assert.equal(await mediaError.textContent(), "Could not load generated media.");
    await bin.getByRole("group", { name: "Media source" }).getByRole("button", { name: "Generated" }).click();
    assert.equal(await bin.getByText("No generated media available.").count(), 0);
    await bin.getByRole("group", { name: "Media source" }).getByRole("button", { name: "Project" }).click();
    await bin.getByRole("button", { name: "example.ogg" }).waitFor();
    assert.equal(await mediaError.count(), 0);
    await bin.getByRole("group", { name: "Media source" }).getByRole("button", { name: "All", exact: true }).click();
    await retryMedia.click();
    await bin.getByRole("button", { name: generated.path, exact: true }).getByText("generated · r2 · PASS").waitFor();
    for (const { path, source } of legacyItems) {
      await bin.getByRole("button", { name: path, exact: true }).getByText(source, { exact: true }).waitFor();
    }
    assert.equal(await retryMedia.count(), 0);
    assert.equal(mediaRequests, 3);
    await page.getByRole("button", { name: "Back", exact: true }).click();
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
    await tab.click();
    await bin.getByRole("button", { name: "example.ogg" }).waitFor();
    await bin.getByRole("button", { name: "Images", exact: true }).click();
    assert.equal(await bin.getByRole("button", { name: "example.ogg" }).count(), 0);
    await bin.getByRole("button", { name: "art/frame.svg" }).click();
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

    await bin.getByRole("button", { name: "art/other.svg" }).click();
    assert.equal(await tray.getByRole("textbox").count(), 0);
    await bin.getByRole("button", { name: "art/frame.svg" }).click();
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
    assert.deepEqual(requests[0], requests[1]);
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
    assert.equal(await bin.count(), 0);
    await tab.click();
    await page.getByRole("button", { name: "1 needs you", exact: true }).click();
    await page.waitForURL(url => !url.searchParams.has("dr") && url.searchParams.get("agent") === agents[2].id);
    await tab.click();
    const sources = bin.getByRole("group", { name: "Media source" });
    const generatedSource = sources.getByRole("button", { name: "Generated" });
    await generatedSource.click();
    const generatedRow = bin.getByRole("button", { name: generated.path, exact: true });
    await generatedRow.waitFor();
    assert.equal(await bin.getByRole("button", { name: "art/frame.svg", exact: true }).count(), 0);
    const manifestKind = bin.getByRole("combobox", { name: "Manifest kind" });
    const groupToggle = bin.getByRole("button", { name: "Group by folder" });
    assert.equal(await manifestKind.inputValue(), "");
    await manifestKind.selectOption(longKind);
    await bin.getByRole("button", { name: otherGenerated.path, exact: true }).waitFor();
    assert.equal(await generatedRow.count(), 0);
    await manifestKind.selectOption("cast");
    for (const theme of ["dark", "light"]) {
      await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
      assert.equal(await generatedSource.evaluate((button) => getComputedStyle(button).color), "rgb(79, 214, 207)");
      assert.equal(await generatedSource.getAttribute("aria-pressed"), "true");
      const selectBox = await manifestKind.boundingBox();
      const toggleBox = await groupToggle.boundingBox();
      const binBox = await bin.boundingBox();
      assert.ok(selectBox.x >= toggleBox.x + toggleBox.width && selectBox.x + selectBox.width <= binBox.x + binBox.width);
      assert.ok(Math.abs(selectBox.y - toggleBox.y) < 2);
      for (const control of [generatedSource, groupToggle, manifestKind]) {
        assert.equal(await control.evaluate((element) => getComputedStyle(element).borderRadius), "6px");
      }
    }
    const search = bin.getByRole("searchbox");
    await search.fill("missing fixture");
    await bin.getByText("No matching media.").waitFor();
    for (const query of ["cast", "pass", "edge detail", "frosted glass", "r2"]) {
      await search.fill(query);
      await generatedRow.waitFor();
    }
    await generatedRow.click();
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
    await boxNote.fill("Refine the shadow.");
    await cropImages.nth(1).waitFor();
    await page.waitForFunction(() => [...document.querySelectorAll(".dr-crop")].every(img => img.naturalWidth > 0));
    await send.click();
    await tray.getByRole("status").filter({ hasText: "Sent to Test Art Painter" }).waitFor();
    assert.match(requests.at(-1).body.text, /\*\*Source:\*\* generated/);
    assert.match(requests.at(-1).body.text, /Refine the shadow/);
    await page.getByRole("button", { name: "Promoted to art/frame.svg" }).click();
    assert.equal(await sources.getByRole("button", { name: "Project" }).getAttribute("aria-pressed"), "true");
    assert.equal(await bin.getByRole("button", { name: "art/frame.svg", exact: true }).getAttribute("aria-pressed"), "true");
    assert.equal(await search.inputValue(), "");
    await page.goto(`${baseUrl}/?demo=1&dr=${project.id}`, { waitUntil: "domcontentloaded" });
    await bin.getByRole("button", { name: "art/frame.svg" }).click();
    const demoSend = tray.getByRole("button", { name: "Send image", exact: true });
    await demoSend.waitFor();
    assert.ok(await demoSend.isDisabled());
    assert.equal(await picker.inputValue(), "demo-art-o");
    assert.deepEqual(await picker.locator('optgroup[label="Art Agents"] option').evaluateAll(options =>
      options.map(option => option.value)), ["demo-art-o", "demo-art-g"]);
    assert.deepEqual(errors, []);
  });
});

test("Darkroom batches a large grouped and flat media bin", { timeout: 75000 }, async (t) => {
  const pw = resolvePlaywright({ npx: false });
  const exe = findBrowser();
  assert.ok(pw?.chromium && exe, "Playwright and a Chromium browser are required for the Darkroom smoke test");
  const filesIn = (folder, count) =>
    Array.from({ length: count }, (_, i) => `${folder}/clip-${String(i).padStart(3, "0")}.ogg`);
  const first = filesIn("alpha", 125);
  const second = filesIn("beta", 90);
  const promotedTo = second.at(-1);
  const generated = { source: "generated", path: "draft/clip.ogg", promotedTo };
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, ensure: null }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      label: "darkroom-batches",
      url: null,
      defaultTimeout: 10000,
      initScript: `localStorage.setItem("vs.vibeMigratedNormal", "1");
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
        if (pathname === "/__vibesquad/log") return route.fulfill({ json: [] });
        if (pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
        return route.continue();
      }),
    });
    await page.goto(`${baseUrl}/?team=${project.id}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("project-tab-darkroom").click();
    const bin = page.getByRole("complementary", { name: "Media bin" });
    const rows = bin.locator(".dr-asset");
    const alpha = bin.getByRole("button", { name: "alpha (125)", exact: true });
    const beta = bin.getByRole("button", { name: "beta (90)", exact: true });
    const draft = bin.getByRole("button", { name: "draft (1)", exact: true });
    await draft.waitFor({ state: "attached" });
    assert.equal(await rows.count(), 60);
    assert.equal(await alpha.getAttribute("aria-expanded"), "true");
    assert.equal(await beta.getAttribute("aria-expanded"), "false");

    const moreAlpha = bin.getByRole("button", { name: "Show more (65 remaining)", exact: true });
    for (const theme of ["dark", "light"]) {
      await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
      for (const control of [alpha, moreAlpha]) {
        assert.equal(await control.evaluate((button) => getComputedStyle(button).backgroundColor), "rgb(51, 37, 92)");
      }
    }

    await beta.click();
    assert.equal(await beta.getAttribute("aria-expanded"), "true");
    assert.equal(await rows.count(), 120);
    await bin.getByRole("button", { name: "Show more (30 remaining)", exact: true }).click();
    assert.equal(await rows.count(), 150);
    await beta.click();
    assert.equal(await beta.getAttribute("aria-expanded"), "false");

    const search = bin.getByRole("searchbox");
    await search.fill("clip");
    for (const folder of [alpha, beta, draft]) assert.equal(await folder.getAttribute("aria-expanded"), "true");
    assert.equal(await rows.count(), 121);
    await bin.getByRole("button", { name: generated.path, exact: true }).click();
    await page.getByRole("button", { name: `Promoted to ${promotedTo}` }).click();
    assert.equal(await beta.getAttribute("aria-expanded"), "true");
    const selectedRow = bin.getByRole("button", { name: promotedTo, exact: true });
    assert.equal(await selectedRow.getAttribute("aria-pressed"), "true");
    assert.equal(await rows.count(), 60);

    await bin.getByRole("button", { name: "Group by folder" }).click();
    assert.equal(await rows.count(), 60);
    assert.equal(await selectedRow.getAttribute("aria-pressed"), "true");
    await bin.getByRole("button", { name: "Show more (155 remaining)", exact: true }).click();
    assert.equal(await rows.count(), 120);
  });
});
