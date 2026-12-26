import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { PNG } from "pngjs";
import { browserSkipReason, findBrowser, resolvePlaywright } from "../scripts/ui-overlap/env.mjs";
import { resolveManagedScratchRoot } from "../server/scratch-paths.mjs";
import { applySkin, onSkinStorage, readSkin, readSkinChoice, SKIN_EVENT, SKIN_KEY, SKIN_OFF_VALUE, SKIN_VALUE, writeSkin } from "../src/skin.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const SCRATCH = process.env.VS_TEST_MOCK_B0_SHOTS || path.join(os.tmpdir(), "mock-b0");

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

function withGlobals(globals, fn) {
  const prev = Object.fromEntries(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [k, value] of Object.entries(globals)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  try { return fn(); } finally {
    for (const [k, d] of Object.entries(prev)) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete globalThis[k];
    }
  }
}

test("vs.skin is on unless it is \"off\", toggles localStorage + html[data-skin], and emits event", () => {
  const storage = makeMemoryStorage();
  const dataset = {};
  const events = [];
  withGlobals({ localStorage: storage, document: { documentElement: { dataset } }, window: { dispatchEvent: (e) => events.push(e.type) } }, () => {
    assert.equal(SKIN_KEY, "vs.skin");
    assert.equal(SKIN_VALUE, "final-mock");
    assert.equal(SKIN_OFF_VALUE, "off");
    assert.equal(readSkin(), true, "unset means the new look");
    applySkin();
    assert.equal(dataset.skin, "final-mock");

    storage.setItem(SKIN_KEY, "other");
    assert.equal(readSkin(), true, "an unknown value means the new look");

    writeSkin(false);
    assert.equal(storage.get(SKIN_KEY), "off");
    assert.equal(readSkin(), false);
    assert.equal("skin" in dataset, false);
    assert.deepEqual(events, [SKIN_EVENT]);

    writeSkin(true);
    assert.equal(storage.get(SKIN_KEY), "final-mock");
    assert.equal(readSkin(), true);
    assert.equal(dataset.skin, "final-mock");
    assert.deepEqual(events, [SKIN_EVENT, SKIN_EVENT]);
  });
});

test("Psycho mode keeps the new look off but remembers the choice", () => {
  const dataset = { vibe: "fun", skin: "final-mock" };
  withGlobals({ localStorage: makeMemoryStorage(), document: { documentElement: { dataset } }, window: { dispatchEvent() {} } }, () => {
    writeSkin(true);
    assert.equal(readSkin(), false);
    assert.equal(readSkinChoice(), true);
    assert.equal("skin" in dataset, false);
    dataset.vibe = "boring";
    applySkin();
    assert.equal(dataset.skin, "final-mock");
  });
});

test("blocked storage still gets the new look, and the switch works in this tab", () => {
  const storage = makeMemoryStorage();
  const refuse = () => { throw new Error("denied"); };
  const dataset = {};
  withGlobals({ localStorage: { getItem: refuse, setItem: refuse }, document: { documentElement: { dataset } }, window: { dispatchEvent() {} } }, () => {
    assert.equal(readSkin(), true);
    writeSkin(false);
    assert.equal(readSkin(), false);
    assert.equal("skin" in dataset, false);
    // A write that saves clears the in-memory choice, so later tests read storage again.
    globalThis.localStorage = storage;
    writeSkin(true);
    assert.equal(readSkin(), true);
  });
});

test("another tab's saved look replaces one this tab could not save; other keys and a resize do not", () => {
  const storage = makeMemoryStorage();
  const full = { getItem: storage.getItem, setItem: () => { throw new Error("quota"); } };
  withGlobals({ localStorage: full, document: { documentElement: { dataset: {} } }, window: { dispatchEvent() {} } }, () => {
    writeSkin(false);
    storage.setItem(SKIN_KEY, SKIN_VALUE); // the other tab's write
    onSkinStorage({ key: "vs.prefs.v1" });
    assert.equal(readSkin(), false, "an unrelated key keeps this tab's choice");
    onSkinStorage({ key: SKIN_KEY });
    assert.equal(readSkin(), true, "the other tab's choice wins");

    writeSkin(false);
    storage.removeItem(SKIN_KEY);
    onSkinStorage({ key: null });
    assert.equal(readSkin(), true, "cleared storage goes back to the default");
  });
  const hook = fs.readFileSync(path.join(ROOT, "src/useSkin.ts"), "utf8");
  assert.match(hook, /addEventListener\("storage", onStorage\)/);
  assert.match(hook, /addEventListener\("resize", onOutside\)/, "a resize never drops the choice");
});

test("index.html pre-paint script agrees with skin.ts for every saved value, vibe, screen and blocked storage", () => {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const code = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
  const blocked = Symbol("blocked");
  const DESKTOP = "Mozilla/5.0 (X11; Linux x86_64)", ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9)";
  const screens = [
    { width: 1440, ua: DESKTOP, phone: false },
    { width: 601, ua: DESKTOP, phone: false },
    { width: 600, ua: DESKTOP, phone: true },
    { width: 390, ua: DESKTOP, phone: true },
    { width: 1, ua: DESKTOP, phone: true },
    { width: 0, ua: DESKTOP, phone: false },
    { width: 1280, ua: ANDROID, phone: true },
  ];
  for (const { width, ua, phone } of screens) for (const vibe of [null, "boring", "fun"]) {
    for (const val of [null, "", "other", "final-mock", "off", blocked]) {
      const localStorage = { getItem: (k) => {
        if (k === "vs.skin") { if (val === blocked) throw new Error("denied"); return val; }
        if (k === "vs.prefs.v1") return JSON.stringify(vibe ? { "app.vibe": vibe } : {});
        return k === "vs.vibeMigratedNormal" ? "1" : null;
      } };
      const documentElement = { dataset: {} };
      const navigator = { userAgent: ua };
      const window = { matchMedia: () => ({ matches: true }), innerWidth: width };
      vm.runInNewContext(code, {
        document: { documentElement },
        localStorage,
        navigator,
        window,
        matchMedia: () => ({ matches: true }),
      });
      const label = `width=${width} ua=${ua} vibe=${vibe} skin=${String(val)}`;
      const on = val !== "off" && vibe !== "fun";
      assert.equal(documentElement.dataset.vibe, vibe === "fun" ? "fun" : "boring", label);
      assert.equal(documentElement.dataset.skin, on ? "final-mock" : undefined, label);
      assert.equal(withGlobals({ localStorage, navigator, window, document: { documentElement } }, readSkin), on, `skin.ts ${label}`);
      void phone;
    }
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
    const mockShotPath = path.join(resolveManagedScratchRoot(), "VibeSquad", "ux-mock-final", "pdfpages", "p02-1920.png");
    if (fs.existsSync(mockShotPath)) {
      const mockShot = PNG.sync.read(fs.readFileSync(mockShotPath));
      const b0Shot = PNG.sync.read(fs.readFileSync(path.join(SCRATCH, "b0-dark-1920x1040.png")));
      const comp = new PNG({ width: 1920, height: 1040 });
      for (let y = 0; y < 520; y++) {
        mockShot.data.copy(comp.data, y * 1920 * 4, y * 1920 * 4, (y + 1) * 1920 * 4);
      }
      for (let y = 0; y < 520; y++) {
        b0Shot.data.copy(comp.data, (y + 520) * 1920 * 4, y * 1920 * 4, (y + 1) * 1920 * 4);
      }
      fs.writeFileSync(path.join(SCRATCH, "b0-compare-dark.png"), PNG.sync.write(comp));
    }

    console.log("CONTRAST_DARK", JSON.stringify(darkContrast));
    console.log("CONTRAST_LIGHT", JSON.stringify(lightContrast));
  } finally {
    await browser?.close();
    server.closeAllConnections?.();
    server.close();
  }
});
