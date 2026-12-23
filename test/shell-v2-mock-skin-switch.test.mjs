import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { PNG } from "pngjs";
import { browserSkipReason, findBrowser, resolvePlaywright } from "../scripts/ui-overlap/env.mjs";
import { applySkin, readSkin, SKIN_EVENT, SKIN_KEY, SKIN_VALUE, writeSkin } from "../src/shellV2Logic.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const SCRATCH = "/home/brimblebean/.vibesquad/scratch/VibeSquad/mock-b0";

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    has: (k) => map.has(k),
    get: (k) => map.get(k),
  };
}

test("vs.skin switch helper defaults off, toggles localStorage + html[data-skin], and emits event", () => {
  const prevStorage = globalThis.localStorage;
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const storage = makeMemoryStorage();
  const dataset = {};
  const events = [];
  globalThis.localStorage = storage;
  globalThis.document = { documentElement: { dataset } };
  globalThis.window = { dispatchEvent: (e) => events.push(e.type) };
  try {
    assert.equal(SKIN_KEY, "vs.skin");
    assert.equal(SKIN_VALUE, "final-mock");
    assert.equal(readSkin(), false);
    applySkin();
    assert.equal(dataset.skin, undefined);

    storage.setItem(SKIN_KEY, "other");
    assert.equal(readSkin(), false);

    writeSkin(true);
    assert.equal(storage.get(SKIN_KEY), "final-mock");
    assert.equal(readSkin(), true);
    assert.equal(dataset.skin, "final-mock");
    assert.deepEqual(events, [SKIN_EVENT]);

    writeSkin(false);
    assert.equal(storage.has(SKIN_KEY), false);
    assert.equal(readSkin(), false);
    assert.equal(dataset.skin, undefined);
    assert.deepEqual(events, [SKIN_EVENT, SKIN_EVENT]);
  } finally {
    globalThis.localStorage = prevStorage;
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test("index.html pre-paint script mirrors vs.skin=final-mock before first paint and leaves off unset", () => {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const code = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
  for (const val of [null, "", "other", "final-mock"]) {
    const documentElement = { dataset: {} };
    vm.runInNewContext(code, {
      document: { documentElement },
      localStorage: { getItem: (k) => (k === "vs.skin" ? val : null) },
      window: { matchMedia: () => ({ matches: true }) },
      matchMedia: () => ({ matches: true }),
    });
    assert.equal(documentElement.dataset.skin, val === "final-mock" ? "final-mock" : undefined);
  }
});

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
};

function startFixtureServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const reqPath = (req.url || "/").split("?")[0];
      let filePath = null;
      if (reqPath === "/fixture") filePath = path.join(ROOT, "test/fixtures/mock-b0-skin.html");
      else if (reqPath.startsWith("/src/@fontsource/")) filePath = path.join(ROOT, "node_modules", reqPath.slice("/src/".length));
      else if (reqPath.startsWith("/src/")) filePath = path.join(ROOT, reqPath);
      else if (reqPath.startsWith("/fonts/") || reqPath.startsWith("/ui/")) filePath = path.join(ROOT, "public", reqPath);

      if (!filePath || !filePath.startsWith(ROOT) || !fs.existsSync(filePath)) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const ext = path.extname(filePath);
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}/fixture` });
    });
  });
}

function relLum(r, g, b) {
  const f = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function contrastRatio(fg, bg) {
  const l1 = relLum(fg[0], fg[1], fg[2]);
  const l2 = relLum(bg[0], bg[1], bg[2]);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skipReason = browserSkipReason({ pw, exe });

test("B0 mock skin browser verification: fonts, off state, contrast >= 4.5:1, and 1920x1040 shots", { skip: skipReason }, async () => {
  const { server, url } = await startFixtureServer();
  let browser;
  try {
    browser = await pw.chromium.launch({ executablePath: exe, headless: true });
    const context = await browser.newContext({ viewport: { width: 1920, height: 1040 } });
    const page = await context.newPage();

    const externalRequests = [];
    const failedAssets = [];
    page.on("request", (req) => {
      const u = req.url();
      if (!u.startsWith("http://127.0.0.1:")) externalRequests.push(u);
    });
    page.on("response", (res) => {
      if (res.status() >= 400) failedAssets.push(`${res.status()} ${res.url()}`);
    });

    await page.goto(url, { waitUntil: "networkidle" });

    // 1. Off state: no data-skin attribute, mock classes have zero effect.
    const offState = await page.evaluate(() => {
      const win = document.querySelector(".mock-win");
      const px = document.querySelector(".mock-px");
      const b1 = document.querySelector(".mock-b1");
      return {
        hasAttr: "skin" in document.documentElement.dataset,
        winBorderImg: getComputedStyle(win).borderImageSource,
        pxFont: getComputedStyle(px).fontFamily,
        b1BorderImg: getComputedStyle(b1).borderImageSource,
      };
    });
    assert.equal(offState.hasAttr, false);
    assert.equal(offState.winBorderImg, "none");
    assert.equal(offState.b1BorderImg, "none");
    assert.equal(offState.pxFont.includes("DotGothic16"), false);

    // 2. Turn skin on in dark mode.
    await page.evaluate(async () => {
      document.documentElement.dataset.skin = "final-mock";
      document.documentElement.dataset.theme = "dark";
      delete document.documentElement.dataset.plain;
      await document.fonts.ready;
    });
    await page.waitForTimeout(100);

    const fontCheck = await page.evaluate(() => ({
      dotGothicLoaded: document.fonts.check('16px "DotGothic16"'),
      jakartaLoaded: document.fonts.check('14px "Plus Jakarta Sans"'),
      pxFont: getComputedStyle(document.querySelector(".mock-px")).fontFamily,
      winBorderImg: getComputedStyle(document.querySelector(".mock-win")).borderImageSource,
    }));
    assert.equal(fontCheck.dotGothicLoaded, true, "DotGothic16 should load locally");
    assert.equal(fontCheck.jakartaLoaded, true, "Plus Jakarta Sans should load locally");
    assert.match(fontCheck.pxFont, /DotGothic16/);
    assert.notEqual(fontCheck.winBorderImg, "none");
    assert.deepEqual(externalRequests, [], `Unexpected external requests: ${externalRequests.join(", ")}`);
    assert.deepEqual(failedAssets, [], `Failed asset responses: ${failedAssets.join(", ")}`);

    fs.mkdirSync(SCRATCH, { recursive: true });
    await page.screenshot({ path: path.join(SCRATCH, "b0-dark-1920x1040.png") });

    // Measure contrast in dark and light modes.
    const measureThemeContrast = async (theme) => {
      await page.evaluate(async (t) => {
        document.documentElement.dataset.theme = t;
        delete document.documentElement.dataset.plain;
        await document.fonts.ready;
      }, theme);
      await page.waitForTimeout(50);

      const colors = await page.evaluate(() => {
        const rgb = (el, prop) => {
          const v = getComputedStyle(el)[prop];
          const m = v.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
          return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
        };
        const varBg = (el) => {
          let cur = el;
          while (cur) {
            const c = rgb(cur, "backgroundColor");
            const v = getComputedStyle(cur).backgroundColor;
            if (c && v !== "rgba(0, 0, 0, 0)" && v !== "transparent") return c;
            cur = cur.parentElement;
          }
          return [0, 0, 0];
        };
        return [
          { name: "ramp-title", fg: rgb(document.querySelector('[data-testid="b0-ramp-title"]'), "color"), bg: rgb(document.querySelector(".mock-ramp"), "backgroundColor") },
          { name: "vbar-title", fg: rgb(document.querySelector('[data-testid="b0-vbar-title"]'), "color"), bg: rgb(document.querySelector(".mock-vbar"), "backgroundColor") },
          { name: "b2-text", fg: rgb(document.querySelector('[data-testid="b0-b2"]'), "color"), bg: rgb(document.querySelector(".mock-win"), "backgroundColor") },
          { name: "text-btn", fg: rgb(document.querySelector('[data-testid="b0-t"]'), "color"), bg: rgb(document.querySelector(".mock-win"), "backgroundColor") },
          { name: "panel-body", fg: rgb(document.querySelector('[data-testid="b0-panel-body"]'), "color"), bg: rgb(document.querySelector(".mock-win"), "backgroundColor") },
          { name: "well-body", fg: rgb(document.querySelector('[data-testid="b0-well-body"]'), "color"), bg: varBg(document.querySelector('[data-testid="b0-well-body"]')) },
          { name: "muted-text", fg: rgb(document.querySelector('[data-testid="b0-muted-text"]'), "color"), bg: varBg(document.querySelector('[data-testid="b0-muted-text"]')) },
        ];
      });

      // Also include the 9-slice fill colors for b1 and chip (whose background-color is none because fill is in the PNG).
      const fillPairs = theme === "dark"
        ? [
            { name: "b1-fill", fg: [7, 4, 14], bg: [79, 214, 207] },
            { name: "chip-fill", fg: [7, 4, 14], bg: [255, 104, 168] },
          ]
        : [
            { name: "b1-fill", fg: [43, 24, 64], bg: [94, 197, 199] },
            { name: "chip-fill", fg: [43, 24, 64], bg: [239, 143, 189] },
          ];

      const results = {};
      for (const item of [...colors, ...fillPairs]) {
        const ratio = contrastRatio(item.fg, item.bg);
        results[item.name] = Number(ratio.toFixed(2));
        assert.ok(ratio >= 4.5, `${theme} ${item.name} contrast ${ratio.toFixed(2)}:1 < 4.5:1`);
      }
      return results;
    };

    const darkContrast = await measureThemeContrast("dark");
    const lightContrast = await measureThemeContrast("light");
    await page.screenshot({ path: path.join(SCRATCH, "b0-light-1920x1040.png") });

    // 3. Plain mode shot (dark + data-plain="1")
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "dark";
      document.documentElement.dataset.plain = "1";
    });
    await page.waitForTimeout(50);
    const plainWinBorderImg = await page.evaluate(() => getComputedStyle(document.querySelector(".mock-win")).borderImageSource);
    assert.equal(plainWinBorderImg, "none");
    await page.screenshot({ path: path.join(SCRATCH, "b0-plain-1920x1040.png") });

    // 4. Side-by-side composite: top half crop of p02-1920.png + bottom half crop of b0-dark-1920x1040.png
    const mockShot = PNG.sync.read(fs.readFileSync("/home/brimblebean/.vibesquad/scratch/VibeSquad/ux-mock-final/pdfpages/p02-1920.png"));
    const b0Shot = PNG.sync.read(fs.readFileSync(path.join(SCRATCH, "b0-dark-1920x1040.png")));
    const comp = new PNG({ width: 1920, height: 1040 });
    for (let y = 0; y < 520; y++) {
      mockShot.data.copy(comp.data, y * 1920 * 4, y * 1920 * 4, (y + 1) * 1920 * 4);
    }
    for (let y = 0; y < 520; y++) {
      b0Shot.data.copy(comp.data, (y + 520) * 1920 * 4, y * 1920 * 4, (y + 1) * 1920 * 4);
    }
    fs.writeFileSync(path.join(SCRATCH, "b0-compare-dark.png"), PNG.sync.write(comp));

    console.log("CONTRAST_DARK", JSON.stringify(darkContrast));
    console.log("CONTRAST_LIGHT", JSON.stringify(lightContrast));
  } finally {
    await browser?.close();
    server.closeAllConnections?.();
    server.close();
  }
});
