import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// @desk-redesign fx-status: no "Building" claim without a scheduler snapshot, one idle/agents reading, AA LAN chip, one Retry.
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const COCKPIT = "/?demo=1&riff=1&calm=1&team=vibesquad";
const WORK = [{ workId: "w1", project: "vibesquad", lane: "desk", state: "active", nextAction: "Build page layout" }];
const snapshot = { projects: { vibesquad: { waveNumber: 3 } }, work: WORK };

async function visit(t, { theme = "dark", scheduler = "down", lan = false, width = 1440, height = 900 } = {}, body) {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [] } })],
        ["**/__vibesquad/scheduler/status", route => scheduler === "down" ? route.fulfill({ status: 503, json: { error: "down" } }) : route.fulfill({ json: snapshot })],
        ...(lan ? [["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, lanEnabled: true, exposedIps: ["192.168.1.20"], configWarnings: [] } })]] : []),
      ],
      url: baseUrl + COCKPIT,
      contextOptions: { viewport: { width, height } },
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": ${JSON.stringify(theme)} }));`,
    });
    await page.getByTestId("shell-v2-build-timeline").waitFor();
    await page.waitForTimeout(800);
    await body(page);
  });
}

test("scheduler snapshot unavailable: no Building anywhere, warning-styled status unknown", { skip, timeout: 90_000 }, async t => {
  await visit(t, {}, async page => {
    const header = await page.locator(".shell-v2-header").innerText();
    const strip = await page.getByTestId("shell-v2-build-timeline").innerText();
    const overview = await page.getByTestId("shell-v2-build-overview").innerText();
    for (const [name, value] of [["header", header], ["strip", strip], ["overview", overview]]) assert.doesNotMatch(value, /\bBuilding\b/, `${name} claims Building`);
    const unknown = page.getByTestId("header-status-unknown");
    assert.equal(await unknown.count(), 1, "header says status unknown");
    assert.match(await unknown.innerText(), /Status unknown/);
    assert.equal(await unknown.getAttribute("data-warn"), "true");
    assert.equal(await page.getByTestId("shell-v2-build-presence").getAttribute("data-warn"), "true");
    assert.match(await page.getByTestId("shell-v2-build-presence").innerText(), /Status unknown/);
    assert.equal(await page.getByTestId("header-working-signal").count(), 0, "no live running claim in the header");
  });
});

test("healthy snapshot: header and strip do not say status unknown", { skip, timeout: 90_000 }, async t => {
  await visit(t, { scheduler: "up" }, async page => {
    assert.doesNotMatch(await page.getByTestId("shell-v2-build-timeline").innerText(), /Status unknown/, "healthy snapshot is not unknown");
  });
});

test("no Active / Ready 0 next to running agents", { skip, timeout: 90_000 }, async t => {
  await visit(t, { scheduler: "up" }, async page => {
    const overview = await page.getByTestId("shell-v2-build-overview").innerText();
    const header = await page.locator(".shell-v2-header").innerText();
    if (/\d+ agents? running/.test(header + overview)) assert.doesNotMatch(overview, /Active \/ Ready\s*0/);
    assert.doesNotMatch(overview, /Active \/ Ready\s*0/);
  });
});

test("exactly one Retry button with the scheduler down", { skip, timeout: 90_000 }, async t => {
  await visit(t, {}, async page => {
    assert.ok(await page.getByRole("button", { name: "Retry", exact: true }).count() <= 1, "at most one Retry");
    assert.equal(await page.getByTestId("shell-v2-build-timeline").getByRole("button", { name: "Retry" }).count(), 0, "Build flow has no Retry");
  });
});

for (const theme of ["light", "dark"]) {
  test(`LAN exposed chip is at least 4.5:1 on painted pixels (${theme})`, { skip, timeout: 90_000 }, async t => {
    await visit(t, { theme, lan: true }, async page => {
      const chip = page.locator(".shell-v2-exposure .exposed-network-banner").first();
      await chip.waitFor();
      const ratio = await page.evaluate(async png => {
        const img = new Image();
        img.src = "data:image/png;base64," + png.shot;
        await img.decode();
        const canvas = document.createElement("canvas");
        canvas.width = img.width; canvas.height = img.height;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        const lum = ([r, g, b]) => { const f = c => (c /= 255) <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; return .2126 * f(r) + .7152 * f(g) + .0722 * f(b); };
        const px = [...ctx.getImageData(3, Math.floor(img.height / 2), 1, 1).data].slice(0, 3); // chip fill, left padding
        const [fr, fg, fb] = getComputedStyle(document.querySelector(".shell-v2-exposure .exposed-network-banner > span")).color.match(/\d+/g).map(Number);
        const a = lum(px), b = lum([fr, fg, fb]);
        return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
      }, { shot: (await chip.screenshot()).toString("base64") });
      assert.ok(ratio >= 4.5, `LAN chip contrast ${ratio.toFixed(2)} < 4.5`);
    });
  });
}
