// Real-touch browser verification for unit-and-redesign-p4-bug-draw:
// Phone screenshot capture (without bug sheet, redacts password/pairing-code fields, tolerates cross-origin images),
// finger drawing (single pointer, second finger ignored, pointercancel, undo, clear, cancel keeps original, rotation),
// downscaling large photos, DPR sharpness, tap targets >= 44px on 390x844 and 360x640, and pixel verification of sent bytes.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
assert.equal(skip, false, `Browser test cannot be skipped: ${skip}`);

const SHOTS_OUT = process.env.BUG_DRAW_SHOTS || "";
const saveShot = async (page, name) => {
  if (!SHOTS_OUT) return;
  fs.mkdirSync(SHOTS_OUT, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_OUT, name) });
};

const BUG_TEAMS = {
  revision: "bug-draw-test",
  teams: [
    {
      id: "vibesquad",
      name: "VibeSquad",
      color: "#b07cf5",
      leadFlagTokens: 150000,
      leadAutoHandoffTokens: 250000,
      leadHardCapTokens: 300000,
      brainstormWarnTokens: 80000,
      brainstormRestartTokens: 150000,
      lanes: [
        { id: "vibesquad", name: "RiffBot", hub: true, paths: ["VibeSquad"] },
        { id: "bug-chaser", name: "Bug Chaser", kind: "bug", standing: true, paths: ["VibeSquad"] },
      ],
      paths: ["VibeSquad"],
    },
  ],
};

const PHONE_CTX = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  deviceScaleFactor: 2,
  colorScheme: "dark",
  userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36",
};
const NEW_LOOK_INIT = 'localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")';

function makeRouteHandlers(state) {
  return [
    ["**/api/teams", (r) => r.fulfill({ json: BUG_TEAMS })],
    ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: [] } })],
    [
      "https://cross-origin.example.test/**",
      (r) =>
        r.fulfill({
          status: 200,
          contentType: "image/png",
          body: Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
            "base64",
          ),
        }),
    ],
    [
      "**/__vibesquad/inbox/attachment*",
      async (r) => {
        const u = new URL(r.request().url());
        const body = r.request().postDataBuffer();
        state.uploads.push({
          cardId: u.searchParams.get("cardId"),
          contentType: r.request().headers()["content-type"],
          bytes: body ? Buffer.from(body) : Buffer.alloc(0),
        });
        return r.fulfill({ json: { ok: true, attachment: { path: "inbox-media/idea-42/shot.png" } } });
      },
    ],
    [
      "**/__vibesquad/inbox/send",
      async (r) => {
        state.sends.push(r.request().postDataJSON());
        return r.fulfill({ json: { ok: true } });
      },
    ],
    [
      "**/__vibesquad/inbox",
      async (r) => {
        state.cards.push(r.request().postDataJSON());
        return r.fulfill({ json: { ok: true, added: [{ id: "idea-42" }] } });
      },
    ],
  ];
}

async function dispatchTouch(page, selector, type, { id = 1, x, y }) {
  await page.evaluate(
    ({ sel, evtType, pid, cx, cy }) => {
      const el = document.querySelector(sel);
      if (!el) throw new Error(`Missing element ${sel}`);
      el.dispatchEvent(
        new PointerEvent(evtType, {
          bubbles: true,
          cancelable: true,
          pointerId: pid,
          pointerType: "touch",
          isPrimary: pid === 1 || pid === 101 || pid === 103,
          clientX: cx,
          clientY: cy,
          button: 0,
          buttons: evtType === "pointerup" || evtType === "pointercancel" ? 0 : 1,
        }),
      );
    },
    { sel: selector, evtType: type, pid: id, cx: x, cy: y },
  );
}

async function strokeCanvas(page, from, to, { id = 1 } = {}) {
  await dispatchTouch(page, '[data-testid="phone-bug-draw-canvas"]', "pointerdown", { id, x: from.x, y: from.y });
  const steps = 8;
  for (let i = 1; i <= steps; i++) {
    await dispatchTouch(page, '[data-testid="phone-bug-draw-canvas"]', "pointermove", {
      id,
      x: from.x + ((to.x - from.x) * i) / steps,
      y: from.y + ((to.y - from.y) * i) / steps,
    });
  }
  await dispatchTouch(page, '[data-testid="phone-bug-draw-canvas"]', "pointerup", { id, x: to.x, y: to.y });
}

function assertRedactionFill(rgb, label) {
  // Real drawRedactedBox fill is #1b142c = (27, 20, 44).
  const [r, g, b] = rgb;
  assert.ok(
    Math.abs(r - 27) <= 6 && Math.abs(g - 20) <= 6 && Math.abs(b - 44) <= 6,
    `${label} not painted with redaction fill #1b142c (27,20,44), got rgb(${r},${g},${b})`,
  );
}

async function checkDrawMetrics(page, label) {
  return page.evaluate((lbl) => {
    const m = document.querySelector('[data-testid="phone-bug-draw-modal"]');
    const stage = m.querySelector(".phone-bug-draw-stage").getBoundingClientRect();
    const controls = Array.from(m.querySelectorAll("button"));
    const smallTargets = controls
      .map((el) => ({ label: el.getAttribute("aria-label") || el.textContent?.trim(), r: el.getBoundingClientRect() }))
      .filter((c) => c.r.height < 44 || c.r.width < 44)
      .map((c) => `${c.label}: ${c.r.width}x${c.r.height}`);
    const clipButtons = controls
      .filter((el) => el.scrollWidth > el.clientWidth + 1)
      .map((el) => el.textContent?.trim());
    const undoRect = m.querySelector('[data-testid="phone-bug-draw-undo"]').getBoundingClientRect();
    const clearRect = m.querySelector('[data-testid="phone-bug-draw-clear"]').getBoundingClientRect();
    return {
      label: lbl,
      overflow: m.scrollWidth > m.clientWidth || document.documentElement.scrollWidth > document.documentElement.clientWidth,
      smallTargets,
      clipButtons,
      title: m.querySelector(".phone-bug-draw-title")?.textContent?.trim(),
      cancelText: m.querySelector('[data-testid="phone-bug-draw-cancel"]')?.textContent?.trim(),
      undoBelowStage: undoRect.top >= stage.bottom - 1,
      clearBelowStage: clearRect.top >= stage.bottom - 1,
      stageHeight: stage.height,
      canvasAria: !!document.querySelector('[data-testid="phone-bug-draw-canvas"]')?.getAttribute("aria-label"),
    };
  }, label);
}

test("phone bug screenshot, drawing, touch guards, rotation, redaction, tester scoping, downscale, pixel check & fallback", { timeout: 120_000 }, async (t) => {
  const state = { cards: [], uploads: [], sends: [] };
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: makeRouteHandlers(state),
      url: baseUrl + "/?demo=1&riff=1&calm=1&team=vibesquad",
      contextOptions: PHONE_CTX,
      initScript: NEW_LOOK_INIT,
    });

    const pill = page.getByTestId("phone-bug-pill-vibesquad");
    await pill.waitFor({ timeout: 15_000 });

    // Confirm final-mock .phone-bug-sheet rules do NOT restyle .tester-bug-sheet.
    const scopingCheck = await page.evaluate(() => {
      const phone = document.createElement("div");
      phone.className = "phone-bug-sheet";
      phone.style.visibility = "hidden";
      const tester = document.createElement("div");
      tester.className = "phone-bug-sheet tester-bug-sheet";
      tester.style.visibility = "hidden";
      document.body.append(phone, tester);
      const bodyFont = getComputedStyle(document.body).fontFamily;
      const phoneFont = getComputedStyle(phone).fontFamily;
      const testerFont = getComputedStyle(tester).fontFamily;
      phone.remove();
      tester.remove();
      return { bodyFont, phoneFont, testerFont, theme: document.documentElement.getAttribute("data-theme"), skin: document.documentElement.getAttribute("data-skin") };
    });
    assert.equal(scopingCheck.skin, "final-mock", "test should run in final-mock new look");
    assert.equal(scopingCheck.theme, "dark", "test should run in dark theme");
    assert.equal(scopingCheck.testerFont, scopingCheck.bodyFont, "final-mock .phone-bug-sheet rules must not change tester-bug-sheet font");
    assert.notEqual(scopingCheck.phoneFont, scopingCheck.testerFont, "phone-bug-sheet should use final-mock mono font while tester-bug-sheet stays untouched");

    // Inject bright high-contrast fixtures for every sensitive field/pairing/contenteditable area
    // plus a cross-origin image behind the sheet to prove real redaction fill and taint safety.
    await page.evaluate(async () => {
      const box = document.createElement("div");
      box.id = "bug-draw-fixture";
      box.style.cssText = "position:fixed;left:12px;top:64px;right:12px;z-index:10;display:grid;gap:6px;padding:8px;background:#21163d;border:1px solid #54428a;";

      const pwInput = document.createElement("input");
      pwInput.type = "password";
      pwInput.value = "TopSecretPassword123";
      pwInput.setAttribute("aria-label", "Password fixture");
      pwInput.style.cssText = "width:100%;height:34px;background:#ffffff;color:#000000;border:1px solid #54428a;";

      const pairCard = document.createElement("div");
      pairCard.setAttribute("data-testid", "phone-pair-code-card");
      pairCard.style.cssText = "height:34px;padding:4px 8px;background:#ffeb3b;color:#000000;font-weight:700;font-size:18px;";
      pairCard.textContent = "987 654";

      const relayBrowserLink = document.createElement("code");
      relayBrowserLink.setAttribute("data-testid", "relay-browser-link");
      relayBrowserLink.style.cssText = "display:block;height:32px;padding:4px 8px;background:#00e5ff;color:#000000;";
      relayBrowserLink.textContent = "https://relay.example.test/#secret";

      const relayQrCaption = document.createElement("span");
      relayQrCaption.setAttribute("data-testid", "relay-qr-caption");
      relayQrCaption.style.cssText = "display:block;height:32px;padding:4px 8px;background:#ff9800;color:#000000;";
      relayQrCaption.textContent = "Scan with the VibeSquad app";

      const relayQr = document.createElement("div");
      relayQr.className = "pair-relay-qr";
      relayQr.style.cssText = "width:120px;height:40px;background:#ffffff;color:#000000;";
      relayQr.textContent = "QR";

      const relayConfirm = document.createElement("p");
      relayConfirm.className = "remote-pair-help remote-pair-relay";
      relayConfirm.setAttribute("data-testid", "relay-confirm");
      relayConfirm.style.cssText = "margin:0;height:34px;padding:4px 8px;background:#f44336;color:#ffffff;";
      relayConfirm.innerHTML = '<span>Code <b>987 654</b></span>';

      const editable = document.createElement("div");
      editable.setAttribute("contenteditable", "true");
      editable.setAttribute("data-testid", "editable-fixture");
      editable.style.cssText = "height:34px;padding:4px 8px;background:#ffffff;color:#000000;";
      editable.textContent = "Private draft note";

      const img = document.createElement("img");
      img.src = "https://cross-origin.example.test/avatar.png";
      img.alt = "Cross origin fixture";
      img.style.cssText = "width:40px;height:40px;object-fit:cover;";

      box.append(pwInput, pairCard, relayBrowserLink, relayQrCaption, relayQr, relayConfirm, editable, img);
      document.body.appendChild(box);
      await new Promise((r) => {
        if (img.complete) r();
        else {
          img.onload = r;
          img.onerror = r;
          setTimeout(r, 1000);
        }
      });
    });

    // Open bug sheet
    await pill.tap();
    const sheet = page.getByTestId("phone-bug-sheet");
    await sheet.waitFor({ timeout: 5000 });
    await page.waitForTimeout(150);

    // Verify tap targets & no overflow on bug sheet at 390x844
    const sheetMetrics = await page.evaluate(() => {
      const dialog = document.querySelector(".phone-bug-sheet");
      const controls = Array.from(dialog.querySelectorAll("button, label.btn"));
      return {
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        smallTargets: controls
          .map((el) => ({ text: el.textContent?.trim(), r: el.getBoundingClientRect() }))
          .filter((c) => c.r.width > 0 && (c.r.height < 44 || c.r.width < 44))
          .map((c) => `${c.text}: ${c.r.width}x${c.r.height}`),
        hasScreenshotAria: !!dialog.querySelector('[data-testid="phone-bug-screenshot"]')?.getAttribute("aria-label"),
      };
    });
    assert.equal(sheetMetrics.overflow, false, "bug sheet overflows horizontally at 390x844");
    assert.deepEqual(sheetMetrics.smallTargets, [], `targets under 44px on bug sheet: ${sheetMetrics.smallTargets.join(", ")}`);
    assert.equal(sheetMetrics.hasScreenshotAria, true, "Screenshot button needs aria-label");

    // Tap Screenshot -> opens draw view without tainting from cross-origin image
    await page.getByTestId("phone-bug-screenshot").tap();
    const drawModal = page.getByTestId("phone-bug-draw-modal");
    await drawModal.waitFor({ timeout: 10_000 });
    const drawCanvas = page.getByTestId("phone-bug-draw-canvas");
    await drawCanvas.waitFor({ timeout: 5000 });
    await page.waitForTimeout(200);

    // High-DPR sharpness check: canvas backing width ≈ 2x CSS width
    const dprCheck = await page.evaluate(() => {
      const c = document.querySelector('[data-testid="phone-bug-draw-canvas"]');
      const r = c.getBoundingClientRect();
      return { backingW: c.width, cssW: r.width, dpr: window.devicePixelRatio };
    });
    assert.ok(dprCheck.backingW >= dprCheck.cssW * 1.8, `expected sharp high-DPR canvas (${dprCheck.backingW} vs css ${dprCheck.cssW})`);

    // Check title, labels, Undo/Clear thumb reach, tap targets & no overflow at 390x844
    const drawMetrics390 = await checkDrawMetrics(page, "390x844");
    assert.equal(drawMetrics390.overflow, false, "draw modal overflows at 390x844");
    assert.deepEqual(drawMetrics390.smallTargets, [], `draw targets <44px at 390x844: ${drawMetrics390.smallTargets.join(", ")}`);
    assert.deepEqual(drawMetrics390.clipButtons, [], `clipped buttons at 390x844: ${drawMetrics390.clipButtons.join(", ")}`);
    assert.equal(drawMetrics390.title, "Draw with your finger");
    assert.equal(drawMetrics390.cancelText, "Discard drawing");
    assert.equal(drawMetrics390.undoBelowStage, true, "Undo must be at the bottom within thumb reach");
    assert.equal(drawMetrics390.clearBelowStage, true, "Clear must be at the bottom within thumb reach");
    assert.equal(drawMetrics390.canvasAria, true, "drawing canvas needs aria-label");

    // Verify screenshot painted REAL redaction fill #1b142c on every sensitive fixture
    const redactCheck = await page.evaluate(() => {
      const img = document.querySelector(".phone-bug-draw-img");
      const c = document.createElement("canvas");
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0);
      const sx = c.width / window.innerWidth;
      const sy = c.height / window.innerHeight;
      const sample = (sel) => {
        const el = document.querySelector(sel);
        const rect = el.getBoundingClientRect();
        const x = Math.round((rect.left + 6) * sx);
        const y = Math.round((rect.top + 6) * sy);
        const d = ctx.getImageData(x, y, 1, 1).data;
        return [d[0], d[1], d[2]];
      };
      return {
        pw: sample('#bug-draw-fixture input[type="password"]'),
        pair: sample('#bug-draw-fixture [data-testid="phone-pair-code-card"]'),
        relayBrowserLink: sample('#bug-draw-fixture [data-testid="relay-browser-link"]'),
        relayQrCaption: sample('#bug-draw-fixture [data-testid="relay-qr-caption"]'),
        relayQr: sample("#bug-draw-fixture .pair-relay-qr"),
        relayConfirm: sample('#bug-draw-fixture [data-testid="relay-confirm"]'),
        editable: sample('#bug-draw-fixture [data-testid="editable-fixture"]'),
      };
    });
    assertRedactionFill(redactCheck.pw, "password field");
    assertRedactionFill(redactCheck.pair, "phone-pair-code-card");
    assertRedactionFill(redactCheck.relayBrowserLink, "relay-browser-link");
    assertRedactionFill(redactCheck.relayQrCaption, "relay-qr-caption");
    assertRedactionFill(redactCheck.relayQr, ".pair-relay-qr");
    assertRedactionFill(redactCheck.relayConfirm, "relay-confirm digits");
    assertRedactionFill(redactCheck.editable, "contenteditable area");

    // Real touch test: single finger draws, second finger ignored, pointercancel drops stroke
    const box = await drawCanvas.boundingBox();
    assert.ok(box && box.width > 100 && box.height > 100);

    // 1st stroke with second finger injected mid-gesture
    await dispatchTouch(page, '[data-testid="phone-bug-draw-canvas"]', "pointerdown", { id: 101, x: box.x + box.width * 0.2, y: box.y + box.height * 0.35 });
    await dispatchTouch(page, '[data-testid="phone-bug-draw-canvas"]', "pointermove", { id: 101, x: box.x + box.width * 0.5, y: box.y + box.height * 0.35 });
    await dispatchTouch(page, '[data-testid="phone-bug-draw-canvas"]', "pointerdown", { id: 102, x: box.x + box.width * 0.2, y: box.y + box.height * 0.7 });
    await dispatchTouch(page, '[data-testid="phone-bug-draw-canvas"]', "pointermove", { id: 102, x: box.x + box.width * 0.8, y: box.y + box.height * 0.7 });
    await dispatchTouch(page, '[data-testid="phone-bug-draw-canvas"]', "pointerup", { id: 102, x: box.x + box.width * 0.8, y: box.y + box.height * 0.7 });
    await dispatchTouch(page, '[data-testid="phone-bug-draw-canvas"]', "pointermove", { id: 101, x: box.x + box.width * 0.8, y: box.y + box.height * 0.35 });
    await dispatchTouch(page, '[data-testid="phone-bug-draw-canvas"]', "pointerup", { id: 101, x: box.x + box.width * 0.8, y: box.y + box.height * 0.35 });
    assert.equal(await drawCanvas.getAttribute("data-stroke-count"), "1", "second finger must be ignored");

    // pointercancel must not commit a stroke
    await dispatchTouch(page, '[data-testid="phone-bug-draw-canvas"]', "pointerdown", { id: 103, x: box.x + box.width * 0.2, y: box.y + box.height * 0.55 });
    await dispatchTouch(page, '[data-testid="phone-bug-draw-canvas"]', "pointermove", { id: 103, x: box.x + box.width * 0.7, y: box.y + box.height * 0.55 });
    await dispatchTouch(page, '[data-testid="phone-bug-draw-canvas"]', "pointercancel", { id: 103, x: box.x + box.width * 0.7, y: box.y + box.height * 0.55 });
    assert.equal(await drawCanvas.getAttribute("data-stroke-count"), "1", "pointercancel must drop the stroke");

    // Draw a 2nd stroke in Teal (#4fd6cf) and save r2 screenshot at 390x844
    await page.getByTestId("phone-bug-color-cyan").tap();
    await strokeCanvas(page, { x: box.x + box.width * 0.25, y: box.y + box.height * 0.5 }, { x: box.x + box.width * 0.75, y: box.y + box.height * 0.65 });
    assert.equal(await drawCanvas.getAttribute("data-stroke-count"), "2");
    await page.waitForTimeout(100);
    await saveShot(page, "r2-draw-390x844.png");

    // Undo removes exactly one stroke
    await page.getByTestId("phone-bug-draw-undo").tap();
    assert.equal(await drawCanvas.getAttribute("data-stroke-count"), "1");

    // Rotate viewport to landscape (844x390) -> drawing survives and stays inside viewport
    await page.setViewportSize({ width: 844, height: 390 });
    await page.waitForTimeout(200);
    const rotated = await page.evaluate(() => {
      const c = document.querySelector('[data-testid="phone-bug-draw-canvas"]');
      const r = c.getBoundingClientRect();
      const ctx = c.getContext("2d");
      const data = ctx.getImageData(0, 0, c.width, c.height).data;
      let nonEmpty = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i] > 0) nonEmpty++;
      return {
        strokeCount: c.getAttribute("data-stroke-count"),
        nonEmpty,
        fits: r.top >= 0 && r.bottom <= window.innerHeight && r.left >= 0 && r.right <= window.innerWidth,
      };
    });
    assert.equal(rotated.strokeCount, "1", "rotation must keep strokes");
    assert.ok(rotated.nonEmpty > 50, "rotation must redraw existing stroke pixels onto resized canvas");
    assert.equal(rotated.fits, true, "rotated drawing frame must fit inside landscape viewport");

    // Check 360x640 compact phone size and save r2 screenshot
    await page.setViewportSize({ width: 360, height: 640 });
    await page.waitForTimeout(200);
    const drawMetrics360 = await checkDrawMetrics(page, "360x640");
    assert.equal(drawMetrics360.overflow, false, "draw modal overflows at 360x640");
    assert.deepEqual(drawMetrics360.smallTargets, [], `draw targets <44px at 360x640: ${drawMetrics360.smallTargets.join(", ")}`);
    assert.deepEqual(drawMetrics360.clipButtons, [], `clipped buttons at 360x640: ${drawMetrics360.clipButtons.join(", ")}`);
    assert.equal(drawMetrics360.undoBelowStage, true);
    assert.equal(drawMetrics360.clearBelowStage, true);
    assert.ok(drawMetrics360.stageHeight >= 440, `expected tightened bars giving >=440px stage at 360x640, got ${drawMetrics360.stageHeight}`);
    await saveShot(page, "r2-draw-360x640.png");

    // Back to 390x844, verify Clear works, draw fresh Red stroke, tap Done
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(200);
    await page.getByTestId("phone-bug-draw-clear").tap();
    assert.equal(await drawCanvas.getAttribute("data-stroke-count"), "0");
    await page.getByTestId("phone-bug-color-red").tap();
    const box2 = await drawCanvas.boundingBox();
    await strokeCanvas(page, { x: box2.x + box2.width * 0.2, y: box2.y + box2.height * 0.5 }, { x: box2.x + box2.width * 0.8, y: box2.y + box2.height * 0.5 });
    assert.equal(await drawCanvas.getAttribute("data-stroke-count"), "1");
    await page.getByTestId("phone-bug-draw-done").tap();
    await drawModal.waitFor({ state: "detached", timeout: 5000 });
    assert.equal(await page.getByTestId("phone-bug-shots").textContent(), "1 attached");

    // Re-open the attached shot, draw a Yellow stroke, tap Discard drawing -> keeps the previous Red-only picture
    await page.getByTestId("phone-bug-thumb-0").tap();
    await drawModal.waitFor({ timeout: 5000 });
    await page.getByTestId("phone-bug-color-amber").tap();
    const box3 = await drawCanvas.boundingBox();
    await strokeCanvas(page, { x: box3.x + box3.width * 0.2, y: box3.y + box3.height * 0.2 }, { x: box3.x + box3.width * 0.8, y: box3.y + box3.height * 0.2 });
    await page.getByTestId("phone-bug-draw-cancel").tap();
    await drawModal.waitFor({ state: "detached", timeout: 5000 });
    assert.equal(await page.getByTestId("phone-bug-shots").textContent(), "1 attached");

    // Attach a large 2600x1950 PNG via Gallery -> verifies downscale <= 1920px before sending
    const bigPngBase64 = await page.evaluate(() => {
      const c = document.createElement("canvas");
      c.width = 2600;
      c.height = 1950;
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#182038";
      ctx.fillRect(0, 0, c.width, c.height);
      return c.toDataURL("image/png").split(",")[1];
    });
    await page.locator('[data-testid="phone-bug-gallery"] input[type="file"]').setInputFiles({
      name: "huge-camera-photo.png",
      mimeType: "image/png",
      buffer: Buffer.from(bigPngBase64, "base64"),
    });
    await drawModal.waitFor({ timeout: 10_000 });
    await page.getByTestId("phone-bug-color-red").tap();
    const box4 = await drawCanvas.boundingBox();
    await strokeCanvas(page, { x: box4.x + box4.width * 0.2, y: box4.y + box4.height * 0.5 }, { x: box4.x + box4.width * 0.8, y: box4.y + box4.height * 0.5 });
    await page.getByTestId("phone-bug-draw-done").tap();
    await drawModal.waitFor({ state: "detached", timeout: 10_000 });

    assert.equal(await page.getByTestId("phone-bug-shots").textContent(), "2 attached");
    await page.getByLabel("Bug description").fill("Header overlaps on mobile");

    // Send report -> check card destination, dimensions, size, and ACTUAL PIXELS of sent image
    await page.getByTestId("phone-bug-send").tap();
    await sheet.waitFor({ state: "detached", timeout: 10_000 });

    assert.equal(state.cards.length, 1);
    assert.equal(state.cards[0].teamId, "vibesquad");
    assert.equal(state.cards[0].laneId, "bug-chaser");
    assert.equal(state.cards[0].source, "phone-apk");
    assert.equal(state.uploads.length, 2);
    assert.equal(state.sends.length, 1);
    assert.equal(state.sends[0].cardId, "idea-42");

    // Verify pixels of BOTH uploaded images in browser
    for (const [idx, up] of state.uploads.entries()) {
      assert.ok(up.bytes.length > 0 && up.bytes.length <= 8 * 1024 * 1024, `upload ${idx} size ${up.bytes.length} out of bounds`);
      const info = await page.evaluate(
        async ({ b64, mime }) => {
          const bin = atob(b64);
          const arr = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
          const bmp = await createImageBitmap(new Blob([arr], { type: mime }));
          const c = document.createElement("canvas");
          c.width = bmp.width;
          c.height = bmp.height;
          const ctx = c.getContext("2d");
          ctx.drawImage(bmp, 0, 0);
          const data = ctx.getImageData(0, Math.floor(c.height / 2), c.width, 1).data;
          let redHits = 0;
          for (let x = 0; x < c.width; x++) {
            const r = data[x * 4];
            const g = data[x * 4 + 1];
            const b = data[x * 4 + 2];
            if (r > 210 && g < 110 && b < 150) redHits++;
          }
          const topData = ctx.getImageData(0, Math.floor(c.height * 0.2), c.width, 1).data;
          let yellowHits = 0;
          for (let x = 0; x < c.width; x++) {
            const r = topData[x * 4];
            const g = topData[x * 4 + 1];
            const b = topData[x * 4 + 2];
            if (r > 235 && g > 175 && g < 215 && b > 80 && b < 130) yellowHits++;
          }
          bmp.close();
          return { width: c.width, height: c.height, redHits, yellowHits };
        },
        { b64: up.bytes.toString("base64"), mime: up.contentType },
      );
      assert.ok(info.width <= 1920 && info.height <= 1920, `upload ${idx} not downscaled: ${info.width}x${info.height}`);
      assert.ok(info.redHits >= 20, `upload ${idx} missing drawn red stroke pixels along midline (redHits=${info.redHits})`);
      if (idx === 0) {
        assert.equal(info.yellowHits, 0, `upload 0 should not contain cancelled yellow stroke (yellowHits=${info.yellowHits})`);
      }
      if (idx === 1) {
        assert.equal(info.width, 1920, `huge 2600x1950 photo should scale to 1920 wide, got ${info.width}`);
        assert.equal(info.height, 1440, `huge 2600x1950 photo should keep 4:3 ratio (1440 tall), got ${info.height}`);
      }
    }

    // Verify canvas failure fallback leaves Camera and Gallery usable
    await pill.tap();
    await sheet.waitFor({ timeout: 5000 });
    await page.evaluate(() => {
      const orig = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function () {
        return null;
      };
      window.__restoreCanvas = () => {
        HTMLCanvasElement.prototype.getContext = orig;
      };
    });
    await page.getByTestId("phone-bug-screenshot").tap();
    await page.getByTestId("phone-bug-error").waitFor({ timeout: 5000 });
    const errText = await page.getByTestId("phone-bug-error").textContent();
    assert.match(errText ?? "", /Camera or Gallery/i, `expected plain fallback error, got: ${errText}`);
    assert.equal(await page.locator('[data-testid="phone-bug-attach"] input[type="file"]').isDisabled(), false, "Camera must stay usable after failure");
    assert.equal(await page.locator('[data-testid="phone-bug-gallery"] input[type="file"]').isDisabled(), false, "Gallery must stay usable after failure");
    await page.evaluate(() => window.__restoreCanvas());
  });
});

test("long chat (>2600 nodes) scrolled to bottom captures visible bottom text and offscreen-parent escaping children", { timeout: 120_000 }, async (t) => {
  const state = { cards: [], uploads: [], sends: [] };
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: makeRouteHandlers(state),
      url: baseUrl + "/?demo=1&riff=1&calm=1&team=vibesquad",
      contextOptions: PHONE_CTX,
      initScript: NEW_LOOK_INIT,
    });

    const pill = page.getByTestId("phone-bug-pill-vibesquad");
    await pill.waitFor({ timeout: 15_000 });

    const mountLongChat = async () =>
      page.evaluate(() => {
        document.getElementById("long-chat-fixture")?.remove();
        document.getElementById("offscreen-escape-fixture")?.remove();

        // > 3,000 DOM nodes scrolled all the way to the bottom.
        const chat = document.createElement("div");
        chat.id = "long-chat-fixture";
        chat.style.cssText = "position:fixed;left:0;top:60px;right:0;bottom:0;overflow-y:auto;background:#140c26;padding:12px;display:flex;flex-direction:column;gap:8px;box-sizing:border-box;";
        for (let i = 0; i < 600; i++) {
          const row = document.createElement("div");
          row.className = "lc-row";
          row.style.cssText = "padding:8px;background:#21163d;border:1px solid #3c2f6b;color:#d9cde9;font:14px/1.3 sans-serif;";
          const head = document.createElement("div");
          const who = document.createElement("span");
          who.textContent = `msg-${i}`;
          const body = document.createElement("p");
          body.style.cssText = "margin:4px 0 0;";
          body.textContent = `Earlier chat line ${i}`;
          const tag = document.createElement("em");
          tag.textContent = "ok";
          head.append(who, tag);
          row.append(head, body);
          chat.appendChild(row);
        }
        const bottom = document.createElement("div");
        bottom.id = "long-chat-bottom";
        bottom.style.cssText = "flex:none;padding:14px 12px;background:#00e676;color:#05110a;font:700 18px/1.2 sans-serif;border:2px solid #05110a;";
        bottom.textContent = "BOTTOM CHAT MARKER";
        chat.appendChild(bottom);
        document.body.appendChild(chat);
        chat.scrollTop = chat.scrollHeight;

        // Offscreen parents that still have visible fixed, absolute, and overflowing children.
        const offHost = document.createElement("div");
        offHost.id = "offscreen-escape-fixture";
        offHost.style.cssText = "position:static;";

        const offFixedParent = document.createElement("div");
        offFixedParent.style.cssText = "position:relative;top:-1200px;width:40px;height:40px;overflow:hidden;";
        const fixedChild = document.createElement("div");
        fixedChild.style.cssText = "position:fixed;left:16px;top:90px;width:44px;height:28px;background:#ff00ff;z-index:30;";
        offFixedParent.appendChild(fixedChild);

        const offAbsParent = document.createElement("div");
        offAbsParent.style.cssText = "position:static;margin-top:-1200px;width:40px;height:40px;";
        const absChild = document.createElement("div");
        absChild.style.cssText = "position:absolute;right:16px;top:90px;width:44px;height:28px;background:#ff6d00;z-index:30;";
        offAbsParent.appendChild(absChild);

        const offOverflowParent = document.createElement("div");
        offOverflowParent.style.cssText = "position:fixed;left:120px;top:-400px;width:44px;height:28px;overflow:visible;z-index:30;";
        const overflowChild = document.createElement("div");
        overflowChild.style.cssText = "margin-top:490px;width:44px;height:28px;background:#2979ff;";
        offOverflowParent.appendChild(overflowChild);

        offHost.append(offFixedParent, offAbsParent, offOverflowParent);
        document.body.appendChild(offHost);

        return {
          totalNodes: chat.querySelectorAll("*").length,
          bottomRect: bottom.getBoundingClientRect().toJSON(),
        };
      });

    const fixture = await mountLongChat();
    assert.ok(fixture.totalNodes > 2600, `expected >2600 chat nodes, got ${fixture.totalNodes}`);

    const verifyCapture = async (shotName) => {
      await pill.tap();
      const sheet = page.getByTestId("phone-bug-sheet");
      await sheet.waitFor({ timeout: 5000 });
      const t0 = Date.now();
      await page.getByTestId("phone-bug-screenshot").tap();
      const drawModal = page.getByTestId("phone-bug-draw-modal");
      await drawModal.waitFor({ timeout: 15_000 });
      const captureMs = Date.now() - t0;
      await page.waitForTimeout(150);
      await saveShot(page, shotName);

      const probe = await page.evaluate(() => {
        const img = document.querySelector(".phone-bug-draw-img");
        const c = document.createElement("canvas");
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        const ctx = c.getContext("2d");
        ctx.drawImage(img, 0, 0);
        const sx = c.width / window.innerWidth;
        const sy = c.height / window.innerHeight;
        const countMatch = (rect, pred) => {
          const x0 = Math.max(0, Math.floor(rect.left * sx));
          const y0 = Math.max(0, Math.floor(rect.top * sy));
          const w = Math.max(1, Math.min(c.width - x0, Math.ceil(rect.width * sx)));
          const h = Math.max(1, Math.min(c.height - y0, Math.ceil(rect.height * sy)));
          const data = ctx.getImageData(x0, y0, w, h).data;
          let hits = 0;
          for (let i = 0; i < data.length; i += 4) if (pred(data[i], data[i + 1], data[i + 2])) hits++;
          return hits;
        };
        const bottomRect = document.getElementById("long-chat-bottom").getBoundingClientRect();
        return {
          bottomGreenHits: countMatch(bottomRect, (r, g, b) => r < 40 && g > 200 && b > 90 && b < 145),
          bottomDarkTextHits: countMatch(bottomRect, (r, g, b) => r < 30 && g < 35 && b < 30),
          fixedHits: countMatch({ left: 16, top: 90, width: 44, height: 28 }, (r, g, b) => r > 220 && g < 40 && b > 220),
          absHits: countMatch({ left: window.innerWidth - 60, top: 90, width: 44, height: 28 }, (r, g, b) => r > 220 && g > 80 && g < 140 && b < 40),
          overflowHits: countMatch({ left: 120, top: 90, width: 44, height: 28 }, (r, g, b) => r < 70 && g > 95 && g < 150 && b > 220),
        };
      });
      console.log(`[long-chat ${shotName}] nodes=${fixture.totalNodes} captureMs=${captureMs}`, probe);
      assert.ok(probe.bottomGreenHits > 500, `bottom chat message background missing (${JSON.stringify(probe)})`);
      assert.ok(probe.bottomDarkTextHits > 80, `bottom chat message dark text missing (${JSON.stringify(probe)})`);
      assert.ok(probe.fixedHits > 100, `visible fixed child of offscreen parent missing (${JSON.stringify(probe)})`);
      assert.ok(probe.absHits > 100, `visible absolute child of offscreen parent missing (${JSON.stringify(probe)})`);
      assert.ok(probe.overflowHits > 100, `visible overflowing child of offscreen parent missing (${JSON.stringify(probe)})`);

      await page.getByTestId("phone-bug-draw-cancel").tap();
      await drawModal.waitFor({ state: "detached", timeout: 5000 });
      await page.getByRole("button", { name: "Close report a bug" }).tap();
      await sheet.waitFor({ state: "detached", timeout: 5000 });
    };

    await verifyCapture("r2-long-chat-390x844.png");
    await page.setViewportSize({ width: 360, height: 640 });
    await page.evaluate(() => {
      const chat = document.getElementById("long-chat-fixture");
      chat.scrollTop = chat.scrollHeight;
    });
    await page.waitForTimeout(150);
    await verifyCapture("r2-long-chat-360x640.png");
  });
});

test("capture timeout stops walk and restores sheet; visible node budget throws plain error", { timeout: 120_000 }, async (t) => {
  const state = { cards: [], uploads: [], sends: [] };
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: makeRouteHandlers(state),
      url: baseUrl + "/?demo=1&riff=1&calm=1&team=vibesquad",
      contextOptions: PHONE_CTX,
      initScript: NEW_LOOK_INIT,
    });

    const pill = page.getByTestId("phone-bug-pill-vibesquad");
    await pill.waitFor({ timeout: 15_000 });

    // 1) Timeout test: advance performance.now past the 8s deadline after 40 getComputedStyle calls.
    await page.evaluate(() => {
      const wrap = document.createElement("div");
      wrap.id = "timeout-fixture";
      wrap.style.cssText = "position:fixed;left:0;top:60px;right:0;bottom:0;z-index:10;overflow-y:auto;background:#140c26;pointer-events:none;";
      for (let i = 0; i < 1200; i++) {
        const d = document.createElement("div");
        d.textContent = `row ${i}`;
        d.style.cssText = "height:18px;color:#fff;";
        wrap.appendChild(d);
      }
      document.body.appendChild(wrap);

      let offset = 0;
      let calls = 0;
      const origNow = performance.now.bind(performance);
      const origGcs = window.getComputedStyle.bind(window);
      window.__timeoutStats = { get calls() { return calls; } };
      performance.now = () => origNow() + offset;
      window.getComputedStyle = (...args) => {
        calls++;
        if (calls === 40) offset = 10_000;
        return origGcs(...args);
      };
      window.__restoreTimeoutHooks = () => {
        performance.now = origNow;
        window.getComputedStyle = origGcs;
        wrap.remove();
      };
    });

    await pill.tap();
    const sheet = page.getByTestId("phone-bug-sheet");
    await sheet.waitFor({ timeout: 5000 });
    await page.getByTestId("phone-bug-screenshot").tap();
    await page.getByTestId("phone-bug-error").waitFor({ timeout: 5000 });
    const timeoutErr = await page.getByTestId("phone-bug-error").textContent();
    assert.match(timeoutErr ?? "", /Camera or Gallery/i, `timeout must show plain error, got: ${timeoutErr}`);
    const afterTimeout = await page.evaluate(() => ({
      calls: window.__timeoutStats.calls,
      sheetHidden: document.querySelector('[data-testid="phone-bug-sheet"]')?.classList.contains("is-capturing"),
      sheetVis: getComputedStyle(document.querySelector('[data-testid="phone-bug-sheet"]')).visibility,
    }));
    assert.ok(afterTimeout.calls < 500, `walk should abort promptly on timeout, got ${afterTimeout.calls} getComputedStyle calls`);
    assert.equal(afterTimeout.sheetHidden, false, "sheet must return after timeout");
    assert.equal(afterTimeout.sheetVis, "visible", "sheet must be visible again after timeout");
    assert.equal(await page.locator('[data-testid="phone-bug-attach"] input[type="file"]').isDisabled(), false);
    assert.equal(await page.locator('[data-testid="phone-bug-gallery"] input[type="file"]').isDisabled(), false);
    await page.evaluate(() => window.__restoreTimeoutHooks());

    // 2) Visible node budget test: >2500 visible tiles inside viewport must throw plain error (no partial picture).
    await page.evaluate(() => {
      const grid = document.createElement("div");
      grid.id = "budget-fixture";
      grid.style.cssText = "position:fixed;inset:0;z-index:15;display:flex;flex-wrap:wrap;align-content:flex-start;background:#140c26;";
      const frag = document.createDocumentFragment();
      for (let i = 0; i < 2600; i++) {
        const tile = document.createElement("div");
        tile.style.cssText = "width:6px;height:6px;background:#4fd6cf;";
        frag.appendChild(tile);
      }
      grid.appendChild(frag);
      document.body.appendChild(grid);
    });
    await page.getByTestId("phone-bug-screenshot").tap();
    await page.getByTestId("phone-bug-error").waitFor({ timeout: 10_000 });
    const budgetErr = await page.getByTestId("phone-bug-error").textContent();
    assert.match(budgetErr ?? "", /Camera or Gallery/i, `node budget overflow must throw plain error, got: ${budgetErr}`);
    assert.equal(await page.locator('[data-testid="phone-bug-draw-modal"]').count(), 0, "must not open partial screenshot when node budget runs out");
  });
});
