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

test("phone bug screenshot, drawing, touch guards, rotation, redaction, downscale, pixel check & fallback", { timeout: 120_000 }, async (t) => {
  const state = { cards: [], uploads: [], sends: [] };
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: makeRouteHandlers(state),
      url: baseUrl + "/?demo=1&riff=1&calm=1&team=vibesquad",
      contextOptions: {
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        deviceScaleFactor: 2,
        userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36",
      },
      initScript: 'localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
    });

    const pill = page.getByTestId("phone-bug-pill-vibesquad");
    await pill.waitFor({ timeout: 15_000 });

    // Inject a fixture password field, pairing-code card, and cross-origin image behind the sheet
    // to prove screenshot redaction and cross-origin taint safety live.
    await page.evaluate(async () => {
      const box = document.createElement("div");
      box.id = "bug-draw-fixture";
      box.style.cssText = "position:fixed;left:12px;top:92px;right:12px;z-index:10;display:grid;gap:8px;padding:10px;background:#21163d;border:1px solid #54428a;";
      const pwInput = document.createElement("input");
      pwInput.type = "password";
      pwInput.value = "TopSecretPassword123";
      pwInput.setAttribute("aria-label", "Password fixture");
      pwInput.style.cssText = "width:100%;height:36px;background:#ffffff;color:#000000;border:1px solid #54428a;";
      const pairCard = document.createElement("div");
      pairCard.setAttribute("data-testid", "phone-pair-code-card");
      pairCard.style.cssText = "padding:8px;background:#33255c;color:#4fd6cf;font-weight:700;font-size:20px;";
      pairCard.textContent = "987 654";
      const img = document.createElement("img");
      img.src = "https://cross-origin.example.test/avatar.png";
      img.alt = "Cross origin fixture";
      img.style.cssText = "width:48px;height:48px;object-fit:cover;";
      box.append(pwInput, pairCard, img);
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

    await saveShot(page, "01-phone-before.png");

    // Open bug sheet
    await pill.tap();
    const sheet = page.getByTestId("phone-bug-sheet");
    await sheet.waitFor({ timeout: 5000 });
    await page.waitForTimeout(150);
    await saveShot(page, "02-bug-sheet-empty.png");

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
    await saveShot(page, "03-draw-view-fresh.png");

    // High-DPR sharpness check: canvas backing width ≈ 2x CSS width
    const dprCheck = await page.evaluate(() => {
      const c = document.querySelector('[data-testid="phone-bug-draw-canvas"]');
      const r = c.getBoundingClientRect();
      return { backingW: c.width, cssW: r.width, dpr: window.devicePixelRatio };
    });
    assert.ok(dprCheck.backingW >= dprCheck.cssW * 1.8, `expected sharp high-DPR canvas (${dprCheck.backingW} vs css ${dprCheck.cssW})`);

    // Check tap targets & no overflow in draw view at 390x844
    const drawMetrics390 = await page.evaluate(() => {
      const m = document.querySelector('[data-testid="phone-bug-draw-modal"]');
      const controls = Array.from(m.querySelectorAll("button"));
      return {
        overflow: m.scrollWidth > m.clientWidth || document.documentElement.scrollWidth > document.documentElement.clientWidth,
        smallTargets: controls
          .map((el) => ({ label: el.getAttribute("aria-label") || el.textContent?.trim(), r: el.getBoundingClientRect() }))
          .filter((c) => c.r.height < 44 || c.r.width < 44)
          .map((c) => `${c.label}: ${c.r.width}x${c.r.height}`),
        canvasAria: !!document.querySelector('[data-testid="phone-bug-draw-canvas"]')?.getAttribute("aria-label"),
      };
    });
    assert.equal(drawMetrics390.overflow, false, "draw modal overflows at 390x844");
    assert.deepEqual(drawMetrics390.smallTargets, [], `draw targets <44px at 390x844: ${drawMetrics390.smallTargets.join(", ")}`);
    assert.equal(drawMetrics390.canvasAria, true, "drawing canvas needs aria-label");

    // Verify screenshot redacted the password input and pairing-code card
    const redactCheck = await page.evaluate(async () => {
      const img = document.querySelector(".phone-bug-draw-img");
      const pw = document.querySelector('#bug-draw-fixture input[type="password"]').getBoundingClientRect();
      const pair = document.querySelector('#bug-draw-fixture [data-testid="phone-pair-code-card"]').getBoundingClientRect();
      const c = document.createElement("canvas");
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0);
      const sx = c.width / window.innerWidth;
      const sy = c.height / window.innerHeight;
      const sample = (rect) => {
        const d = ctx.getImageData(Math.round((rect.left + 8) * sx), Math.round((rect.top + 8) * sy), 1, 1).data;
        return [d[0], d[1], d[2]];
      };
      return { pwPixel: sample(pw), pairPixel: sample(pair) };
    });
    // Redacted box fill is #1b142c = (27, 20, 44), NOT white (255,255,255) password input background
    assert.ok(redactCheck.pwPixel[0] < 80 && redactCheck.pwPixel[1] < 80, `password field not redacted: ${redactCheck.pwPixel}`);
    assert.ok(redactCheck.pairPixel[0] < 80 && redactCheck.pairPixel[1] < 80, `pairing card not redacted: ${redactCheck.pairPixel}`);

    // Real touch test: single finger draws, second finger ignored, pointercancel drops stroke
    const box = await drawCanvas.boundingBox();
    assert.ok(box && box.width > 100 && box.height > 100);

    // 1st stroke with second finger injected mid-gesture
    await dispatchTouch(page, '[data-testid="phone-bug-draw-canvas"]', "pointerdown", { id: 101, x: box.x + box.width * 0.2, y: box.y + box.height * 0.35 });
    await dispatchTouch(page, '[data-testid="phone-bug-draw-canvas"]', "pointermove", { id: 101, x: box.x + box.width * 0.5, y: box.y + box.height * 0.35 });
    // Second finger tries to start/move/end while 101 is active
    await dispatchTouch(page, '[data-testid="phone-bug-draw-canvas"]', "pointerdown", { id: 102, x: box.x + box.width * 0.2, y: box.y + box.height * 0.7 });
    await dispatchTouch(page, '[data-testid="phone-bug-draw-canvas"]', "pointermove", { id: 102, x: box.x + box.width * 0.8, y: box.y + box.height * 0.7 });
    await dispatchTouch(page, '[data-testid="phone-bug-draw-canvas"]', "pointerup", { id: 102, x: box.x + box.width * 0.8, y: box.y + box.height * 0.7 });
    // Finish primary finger
    await dispatchTouch(page, '[data-testid="phone-bug-draw-canvas"]', "pointermove", { id: 101, x: box.x + box.width * 0.8, y: box.y + box.height * 0.35 });
    await dispatchTouch(page, '[data-testid="phone-bug-draw-canvas"]', "pointerup", { id: 101, x: box.x + box.width * 0.8, y: box.y + box.height * 0.35 });
    assert.equal(await drawCanvas.getAttribute("data-stroke-count"), "1", "second finger must be ignored");

    // pointercancel must not commit a stroke
    await dispatchTouch(page, '[data-testid="phone-bug-draw-canvas"]', "pointerdown", { id: 103, x: box.x + box.width * 0.2, y: box.y + box.height * 0.55 });
    await dispatchTouch(page, '[data-testid="phone-bug-draw-canvas"]', "pointermove", { id: 103, x: box.x + box.width * 0.7, y: box.y + box.height * 0.55 });
    await dispatchTouch(page, '[data-testid="phone-bug-draw-canvas"]', "pointercancel", { id: 103, x: box.x + box.width * 0.7, y: box.y + box.height * 0.55 });
    assert.equal(await drawCanvas.getAttribute("data-stroke-count"), "1", "pointercancel must drop the stroke");

    // Draw a 2nd stroke in Teal (#4fd6cf)
    await page.getByTestId("phone-bug-color-cyan").tap();
    await strokeCanvas(page, { x: box.x + box.width * 0.25, y: box.y + box.height * 0.5 }, { x: box.x + box.width * 0.75, y: box.y + box.height * 0.65 });
    assert.equal(await drawCanvas.getAttribute("data-stroke-count"), "2");
    await page.waitForTimeout(100);
    await saveShot(page, "04-draw-view-stroked.png");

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
    await saveShot(page, "07-draw-view-rotated.png");

    // Check 360x640 compact phone size
    await page.setViewportSize({ width: 360, height: 640 });
    await page.waitForTimeout(200);
    const drawMetrics360 = await page.evaluate(() => {
      const m = document.querySelector('[data-testid="phone-bug-draw-modal"]');
      const controls = Array.from(m.querySelectorAll("button"));
      return {
        overflow: m.scrollWidth > m.clientWidth || document.documentElement.scrollWidth > document.documentElement.clientWidth,
        smallTargets: controls
          .map((el) => ({ label: el.getAttribute("aria-label") || el.textContent?.trim(), r: el.getBoundingClientRect() }))
          .filter((c) => c.r.height < 44 || c.r.width < 44)
          .map((c) => `${c.label}: ${c.r.width}x${c.r.height}`),
      };
    });
    assert.equal(drawMetrics360.overflow, false, "draw modal overflows at 360x640");
    assert.deepEqual(drawMetrics360.smallTargets, [], `draw targets <44px at 360x640: ${drawMetrics360.smallTargets.join(", ")}`);
    await saveShot(page, "06-draw-view-360.png");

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

    // Re-open the attached shot, draw a Yellow stroke, tap Cancel -> keeps the previous Red-only picture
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
    await saveShot(page, "05-bug-sheet-attached.png");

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
          // Check top-band yellow (cancelled stroke) is absent on upload 0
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

    // Remove fixture, verify screenshot failure fallback leaves Camera and Gallery usable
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
