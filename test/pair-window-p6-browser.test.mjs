import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const shotsDir = process.env.VS_TEST_AND597_SHOTS || join(homedir(), ".cache", "vs-test-tmp", "and597", "screenshots");

const NOW = Date.now();
const FULL_FP = "aa".repeat(32);
const SHORT_FP = "AA:AA:AA:AA:AA:AA:AA:AA";
const APK_SHA_FULL = "cd".repeat(32);
const APK_SHA_SHORT = "cd".repeat(8);
const FAKE_CODE = "123456";
const MESH_IP = "100.64.0.10";
const LAN_IP = "192.0.2.10";
const MESH_HOST = "fixture-pc.example";
const FAKE_QR = (id) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 21 21" data-fixture-qr="${id}"><rect width="21" height="21" fill="#fff"/><rect x="1" y="1" width="7" height="7" fill="#000"/><rect x="3" y="3" width="3" height="3" fill="#fff"/><rect x="4" y="4" width="1" height="1" fill="#000"/><rect x="13" y="1" width="7" height="7" fill="#000"/><rect x="15" y="3" width="3" height="3" fill="#fff"/><rect x="16" y="4" width="1" height="1" fill="#000"/><rect x="1" y="13" width="7" height="7" fill="#000"/><rect x="3" y="15" width="3" height="3" fill="#fff"/><rect x="4" y="16" width="1" height="1" fill="#000"/><rect x="10" y="10" width="3" height="3" fill="#000"/><rect x="14" y="14" width="5" height="5" fill="#000"/></svg>`;

const skinInit = (skin, theme = "dark") =>
  skin === "final-mock"
    ? `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "final-mock"); localStorage.removeItem("vs.plain"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}));`
    : `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "classic"); localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}));`;

const sampleTeams = () => ({
  ok: true,
  revision: "rev-1",
  folders: [],
  teams: [
    { id: "alpha", name: "AlphaApp", color: "#9b72e8", paths: ["alpha"], lanes: [{ id: "core", name: "Core engine" }] },
  ],
});

const sampleDevices = () => [
  { id: "dev-cur", name: "Fixture Laptop", createdAt: new Date(NOW - 3600_000).toISOString(), lastSeenAt: new Date(NOW - 10_000).toISOString(), current: true, role: "owner" },
];

const samplePair = ({ apkAvailable = true } = {}) => ({
  code: FAKE_CODE,
  pairUrl: `https://${MESH_HOST}:4180/pair?code=${FAKE_CODE}&fp=${FULL_FP}`,
  pairIpUrl: `https://${MESH_IP}:4180/pair?code=${FAKE_CODE}&fp=${FULL_FP}`,
  lanIp: LAN_IP,
  lanHttpsUrl: `https://${LAN_IP}:4180`,
  lanCaUrl: `http://${LAN_IP}:4180/ca.crt`,
  lanDesktopInstallerUrl: `https://${LAN_IP}:4180/VibeSquad-setup.exe`,
  lanAndroidApkUrl: `https://${LAN_IP}:4180/VibeSquad.apk`,
  lanPairUrl: `https://${LAN_IP}:4180/pair?code=${FAKE_CODE}&fp=${FULL_FP}`,
  lanQrSvg: FAKE_QR("lan"),
  caHttpUrl: `http://${MESH_IP}:4180/ca.crt`,
  desktopSetupHttpUrl: `https://${MESH_IP}:4180/VibeSquad-setup.exe`,
  androidApkHttpUrl: `https://${MESH_IP}:4180/VibeSquad.apk`,
  androidApkAvailable: apkAvailable,
  caFingerprint: { full: FULL_FP, short: SHORT_FP },
  desktopInstallerSha256: { full: "ef".repeat(32), short: "ef".repeat(8) },
  androidApkSha256: apkAvailable ? { full: APK_SHA_FULL, short: APK_SHA_SHORT } : null,
  meshnetHost: MESH_HOST,
  meshnetIp: MESH_IP,
  expiresAt: NOW + 300_000,
  qrSvg: FAKE_QR("host"),
  qrSvgIp: FAKE_QR("ip"),
});

const GH_APK_URL = "https://github.com/Pizzarar/VibeSquad/releases/download/beta/VibeSquad.apk";
const GH_APK_SHA = "99".repeat(32);
const GH_APK_SHA_SHORT = "99".repeat(8);

function fixtureRoutes({ apkAvailable = true, githubRelease = { available: false, reason: "no-release" } } = {}) {
  return [
    ["**/__vibesquad/android/release", (r) => r.fulfill({ json: githubRelease })],
    ["**/api/teams", (r) => r.fulfill({ json: sampleTeams() })],
    ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, role: "owner", localAccess: "owner" } })],
    ["**/__vibesquad/log", (r) => r.fulfill({ json: [] })],
    ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { ok: true, items: [], agentsOk: true } })],
    ["**/__vibesquad/proposals/stages", (r) => r.fulfill({ json: { ok: true, stages: {} } })],
    ["**/__vibesquad/proposals/find?*", (r) => r.fulfill({ json: { ok: true, items: [] } })],
    ["**/__vibesquad/leave?*", (r) => r.fulfill({ json: { ok: true, projects: [] } })],
    ["**/__vibesquad/scheduler/**", (r) => r.fulfill({ json: { ok: true, projects: {}, work: [], promises: [], events: [], pending: {} } })],
    ["**/__vibesquad/return*", (r) => r.fulfill({ json: { since: new Date(NOW - 3600_000).toISOString(), generatedAt: new Date(NOW).toISOString(), studioBudget: null, projects: [] } })],
    ["**/__vibesquad/providers/usage*", (r) => r.fulfill({ json: { providers: [], files: 0, totals: { turns: 0, costUsd: 0 }, byModel: [], byLane: [] } })],
    ["**/__vibesquad/providers/settings*", (r) => r.fulfill({ json: { ok: true, path: "settings.json", runner: { providers: {} } } })],
    ["**/__vibesquad/providers/offered-models*", (r) => r.fulfill({ json: { ok: true, providers: {} } })],
    ["**/__vibesquad/providers/modes*", (r) => r.fulfill({ json: { providers: [] } })],
    ["**/__vibesquad/providers", (r) => r.fulfill({ json: { providers: [{ provider: "claude", available: true, version: "1.0.0" }] } })],
    ["**/__vibesquad/runner/status*", (r) => r.fulfill({ json: { enabled: true } })],
    ["**/__vibesquad/roles*", (r) => r.fulfill({ json: { ok: true, roles: {} } })],
    ["**/__vibesquad/profiles*", (r) => r.fulfill({ json: { ok: true, schemaVersion: 2, providers: ["claude"], installedProviders: ["claude"], profiles: [] } })],
    ["**/__vibesquad/devices", (r) =>
      r.fulfill({
        json: {
          ok: true,
          devices: sampleDevices(),
          caFingerprint: { full: FULL_FP, short: SHORT_FP },
          meshnetHost: MESH_HOST,
          meshnetIp: MESH_IP,
          lanIp: LAN_IP,
          port: 4180,
          caHttpUrl: `http://${MESH_IP}:4180/ca.crt`,
          lanCaUrl: `http://${LAN_IP}:4180/ca.crt`,
          androidApkAvailable: apkAvailable,
          androidApkHttpUrl: `https://${MESH_IP}:4180/VibeSquad.apk`,
          lanAndroidApkUrl: `https://${LAN_IP}:4180/VibeSquad.apk`,
          desktopInstallerSha256: { full: "ef".repeat(32), short: "ef".repeat(8) },
          androidApkSha256: apkAvailable ? { full: APK_SHA_FULL, short: APK_SHA_SHORT } : null,
        },
      }),
    ],
    ["**/__vibesquad/pair/start", (r) => r.fulfill({ json: samplePair({ apkAvailable }) })],
    ["**/__vibesquad/conference*", (r) => r.fulfill({ json: { ok: true, rooms: [] } })],
  ];
}

async function openPairModal(page) {
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("vs:open-overlay", { detail: "palette" })));
  await page.getByTestId("command-palette").locator("input").fill("settings:");
  await page.getByTestId("command-palette").getByText("Settings:").first().click();
  await page.locator(".settings-home").waitFor();
  await page.getByTestId("settings-nav-team").click();
  await page.getByTestId("settings-section-team").waitFor();
  await page.locator('[data-testid="lan-access-section"]').getByRole("button", { name: /Link \/ Pair a Device/i }).click();
  await page.locator(".pair-modal-dialog").waitFor();
}

async function shot(target, name) {
  mkdirSync(shotsDir, { recursive: true });
  await target.screenshot({ path: join(shotsDir, `${name}.png`) });
}

test("P6 pair window: 3-step phone flow, closed browser cert section, unchanged QR/link/SHA, final-mock 1440/1024/390", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: skinInit("final-mock", "dark"),
      routeHandlers: fixtureRoutes({ apkAvailable: true }),
      defaultTimeout: 10_000,
    });

    await openPairModal(page);
    await page.getByTestId("pair-phone-card").waitFor();

    // 1. Plain title, compact 1-line summary, plain no-certificate wording, and 3 numbered steps visible without scrolling at 1440x900.
    assert.equal((await page.locator(".pair-modal-dialog .modal-head > span").innerText()).trim(), "Pair a device");
    assert.match(await page.getByTestId("pair-summary-text").innerText(), /NordVPN Meshnet.*Owner \(full access\)/i);
    assert.equal(await page.getByTestId("pair-options-panel").count(), 0, "network/role options folded by default");
    assert.match(await page.getByTestId("pair-no-cert-note").innerText(), /needs no security certificate/i);
    const stepOrder = await page.getByTestId("pair-phone-steps").locator(":scope > li").evaluateAll((els) =>
      els.map((el) => ({
        id: el.getAttribute("data-testid"),
        title: el.querySelector(".pair-phone-step-title")?.textContent?.trim(),
        top: Math.round(el.getBoundingClientRect().top),
      })),
    );
    assert.deepEqual(
      stepOrder.map((s) => [s.id, s.title]),
      [
        ["pair-step-install", "Install the app"],
        ["pair-step-scan", "Scan the code in the app"],
        ["pair-step-pair", "Tap Pair"],
      ],
    );
    assert.ok(stepOrder[0].top < stepOrder[1].top && stepOrder[1].top < stepOrder[2].top, "steps stack top-to-bottom");

    // Visibility without scrolling at 1440x900: all 3 steps, pairing QR, and security code.
    const checkFold = async (label, { needSteps = true, needQr = true, needSec = true } = {}) => {
      const bodyBox = await page.locator(".pair-modal-dialog .modal-body").boundingBox();
      const vis = await page.evaluate((bottom) => {
        const inside = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return { found: false, ok: false };
          const r = el.getBoundingClientRect();
          return { found: true, top: Math.round(r.top), bottom: Math.round(r.bottom), ok: r.top >= 0 && r.bottom <= bottom + 2 };
        };
        return {
          install: inside('[data-testid="pair-step-install"] .pair-phone-step-title'),
          scan: inside('[data-testid="pair-step-scan"] .pair-phone-step-title'),
          pair: inside('[data-testid="pair-step-pair"] .pair-phone-step-title'),
          qr: inside(".pair-phone-qr"),
          sec: inside('[data-testid="pair-security-code"]'),
        };
      }, bodyBox.y + bodyBox.height);
      if (needSteps) {
        assert.ok(vis.install.ok, `${label} step 1 visible: ${JSON.stringify(vis.install)} vs ${Math.round(bodyBox.y + bodyBox.height)}`);
        assert.ok(vis.scan.ok, `${label} step 2 visible: ${JSON.stringify(vis.scan)} vs ${Math.round(bodyBox.y + bodyBox.height)}`);
        assert.ok(vis.pair.ok, `${label} step 3 visible: ${JSON.stringify(vis.pair)} vs ${Math.round(bodyBox.y + bodyBox.height)}`);
      } else {
        assert.ok(vis.install.ok, `${label} step 1 visible: ${JSON.stringify(vis.install)} vs ${Math.round(bodyBox.y + bodyBox.height)}`);
      }
      if (needQr) assert.ok(vis.qr.ok, `${label} pairing QR visible: ${JSON.stringify(vis.qr)} vs ${Math.round(bodyBox.y + bodyBox.height)}`);
      if (needSec) assert.ok(vis.sec.ok, `${label} security code visible: ${JSON.stringify(vis.sec)} vs ${Math.round(bodyBox.y + bodyBox.height)}`);
    };
    await checkFold("local-1440");

    // 2. Download link, SHA-256 fingerprint, QR SVG, label, and pairing URL are intact (Meshnet IP default, idea-69).
    const apkLink = page.getByTestId("download-android-apk");
    assert.equal(await apkLink.getAttribute("href"), `https://${MESH_IP}:4180/VibeSquad.apk`);
    assert.equal(await apkLink.getAttribute("download"), "VibeSquad.apk");
    assert.match(await page.getByTestId("android-apk-sha256").innerText(), /file fingerprint:/i);
    assert.match(await page.getByTestId("android-apk-sha256").innerText(), new RegExp(APK_SHA_SHORT));
    assert.match(await page.getByTestId("pair-qr-label").innerText(), /Scan inside the VibeSquad app/i);
    assert.equal(await page.locator('[data-fixture-qr="ip"]').count(), 1);
    assert.equal(await page.getByTestId("active-pair-url").getAttribute("href"), `https://${MESH_IP}:4180/pair?code=${FAKE_CODE}&fp=${FULL_FP}`);

    // 3. Security code visible right beside the pairing QR (short form), full hex folded by default, expands in 1 click.
    assert.match(await page.getByTestId("pair-security-code").innerText(), new RegExp(SHORT_FP));
    assert.equal(await page.getByTestId("pair-security-code").getByText(FULL_FP).count(), 0);
    await page.getByTestId("pair-security-code").getByRole("button", { name: "Show full security code" }).click();
    assert.equal(await page.getByTestId("pair-security-code").getByText(FULL_FP).count(), 1);
    await page.getByTestId("pair-security-code").getByRole("button", { name: "Hide full security code" }).click();
    await page.locator(".pair-modal-dialog .modal-body").evaluate((el) => { el.scrollTop = 0; });

    // 4. "Use a browser instead" and "Windows Desktop App" are both closed by default.
    const details = page.getByTestId("pair-browser-details");
    assert.equal(await details.evaluate((el) => el.open), false, "browser section closed by default");
    assert.equal((await page.getByTestId("pair-browser-toggle").innerText()).trim(), "Use a browser instead");
    assert.equal(await page.getByTestId("ca-http-link").isVisible(), false, "CA link hidden while closed");
    const desktopDetails = page.getByTestId("desktop-pair-hero");
    assert.equal(await desktopDetails.evaluate((el) => el.open), false, "desktop section closed by default");

    // Capture screenshots at 1440, 1085x700, and 1024 (with no horizontal overflow).
    const checkOverflow = async (label) => {
      const m = await page.locator(".pair-modal-dialog .modal-body").evaluate((el) => ({
        sw: el.scrollWidth,
        cw: el.clientWidth,
      }));
      assert.ok(m.sw <= m.cw + 1, `${label} overflow: scrollWidth=${m.sw} > clientWidth=${m.cw}`);
    };

    // Android sideload steps sit one per line at 1440px (no run-together inline list items).
    const sideloadRows = await page.getByTestId("android-apk-card").locator(".pair-unknown-sources-list > li").evaluateAll((els) =>
      els.map((el) => {
        const r = el.getBoundingClientRect();
        return { text: el.textContent?.trim(), top: r.top, bottom: r.bottom, display: getComputedStyle(el).display };
      }),
    );
    assert.equal(sideloadRows.length, 3, "three sideload steps");
    for (let i = 0; i < sideloadRows.length; i++) {
      assert.equal(sideloadRows[i].display, "list-item", `step ${i + 1} renders as list-item`);
      if (i > 0) {
        assert.ok(
          sideloadRows[i].top >= sideloadRows[i - 1].bottom - 1,
          `sideload step ${i + 1} starts on a new row: ${JSON.stringify(sideloadRows)}`,
        );
      }
    }

    await checkOverflow("final-mock-1440");
    await shot(page.locator(".pair-modal-dialog"), "final-mock-1440-closed");

    // Open browser section and verify everything inside still works.
    await page.getByTestId("pair-browser-toggle").click();
    assert.equal(await details.evaluate((el) => el.open), true, "browser section opens on click");
    assert.equal(await page.getByTestId("ca-http-link").isVisible(), true);
    assert.equal(await page.getByTestId("ca-http-link").getAttribute("href"), `http://${MESH_IP}:4180/ca.crt`);
    assert.match(await page.getByTestId("pair-browser-body").innerText(), /Download security certificate/);
    await page.getByTestId("pair-browser-body").getByRole("button", { name: /Windows browser install steps/i }).click();
    assert.match(await page.getByTestId("pair-browser-body").innerText(), /PowerShell/);
    await page.getByTestId("pair-browser-body").getByRole("button", { name: /Android \/ iPhone install steps/i }).click();
    assert.match(await page.getByTestId("pair-browser-body").innerText(), /Encryption & credentials/);
    await details.scrollIntoViewIfNeeded();
    await shot(page.locator(".pair-modal-dialog"), "final-mock-1440-browser-open");

    // Close again for clean responsive shots.
    await page.getByTestId("pair-browser-toggle").click();
    assert.equal(await details.evaluate((el) => el.open), false);
    await page.locator(".pair-modal-dialog .modal-body").evaluate((el) => { el.scrollTop = 0; });

    // 1085x700: step 1 and pairing QR visible without scrolling.
    await page.setViewportSize({ width: 1085, height: 700 });
    await checkFold("local-1085x700", { needSteps: false, needQr: true, needSec: false });
    await checkOverflow("final-mock-1085x700");

    // 1024x768
    await page.setViewportSize({ width: 1024, height: 768 });
    await checkOverflow("final-mock-1024");
    await shot(page.locator(".pair-modal-dialog"), "final-mock-1024-closed");
  });
});

test("P6 pair window: 390px readability check using built dist CSS and real PairDeviceModal markup", { skip }, async (t) => {
  const repoRoot = resolve(import.meta.dirname, "..");
  const distAssets = resolve(repoRoot, "dist", "assets");
  const mainCssFile = readdirSync(distAssets).find((f) => /^index-.*\.css$/.test(f));
  assert.ok(mainCssFile, "dist/assets/index-*.css exists (run npm run build first)");
  const css = readFileSync(join(distAssets, mainCssFile), "utf8");

  const tmp = mkdtempSync(join(tmpdir(), "vs-p6-390-"));
  try {
    const reactUrl = import.meta.resolve("react");
    writeFileSync(
      join(tmp, "TeamActions.mjs"),
      `import React from ${JSON.stringify(reactUrl)};\nexport function Modal({ title, children, footer, className }) { return React.createElement("div", { className: "modal-back" }, React.createElement("div", { className: "modal wide " + (className || ""), role: "dialog" }, React.createElement("div", { className: "modal-head" }, React.createElement("span", null, title)), React.createElement("div", { className: "modal-body" }, children), React.createElement("div", { className: "modal-foot" }, footer))); }\n`,
    );
    writeFileSync(
      join(tmp, "ui.mjs"),
      `import React from ${JSON.stringify(reactUrl)};\nexport function Ago({ iso }) { return React.createElement("span", null, iso); }\n`,
    );
    const src = readFileSync(resolve(repoRoot, "src", "PairDeviceModal.tsx"), "utf8");
    const phonePairLogicUrl = pathToFileURL(resolve(repoRoot, "src", "phonePairLogic.ts")).href;
    const transpiled = transformSync("PairDeviceModal.tsx", src, { lang: "tsx", jsx: { runtime: "classic" } })
      .code.replace(/^/, `import React from ${JSON.stringify(reactUrl)};\n`)
      .replace('"react"', JSON.stringify(reactUrl))
      .replace('"./TeamActions"', '"./TeamActions.mjs"')
      .replace('"./ui"', '"./ui.mjs"')
      .replace('"./phonePairLogic"', JSON.stringify(phonePairLogicUrl));
    const modFile = join(tmp, "PairDeviceModal.mjs");
    writeFileSync(modFile, transpiled);
    const { PairDeviceModal } = await import(pathToFileURL(modFile).href);

    const markup = renderToStaticMarkup(React.createElement(PairDeviceModal, { onClose: () => {}, initialPair: samplePair({ apkAvailable: true }) }));
    const html = `<!doctype html><html data-skin="final-mock" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body>${markup}</body></html>`;

    await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        url: baseUrl + "/__p6_390__",
        contextOptions: { viewport: { width: 390, height: 844 } },
        routeHandlers: [
          ["**/__p6_390__", (r) => r.fulfill({ contentType: "text/html; charset=utf-8", body: html })],
        ],
        defaultTimeout: 10_000,
      });

      await page.getByTestId("pair-phone-card").waitFor();
      const overflow = await page.locator(".pair-modal-dialog .modal-body").evaluate((el) => ({
        sw: el.scrollWidth,
        cw: el.clientWidth,
      }));
      assert.ok(overflow.sw <= overflow.cw + 1, `final-mock-390 overflow: scrollWidth=${overflow.sw} > clientWidth=${overflow.cw}`);
      const docOverflow = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
      assert.ok(docOverflow.sw <= docOverflow.cw + 1, `final-mock-390 page overflow: ${docOverflow.sw} > ${docOverflow.cw}`);
      // Title "Pair a device" stays on one line at 390px.
      const titleMetrics = await page.locator(".pair-modal-dialog .modal-head > span").evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return { rects: range.getClientRects().length, sw: el.scrollWidth, cw: el.clientWidth, text: el.textContent?.trim() };
      });
      assert.equal(titleMetrics.text, "Pair a device");
      assert.equal(titleMetrics.rects, 1, `title wrapped onto ${titleMetrics.rects} lines`);
      assert.ok(titleMetrics.sw <= titleMetrics.cw + 1, `title clipped: ${titleMetrics.sw} > ${titleMetrics.cw}`);
      assert.equal(await page.getByTestId("pair-browser-details").evaluate((el) => el.open), false);
      await page.getByTestId("pair-browser-toggle").click();
      assert.equal(await page.getByTestId("pair-browser-details").evaluate((el) => el.open), true);
      await page.getByTestId("pair-browser-toggle").click();
      await page.locator(".pair-modal-dialog .modal-body").evaluate((el) => { el.scrollTop = 0; });
      await shot(page, "final-mock-390-closed");
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("P6 pair window: no-app state shows one message, browser button opens & scrolls, I already have the app reveals QR + security code", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: skinInit("final-mock", "dark"),
      routeHandlers: fixtureRoutes({ apkAvailable: false }),
      defaultTimeout: 10_000,
    });

    await openPairModal(page);
    await page.getByTestId("android-apk-missing").waitFor();
    assert.equal(await page.getByTestId("download-android-apk").count(), 0);
    assert.equal(await page.getByTestId("android-apk-card").count(), 0);
    assert.equal(await page.getByTestId("android-github-unavailable").count(), 0, "no repeated second message");
    assert.match(await page.getByTestId("android-apk-missing").innerText(), /The phone app isn't published yet\. Use a browser for now\./);
    assert.equal(await page.locator(".pair-phone-qr").count(), 0, "QR hidden until user says they have the app");
    assert.doesNotMatch(await page.getByTestId("pair-step-scan").innerText(), /after you install the app/i);
    assert.doesNotMatch(await page.getByTestId("pair-step-pair").innerText(), /after you install the app/i);

    // Clicking "Use a browser instead" inside Step 1 opens the browser section and moves focus to its toggle.
    await page.getByTestId("pair-no-app-browser-btn").click();
    assert.equal(await page.getByTestId("pair-browser-details").evaluate((el) => el.open), true);
    assert.equal(await page.getByTestId("ca-http-link").isVisible(), true);
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
      "pair-browser-toggle",
      "focus moved to browser section toggle",
    );
    await page.getByTestId("pair-browser-toggle").click();
    await page.locator(".pair-modal-dialog .modal-body").evaluate((el) => { el.scrollTop = 0; });

    // Clicking "I already have the app" reveals the QR with the security code beside it and moves focus to the QR box.
    await page.getByTestId("pair-have-app-btn").click();
    await page.locator(".pair-phone-qr").waitFor();
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
      "pair-qr-box",
      "focus moved to revealed QR box",
    );
    assert.equal(await page.locator(".pair-phone-qr-meta [data-testid='pair-security-code']").count(), 1);
    assert.match(await page.getByTestId("pair-security-code").innerText(), new RegExp(SHORT_FP));
    await shot(page.locator(".pair-modal-dialog"), "final-mock-1440-missing-apk");

    // Old look check (classic skin).
    const oldPage = (
      await openPage({
        url: baseUrl + "/",
        contextOptions: { viewport: { width: 1440, height: 900 } },
        initScript: skinInit("off", "dark"),
        routeHandlers: fixtureRoutes({ apkAvailable: true }),
        defaultTimeout: 10_000,
      })
    ).page;
    await openPairModal(oldPage);
    await oldPage.getByTestId("pair-phone-card").waitFor();
    assert.equal(await oldPage.getByTestId("pair-browser-details").evaluate((el) => el.open), false);
    assert.equal(await oldPage.getByTestId("download-android-apk").getAttribute("href"), `https://${MESH_IP}:4180/VibeSquad.apk`);
    const m = await oldPage.locator(".pair-modal-dialog .modal-body").evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth }));
    assert.ok(m.sw <= m.cw + 1, `old-look-1440 overflow: ${m.sw} > ${m.cw}`);
    await shot(oldPage.locator(".pair-modal-dialog"), "old-look-1440-closed");
  });
});

test("P6 pair window: GitHub release available shows separate smaller download QR + bold labels + release sha256 + closed local fallback", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: skinInit("final-mock", "dark"),
      routeHandlers: fixtureRoutes({
        apkAvailable: true,
        githubRelease: {
          available: true,
          version: "0.4.1-beta.1",
          url: GH_APK_URL,
          sha256: GH_APK_SHA,
          qrSvg: FAKE_QR("gh-dl"),
        },
      }),
      defaultTimeout: 10_000,
    });

    await openPairModal(page);
    await page.getByTestId("android-github-release").waitFor();

    // GitHub link is clean (no code/token/host/IP query or fragment) and carries only the release hash.
    const ghHref = await page.getByTestId("download-android-github").getAttribute("href");
    assert.equal(ghHref, GH_APK_URL);
    assert.equal(new URL(ghHref).search, "");
    assert.equal(new URL(ghHref).hash, "");
    assert.match(await page.getByTestId("android-github-sha256").innerText(), new RegExp(GH_APK_SHA_SHORT));
    assert.doesNotMatch(await page.getByTestId("android-github-sha256").innerText(), new RegExp(APK_SHA_SHORT));

    // Download QR is clearly labeled, smaller than the pairing QR, and no "(not pairing)" caption remains.
    assert.match(await page.getByTestId("android-github-qr-label").innerText(), /Scan with your phone camera to get the app/i);
    assert.match(await page.getByTestId("pair-qr-label").innerText(), /Scan inside the VibeSquad app/i);
    assert.doesNotMatch(await page.locator(".pair-modal-dialog").innerText(), /not pairing/i);
    const dlBox = await page.getByTestId("android-github-qr").boundingBox();
    const pairBox = await page.locator(".pair-phone-qr").boundingBox();
    assert.ok(dlBox.width < pairBox.width && dlBox.height < pairBox.height, `download QR (${dlBox.width}x${dlBox.height}) smaller than pairing QR (${pairBox.width}x${pairBox.height})`);
    assert.equal(await page.getByTestId("android-github-qr").locator('[data-fixture-qr="gh-dl"]').count(), 1);
    assert.equal(await page.locator('.pair-phone-qr [data-fixture-qr="ip"]').count(), 1);

    // Visibility without scrolling at 1440x900: all 3 steps, pairing QR, and security code.
    const bodyBox = await page.locator(".pair-modal-dialog .modal-body").boundingBox();
    const vis = await page.evaluate((bottom) => {
      const ok = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.top >= 0 && r.bottom <= bottom + 2;
      };
      return {
        install: ok('[data-testid="pair-step-install"] .pair-phone-step-title'),
        scan: ok('[data-testid="pair-step-scan"] .pair-phone-step-title'),
        pair: ok('[data-testid="pair-step-pair"] .pair-phone-step-title'),
        qr: ok(".pair-phone-qr"),
        sec: ok('[data-testid="pair-security-code"]'),
      };
    }, bodyBox.y + bodyBox.height);
    assert.deepEqual(vis, { install: true, scan: true, pair: true, qr: true, sec: true });

    // Android "Allow from this source" list is visible directly inside the GitHub card, one step per line at 1440px.
    const ghSideload = page.getByTestId("android-github-release").getByTestId("pair-unknown-sources");
    assert.match(await ghSideload.innerText(), /Allow from this source/i);
    const ghRows = await ghSideload.locator(".pair-unknown-sources-list > li").evaluateAll((els) =>
      els.map((el) => {
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, display: getComputedStyle(el).display };
      }),
    );
    assert.equal(ghRows.length, 3);
    for (let i = 1; i < ghRows.length; i++) {
      assert.ok(ghRows[i].top >= ghRows[i - 1].bottom - 1, `GitHub sideload step ${i + 1} starts on a new row: ${JSON.stringify(ghRows)}`);
    }

    // Local copy is folded behind the GitHub release and opens cleanly on click.
    const localFallback = page.getByTestId("android-local-fallback");
    assert.equal(await localFallback.evaluate((el) => el.open), false);
    await page.locator(".pair-modal-dialog .modal-body").evaluate((el) => { el.scrollTop = 0; });
    await shot(page.locator(".pair-modal-dialog"), "final-mock-1440-github-release");

    await page.getByTestId("android-local-fallback-toggle").click();
    assert.equal(await localFallback.evaluate((el) => el.open), true);
    assert.equal(await page.getByTestId("download-android-apk").getAttribute("href"), `https://${MESH_IP}:4180/VibeSquad.apk`);
    assert.match(await page.getByTestId("android-apk-sha256").innerText(), new RegExp(APK_SHA_SHORT));
  });
});

test("P6 pair window follow-ups: role switch POSTs new role, tester QR shows security code, restyled Change panel .seg, no-network retry", { skip }, async (t) => {
  const startPosts = [];
  let deviceGets = 0;
  let noNetwork = false;
  const routes = fixtureRoutes({ apkAvailable: true }).map(([pat, fn]) => {
    if (pat === "**/__vibesquad/devices") {
      return [
        pat,
        (r) => {
          deviceGets++;
          if (noNetwork) {
            return r.fulfill({
              json: {
                ok: true,
                devices: sampleDevices(),
                caFingerprint: { full: FULL_FP, short: SHORT_FP },
                meshnetHost: "",
                meshnetIp: null,
                lanIp: null,
                port: 4180,
                caHttpUrl: null,
                lanCaUrl: null,
                androidApkAvailable: false,
                androidApkHttpUrl: null,
                lanAndroidApkUrl: null,
              },
            });
          }
          return fn(r);
        },
      ];
    }
    if (pat === "**/__vibesquad/pair/start") {
      return [
        pat,
        async (r) => {
          const body = r.request().postDataJSON() ?? null;
          startPosts.push(body);
          if (noNetwork) {
            return r.fulfill({
              json: {
                ...samplePair({ apkAvailable: false }),
                lanIp: null,
                lanPairUrl: null,
                lanQrSvg: null,
                meshnetHost: "",
                meshnetIp: "",
                pairUrl: "https://:4180/pair?code=123456",
                pairIpUrl: "https://:4180/pair?code=123456",
              },
            });
          }
          return r.fulfill({ json: samplePair({ apkAvailable: true }) });
        },
      ];
    }
    return [pat, fn];
  });

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/",
      contextOptions: { viewport: { width: 390, height: 844 } },
      initScript: skinInit("final-mock", "dark"),
      routeHandlers: routes,
      defaultTimeout: 10_000,
    });

    await openPairModal(page);
    await page.getByTestId("pair-phone-card").waitFor();
    assert.deepEqual(startPosts[0], { role: "owner" }, "initial mount POSTs owner role");

    // Open Change panel and check restyled .seg in final-mock (no legacy u3 9-slice border-image).
    await page.getByTestId("pair-options-toggle").click();
    await page.getByTestId("pair-options-panel").waitFor();
    const segStyle = await page.locator(".pair-options-panel .seg").first().evaluate((el) => {
      const s = getComputedStyle(el);
      const onBtn = el.querySelector("button.on");
      const bs = onBtn ? getComputedStyle(onBtn) : null;
      return {
        segBorderImage: s.borderImageSource,
        btnBorderImage: bs?.borderImageSource ?? null,
        btnBg: bs?.backgroundColor ?? null,
      };
    });
    assert.equal(segStyle.segBorderImage, "none", "Change panel .seg drops legacy 9-slice border-image");
    assert.equal(segStyle.btnBorderImage, "none", "Change panel .seg button.on drops legacy 9-slice border-image");

    await shot(page, "pair-390-change-panel");

    // Role change -> Playtest POSTs owner-playtest.
    const beforePlaytest = startPosts.length;
    const playtestResp = page.waitForResponse((res) => res.url().includes("/__vibesquad/pair/start") && res.request().method() === "POST");
    await page.getByTestId("pair-role-playtest").click();
    await playtestResp;
    await page.getByTestId("playtest-panel").waitFor();
    assert.equal(startPosts.length, beforePlaytest + 1);
    assert.deepEqual(startPosts.at(-1), { role: "owner-playtest", allowedTeams: null });

    // Role change -> Alpha Tester clears stale pair, waits for squad + click, then POSTs bug-tester + allowedTeams.
    const beforeTester = startPosts.length;
    await page.getByTestId("pair-role-tester").click();
    await page.getByTestId("pair-tester-squads").waitFor();
    assert.equal(startPosts.length, beforeTester, "tester role does not auto-mint");
    const alphaBox = page.getByTestId("pair-tester-squad-alpha");
    if (!(await alphaBox.isChecked())) await alphaBox.check();
    const testerResp = page.waitForResponse((res) => res.url().includes("/__vibesquad/pair/start") && res.request().method() === "POST");
    await page.getByTestId("pair-generate").click();
    await testerResp;
    await page.locator(".pair-phone-qr").waitFor();
    assert.equal(startPosts.length, beforeTester + 1);
    assert.deepEqual(startPosts.at(-1), { role: "bug-tester", allowedTeams: ["alpha"] });
    assert.equal(await page.locator(".pair-phone-qr-meta [data-testid='pair-security-code']").count(), 1);
    assert.match(await page.getByTestId("pair-security-code").innerText(), new RegExp(SHORT_FP));

    // Role change -> back to Owner POSTs owner.
    const beforeOwner = startPosts.length;
    const ownerResp = page.waitForResponse((res) => res.url().includes("/__vibesquad/pair/start") && res.request().method() === "POST");
    await page.getByTestId("pair-role-owner").click();
    await ownerResp;
    await page.locator(".pair-phone-qr").waitFor();
    assert.equal(startPosts.length, beforeOwner + 1);
    assert.deepEqual(startPosts.at(-1), { role: "owner" });
  });

  // No-network state on a fresh open: one clear banner with Retry that re-checks devices and mints again.
  noNetwork = true;
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/",
      contextOptions: { viewport: { width: 390, height: 844 } },
      initScript: skinInit("final-mock", "dark"),
      routeHandlers: routes,
      defaultTimeout: 10_000,
    });

    await openPairModal(page);
    await page.getByTestId("pair-lan-unavailable").waitFor();
    assert.equal(await page.getByTestId("pair-no-network").count(), 0, "no second pair-no-network banner");
    assert.match(await page.getByTestId("pair-lan-unavailable-text").innerText(), /No LAN or Meshnet address detected\./);
    const fullText = await page.locator(".pair-modal-dialog").innerText();
    assert.equal((fullText.match(/No LAN or Meshnet address detected\./g) ?? []).length, 1);
    assert.doesNotMatch(
      await page.getByTestId("pair-summary-text").innerText(),
      /check Wi-Fi or Meshnet/i,
      "summary strip does not repeat Wi-Fi/Meshnet advice while the banner is showing",
    );

    // Change panel with no network: intro sentence drops "(unavailable)", disabled chips look less clickable than enabled options.
    await page.getByTestId("pair-options-toggle").click();
    await page.getByTestId("pair-options-panel").waitFor();
    const netBarText = await page.getByTestId("pair-network-mode-bar").innerText();
    const introText = await page.getByTestId("pair-network-mode-bar").locator(".muted.small").innerText();
    assert.doesNotMatch(introText, /\(unavailable\)/i, "intro sentence omits (unavailable)");
    assert.equal((netBarText.match(/\(unavailable\)/gi) ?? []).length, 2, "(unavailable) shown once per disabled chip only");
    const chipStyles = await page.evaluate(() => {
      const read = (sel) => {
        const el = document.querySelector(sel);
        const s = getComputedStyle(el);
        return { borderTopColor: s.borderTopColor, borderTopWidth: parseFloat(s.borderTopWidth), bg: s.backgroundColor, textDecorationLine: s.textDecorationLine, cursor: s.cursor };
      };
      return {
        disabledLan: read('[data-testid="mode-home-lan"]'),
        enabledUnselectedRole: read('[data-testid="pair-role-playtest"]'),
      };
    });
    assert.equal(chipStyles.disabledLan.textDecorationLine, "line-through");
    assert.equal(chipStyles.disabledLan.cursor, "not-allowed");
    assert.equal(chipStyles.disabledLan.borderTopColor, "rgba(0, 0, 0, 0)", "disabled chip has no outline");
    assert.equal(chipStyles.disabledLan.bg, "rgba(0, 0, 0, 0)", "disabled chip has no filled button background");
    assert.ok(chipStyles.enabledUnselectedRole.borderTopWidth >= 1 && chipStyles.enabledUnselectedRole.borderTopColor !== "rgba(0, 0, 0, 0)", `enabled unselected role has hairline outline: ${JSON.stringify(chipStyles.enabledUnselectedRole)}`);
    await shot(page, "pair-390-nonet-change");

    const beforeRetryGets = deviceGets;
    const beforeRetryPosts = startPosts.length;
    noNetwork = false;
    const retryDevices = page.waitForResponse((res) => res.url().includes("/__vibesquad/devices"));
    const retryStart = page.waitForResponse((res) => res.url().includes("/__vibesquad/pair/start"));
    await page.getByTestId("pair-lan-unavailable-retry").click();
    await Promise.all([retryDevices, retryStart]);
    await page.locator(".pair-phone-qr").waitFor();
    assert.equal(await page.getByTestId("pair-lan-unavailable").count(), 0);
    assert.ok(deviceGets > beforeRetryGets, "Retry re-fetched devices");
    assert.ok(startPosts.length > beforeRetryPosts, "Retry re-minted pairing code");

    // 1440 no-network Change panel shot & layout check in a fresh desktop viewport page.
    noNetwork = true;
    const { page: desktopPage } = await openPage({
      url: baseUrl + "/",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: skinInit("final-mock", "dark"),
      routeHandlers: routes,
      defaultTimeout: 10_000,
    });
    await openPairModal(desktopPage);
    await desktopPage.getByTestId("pair-lan-unavailable").waitFor();
    await desktopPage.getByTestId("pair-options-toggle").click();
    await desktopPage.getByTestId("pair-options-panel").waitFor();
    const deskOv = await desktopPage.locator(".pair-modal-dialog .modal-body").evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth }));
    assert.ok(deskOv.sw <= deskOv.cw + 1, `no-net 1440 overflow: ${deskOv.sw} > ${deskOv.cw}`);
    await shot(desktopPage.locator(".pair-modal-dialog"), "pair-1440-nonet-change");
  });
});

test("bug-3787 notices: command layout, Copy button, retry labels, desktop badge, headings at 1440x900 and 390x844", { skip }, async (t) => {
  const noticeShotsDir = process.env.VS_TEST_3787_SHOTS || join(homedir(), ".cache", "vs-test-tmp", "bug-3787-notices", "shots");
  mkdirSync(noticeShotsDir, { recursive: true });
  const saveShot = async (target, name) => target.screenshot({ path: join(noticeShotsDir, `${name}.png`) });

  const baseNoNet = {
    code: "",
    pairUrl: null,
    pairIpUrl: null,
    lanIp: null,
    lanHttpsUrl: null,
    lanCaUrl: null,
    lanDesktopInstallerUrl: null,
    lanAndroidApkUrl: null,
    lanPairUrl: null,
    lanQrSvg: null,
    lanCertCovered: false,
    caHttpUrl: null,
    desktopSetupHttpUrl: null,
    androidApkHttpUrl: null,
    androidApkAvailable: false,
    caFingerprint: { full: FULL_FP, short: SHORT_FP },
    desktopInstallerSha256: null,
    androidApkSha256: null,
    meshnetHost: "",
    meshnetIp: null,
    expiresAt: NOW + 300_000,
    qrSvg: null,
    qrSvgIp: null,
  };

  const lanOk = {
    ...samplePair({ apkAvailable: false }),
    pairUrl: `https://${LAN_IP}:4180/pair?code=${FAKE_CODE}&fp=${FULL_FP}`,
    pairIpUrl: `https://${LAN_IP}:4180/pair?code=${FAKE_CODE}&fp=${FULL_FP}`,
    meshnetHost: "",
    meshnetIp: null,
    caHttpUrl: null,
    desktopSetupHttpUrl: null,
    androidApkHttpUrl: null,
    lanCertCovered: true,
  };

  const cases = [
    {
      name: "ip-changed-lan",
      status: 200,
      payload: { ...lanOk, lanCertAction: "meshnet-ip-changed" },
      heading: "Meshnet address changed · Home Wi-Fi works",
      command: true,
      rePairCount: 1,
      retryLabel: null,
      badge: "Found automatically on your network",
      shoot: true,
    },
    {
      name: "ip-changed-none",
      status: 503,
      payload: { ...baseNoNet, error: "Meshnet address changed", lanCertAction: "meshnet-ip-changed" },
      heading: "PHONE PAIRING UNAVAILABLE",
      command: true,
      rePairCount: 1,
      retryLabel: "I've restarted, check again",
      badge: "Unavailable right now",
      shoot: true,
    },
    {
      name: "uncovered-none",
      status: 503,
      payload: { ...baseNoNet, error: "Certificate does not cover Meshnet address", lanCertAction: "meshnet-uncovered" },
      heading: "PHONE PAIRING UNAVAILABLE",
      command: true,
      rePairCount: 1,
      retryLabel: "I've restarted, check again",
      badge: "Unavailable right now",
      shoot: true,
    },
    {
      name: "meshnet-new-lan",
      status: 200,
      payload: { ...lanOk, lanCertAction: "meshnet-new" },
      heading: "Meshnet needs a restart · Home Wi-Fi works",
      command: false,
      rePairCount: 1,
      retryLabel: null,
      badge: "Found automatically on your network",
      shoot: true,
    },
    {
      name: "lan-off",
      status: 503,
      payload: { ...baseNoNet, error: "Direct pairing is off", lanCertAction: "lan-off" },
      heading: "DIRECT PAIRING OFF",
      command: false,
      rePairCount: 0,
      retryLabel: "Check again",
      badge: "Unavailable right now",
      shoot: false,
    },
    {
      name: "restart-listener-none",
      status: 503,
      payload: { ...baseNoNet, error: "Listener needs restart", lanCertAction: "restart-listener" },
      heading: "PHONE PAIRING UNAVAILABLE",
      command: false,
      rePairCount: 0,
      retryLabel: "I've restarted, check again",
      badge: "Unavailable right now",
      shoot: false,
    },
    {
      name: "ca-key-problem-none",
      status: 503,
      payload: { ...baseNoNet, error: "Key damaged", lanCertAction: "ca-key-problem", lanCertDirectRefused: true },
      heading: "Phone security key damaged",
      command: true,
      rePairCount: 1,
      retryLabel: "I've restarted, check again",
      badge: "Unavailable right now",
      shoot: true,
    },
    {
      name: "restart-listener-meshnet",
      status: 200,
      payload: {
        ...samplePair({ apkAvailable: false }),
        lanIp: LAN_IP,
        lanCertCovered: false,
        lanPairUrl: null,
        lanQrSvg: null,
        lanHttpsUrl: null,
        lanCaUrl: null,
        lanDesktopInstallerUrl: null,
        lanAndroidApkUrl: null,
        lanCertAction: "restart-listener",
      },
      heading: "Home Wi-Fi needs a restart · Meshnet works",
      command: false,
      rePairCount: 0,
      retryLabel: null,
      badge: "Meshnet only right now",
      mustMatch: /Phone pairing over NordVPN Meshnet works now; no need to wait\./,
      shoot: false,
    },
    {
      name: "ca-key-problem-meshnet",
      status: 200,
      payload: {
        ...samplePair({ apkAvailable: false }),
        lanIp: LAN_IP,
        lanCertCovered: false,
        lanPairUrl: null,
        lanQrSvg: null,
        lanHttpsUrl: null,
        lanCaUrl: null,
        lanDesktopInstallerUrl: null,
        lanAndroidApkUrl: null,
        lanCertAction: "ca-key-problem",
      },
      heading: "Phone security key damaged · Meshnet works",
      command: true,
      rePairCount: 1,
      retryLabel: null,
      badge: "Meshnet only right now",
      mustMatch: /NordVPN Meshnet works now\./,
      shoot: false,
    },
    {
      name: "unverified-tls-refused",
      status: 503,
      payload: { ...baseNoNet, error: "Direct pairing couldn't start", lanCertAction: "unverified", lanCertDirectRefused: true },
      heading: "PHONE PAIRING UNAVAILABLE",
      command: "vs tls show",
      secondaryCommand: "vs tls renew",
      rePairCount: 0,
      allowPairAgain: true,
      retryLabel: "Retry",
      badge: "Unavailable right now",
      mustMatch: /Direct pairing couldn't start on this PC\./,
      mustNotMatch: /reopen this window|turn NordVPN Meshnet on|`/i,
      shoot: false,
    },
    {
      name: "no-net-no-action",
      status: 503,
      payload: { ...baseNoNet, error: "no LAN or Meshnet IP detected", lanCertCovered: null, lanCertAction: null },
      heading: "NO NETWORK AVAILABLE",
      command: false,
      rePairCount: 0,
      retryLabel: "Retry",
      badge: "Unavailable right now",
      noSteps: true,
      noFooterErr: true,
      noSummaryReason: true,
      shoot: false,
    },
    {
      name: "relay-only-no-action",
      status: 200,
      payload: {
        ...baseNoNet,
        code: FAKE_CODE,
        lanCertCovered: null,
        lanCertAction: null,
        relay: {
          endpoint: "wss://relay.example",
          hostId: "host-1",
          connected: true,
          link: `https://relay.example/#code=${FAKE_CODE}`,
          qrSvg: FAKE_QR("relay"),
        },
      },
      heading: null,
      command: false,
      rePairCount: 0,
      retryLabel: null,
      badge: "Unavailable right now",
      noSteps: true,
      relayFirstAboveFold: true,
      shoot: false,
    },
  ];

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    for (const vp of [
      { label: "1440", width: 1440, height: 900 },
      { label: "390", width: 390, height: 844 },
    ]) {
      for (const c of cases) {
        const routes = fixtureRoutes({ apkAvailable: false }).filter(([pat]) => !pat.includes("pair/start") && !pat.includes("/devices"));
        routes.push([
          "**/__vibesquad/devices",
          (r) =>
            r.fulfill({
              json: {
                ok: true,
                devices: sampleDevices(),
                caFingerprint: { full: FULL_FP, short: SHORT_FP },
                meshnetHost: c.payload.meshnetHost || "",
                meshnetIp: c.payload.meshnetIp || null,
                lanIp: c.payload.lanIp || null,
                lanCertCovered: c.payload.lanCertCovered,
                lanCertAction: c.payload.lanCertAction,
                lanCertDirectRefused: c.payload.lanCertDirectRefused ?? false,
                port: 4180,
              },
            }),
        ]);
        routes.push(["**/__vibesquad/pair/start", (r) => r.fulfill({ status: c.status, json: c.payload })]);

        const { page } = await openPage({
          url: baseUrl + "/",
          contextOptions: { viewport: { width: vp.width, height: vp.height }, permissions: ["clipboard-read", "clipboard-write"] },
          initScript: skinInit("final-mock", "dark"),
          routeHandlers: routes,
          defaultTimeout: 10_000,
        });

        await openPairModal(page);
        if (c.relayFirstAboveFold) {
          await page.getByTestId("relay-pair-card").waitFor();
        } else {
          await page.getByTestId("pair-lan-unavailable").waitFor();
        }

        const tag = `${c.name}-${vp.label}`;
        // Dialog accessibility check (Item 8): aria-modal + focus inside dialog on open.
        const dialog = page.locator(".pair-modal-dialog");
        assert.equal(await dialog.getAttribute("aria-modal"), "true", `${tag} aria-modal`);
        assert.equal(
          await page.evaluate(() => Boolean(document.activeElement?.closest(".pair-modal-dialog"))),
          true,
          `${tag} dialog takes focus on open`,
        );

        if (c.heading) {
          assert.equal((await page.getByTestId("pair-lan-unavailable-heading").innerText()).trim(), c.heading, tag);
        } else {
          assert.equal(await page.getByTestId("pair-lan-unavailable").count(), 0, `${tag} no banner expected`);
        }
        assert.equal((await page.getByTestId("desktop-pair-badge").innerText()).trim(), c.badge, tag);

        if (c.noSteps) {
          assert.equal(await page.getByTestId("pair-phone-steps").count(), 0, `${tag} steps must be hidden`);
        }
        if (c.noFooterErr) {
          assert.equal(await page.getByTestId("pair-error").count(), 0, `${tag} no repeated footer error`);
        }
        if (c.noSummaryReason) {
          const sumTxt = await page.getByTestId("pair-summary-text").innerText();
          assert.doesNotMatch(sumTxt, /No network available|Phone pairing unavailable/i, `${tag} summary must not repeat reason`);
        }
        if (c.relayFirstAboveFold) {
          const relayBox = await page.getByTestId("relay-pair-card").boundingBox();
          const summaryBox = await page.getByTestId("pair-summary-bar").boundingBox();
          assert.ok(relayBox && summaryBox, `${tag} relay and summary boxes exist`);
          assert.ok(relayBox.y < summaryBox.y, `${tag} relay card must come before summary bar`);
          assert.ok(relayBox.y >= 0 && relayBox.y < vp.height * 0.5, `${tag} relay card must start above the fold (y=${relayBox.y}, vh=${vp.height})`);
        }

        if (c.heading) {
          const noticeText = await page.getByTestId("pair-lan-unavailable-text").innerText();
          assert.equal((noticeText.match(/Phones already paired will need to pair again after the restart\./g) ?? []).length, c.rePairCount, `${tag} re-pair sentence`);
          if (c.rePairCount === 0 && !c.allowPairAgain) assert.doesNotMatch(noticeText, /pair again/i, `${tag} no re-pair claim`);
          if (c.allowPairAgain) assert.match(noticeText, /\(phones pair again\)/i, `${tag} mentions phones pair again`);
          assert.doesNotMatch(noticeText, /if this message stays/i, `${tag} no restart-alone claim`);
          if (c.mustMatch) assert.match(noticeText, c.mustMatch, `${tag} mustMatch`);
          if (c.mustNotMatch) assert.doesNotMatch(noticeText, c.mustNotMatch, `${tag} mustNotMatch`);
        }

        if (c.command) {
          const expectedCmd = typeof c.command === "string" ? c.command : "vs tls renew";
          if (!c.secondaryCommand) {
            const lead = page.getByTestId("pair-lan-command-lead");
            assert.equal(await lead.locator("b").count(), 1, `${tag} bold lead`);
            const noticeText = await page.getByTestId("pair-lan-unavailable-text").innerText();
            assert.match(noticeText, /in a terminal on this PC/i, `${tag} where to run`);
          }
          assert.equal((await page.getByTestId("pair-lan-command").innerText()).trim(), expectedCmd, `${tag} command text`);
          const copyBtn = page.getByTestId("pair-lan-command-copy");
          await copyBtn.click();
          await page.waitForFunction(() => {
            const txt = document.querySelector('[data-testid="pair-lan-command-copy"]')?.textContent?.trim();
            return txt === "Copied" || txt === "Couldn't copy";
          });
          const labelAfter = (await copyBtn.innerText()).trim();
          assert.ok(labelAfter === "Copied" || labelAfter === "Couldn't copy", `${tag} copy feedback: ${labelAfter}`);
          if (labelAfter === "Copied") {
            const clip = await page.evaluate(() => navigator.clipboard.readText()).catch(() => expectedCmd);
            assert.equal(clip, expectedCmd, `${tag} clipboard content`);
          }
          if (c.secondaryCommand) {
            assert.equal((await page.getByTestId("pair-lan-command-secondary").innerText()).trim(), c.secondaryCommand, `${tag} secondary command`);
            assert.equal(await page.getByTestId("pair-lan-command-secondary-copy").count(), 1, `${tag} secondary copy button`);
          }
        } else {
          assert.equal(await page.getByTestId("pair-lan-command").count(), 0, `${tag} no command block`);
        }

        if (c.retryLabel) {
          const retryBtn = page.getByTestId("pair-lan-unavailable-retry");
          assert.equal((await retryBtn.innerText()).trim(), c.retryLabel, `${tag} retry label`);
          const retryBox = await retryBtn.boundingBox();
          assert.ok(retryBox && retryBox.height >= 44 && retryBox.width >= 44, `${tag} retry tap target >= 44px: ${JSON.stringify(retryBox)}`);
        } else {
          assert.equal(await page.getByTestId("pair-lan-unavailable-retry").count(), 0, `${tag} no retry button when network works`);
        }

        const ov = await page.locator(".pair-modal-dialog .modal-body").evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth }));
        assert.ok(ov.sw <= ov.cw + 1, `${tag} horizontal overflow: ${ov.sw} > ${ov.cw}`);

        if (c.shoot) {
          await saveShot(page.locator(".pair-modal-dialog"), tag);
        }
        await page.close();
      }
    }
  });
});
