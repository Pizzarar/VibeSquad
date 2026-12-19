import "./setup/hermetic.mjs";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConferenceRoom } from "../server/conference-room.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { getLocalToken } from "../server/auth.mjs";
import { guestSeats } from "../server/council-ask.mjs";
import { TEAMS_REGISTRY, browserSkipReason, closeServer, ensureDist, findBrowser, resolvePlaywright, serveDist } from "../scripts/ui-overlap/env.mjs";

// idea-2700 I5: paste / drop / pick images in the pitch composer. Set CONF_IMAGES_SCREENSHOTS=<dir> to keep screenshots.
const caps = { disabledProviders: [], cappedProviders: [], ignoreDiskCaps: true };
// Seat 0 can see images; seats 1 and 2 cannot (the "N of M" hint must say 2 of 3).
const seats = guestSeats(caps).filter(s => s.available && !/opus/i.test(s.model)).map((s, i) => ({ ...s, images: i === 0 }));
const lineup = seats.slice(0, 3);
const shots = process.env.CONF_IMAGES_SCREENSHOTS;

let staticHost, browser;
before(async () => {
  process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
  const pw = resolvePlaywright({ npx: false });
  const exe = findBrowser();
  assert.ok(!browserSkipReason({ pw, exe }), browserSkipReason({ pw, exe }));
  await ensureDist();
  staticHost = await serveDist();
  browser = await pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"] });
  if (shots) mkdirSync(shots, { recursive: true });
});
after(async () => {
  await browser?.close();
  await staticHost?.close();
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "conference-img-root-"));
  const service = createConferenceRoom({
    resolveSquadRoot: squad => squad === "vibesquad" ? root : null,
    baseHome: mkdtempSync(join(tmpdir(), "conference-img-")),
    attachmentsRoot: mkdtempSync(join(tmpdir(), "conference-img-files-")),
    capOpts: caps,
    async runGuest({ prompt }) {
      const result = prompt.includes("```slate") ? "ok\n\n```slate\nSlate.\n```" : "A reply";
      return { ok: true, text: JSON.stringify({ result, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 } }) };
    },
  });
  writeFileSync(join(root, "teams.json"), JSON.stringify(TEAMS_REGISTRY));
  const middleware = createVibesquadMiddleware(root, { conferenceRoom: service, backend: { async listAgents() { return []; }, async sendAgentPrompt() {} } });
  const server = createServer((req, res) => middleware(req, res, () => res.writeHead(404).end()));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { room } = { room: await service.create({ squad: "vibesquad", title: "Image room", lineup }) };
  return { room, url: `http://127.0.0.1:${server.address().port}`, close: () => closeServer(server) };
}

for (const phone of [false, true]) {
  const device = phone ? "phone 390×844" : "desktop 1280×800";
  test(`conference images: paste, drop, pick, limits, hint and badges (${device})`, { timeout: 90_000 }, async () => {
    const fx = await fixture();
    const context = await browser.newContext({
      viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 },
      isMobile: phone, hasTouch: phone,
    });
    try {
      const theme = phone ? "dark" : "light";
      await context.addInitScript(theme => {
        localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": theme }));
      }, theme);
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      const errors = [];
      page.on("pageerror", error => errors.push(String(error)));
      await page.route("**/api/**", route => route.fulfill({ json: new URL(route.request().url()).pathname === "/api/teams" ? TEAMS_REGISTRY : { ok: true } }));
      await page.route("**/__vibesquad/**", async route => {
        const req = route.request();
        const url = new URL(req.url());
        if (!url.pathname.startsWith("/__vibesquad/conference/")) {
          return route.fulfill({ json: url.pathname.endsWith("/council/seats") ? { ok: true, seats } : { ok: true } });
        }
        const response = await fetch(fx.url + url.pathname + url.search, {
          method: req.method(),
          body: req.postDataBuffer() ?? undefined,
          headers: { "Content-Type": req.headers()["content-type"] ?? "application/json", "x-vibesquad-token": getLocalToken() },
        });
        let body = Buffer.from(await response.arrayBuffer());
        const type = response.headers.get("content-type") ?? "";
        // The server relay (I4) writes reply.images; this branch has only I1+I2, so stamp what I4 will send:
        // seats 1+ in a round that carried images were not sent them.
        if (type.includes("json") && req.method() === "GET" && /\/rooms\/[\w-]+$/.test(url.pathname)) {
          const data = JSON.parse(body.toString());
          for (const round of data.room?.rounds ?? []) if (round.images?.length) {
            for (const reply of round.replies) reply.images = reply.seatIndex === 0 ? { sent: round.images.length } : { skipped: round.images.length, reason: "unsupported" };
          }
          body = Buffer.from(JSON.stringify(data));
        }
        return route.fulfill({ status: response.status, body, headers: { "content-type": type } });
      });

      await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${fx.room.id}`, { waitUntil: "domcontentloaded" });
      const screen = page.getByTestId("conference-room");
      await screen.getByRole("heading", { name: "Lineup (3/8)", exact: true }).waitFor();

      // Real image bytes made in the browser, so thumbnails render.
      const make = (mime, color) => page.evaluate(async ([mime, color]) => {
        const c = document.createElement("canvas"); c.width = c.height = 64;
        const g = c.getContext("2d"); g.fillStyle = color; g.fillRect(0, 0, 64, 64); g.fillStyle = "#fff"; g.fillRect(8, 8, 24, 24);
        const blob = await new Promise(r => c.toBlob(r, mime));
        return Array.from(new Uint8Array(await blob.arrayBuffer()));
      }, [mime, color]);
      const png = await make("image/png", "#c33"), jpeg = await make("image/jpeg", "#38c"), webp = await make("image/webp", "#3a6");
      const form = screen.getByTestId("conf-pitch-form");
      const thumbs = screen.getByTestId("conf-pending-image");
      const error = screen.getByTestId("conf-image-error");
      const addFiles = (kind, files) => page.evaluate(([kind, files]) => {
        const dt = new DataTransfer();
        for (const f of files) dt.items.add(new File([new Uint8Array(f.bytes)], f.name, { type: f.type }));
        const target = document.querySelector('[data-testid="conf-pitch-form"] textarea');
        const ev = kind === "paste" ? new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })
          : new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true });
        target.dispatchEvent(ev);
      }, [kind, files]);

      // Paste a PNG.
      await addFiles("paste", [{ name: "paste.png", type: "image/png", bytes: png }]);
      await thumbs.first().waitFor();
      assert.equal(await thumbs.count(), 1);
      // Drop a JPEG.
      await addFiles("drop", [{ name: "drop.jpg", type: "image/jpeg", bytes: jpeg }]);
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="conf-pending-image"]').length === 2);
      // Pick a WebP.
      await screen.getByTestId("conf-image-input").setInputFiles({ name: "pick.webp", mimeType: "image/webp", buffer: Buffer.from(webp) });
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="conf-pending-image"]').length === 3);
      // Thumbnails really render.
      assert.ok(await thumbs.first().locator("img").evaluate(img => img.complete && img.naturalWidth === 64));
      // Hint: only seat 0 can see images.
      assert.equal((await screen.getByTestId("conf-images-hint").textContent()).startsWith("2 of 3 seats can't see images"), true);

      // 4th is fine, 5th is refused with a visible message.
      await addFiles("paste", [{ name: "four.png", type: "image/png", bytes: png }]);
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="conf-pending-image"]').length === 4);
      await addFiles("paste", [{ name: "five.png", type: "image/png", bytes: png }]);
      await error.waitFor();
      assert.match(await error.textContent(), /Up to 4 images/);
      assert.equal(await thumbs.count(), 4);

      // SVG and GIF are refused with a plain message; nothing is staged.
      await addFiles("drop", [{ name: "x.svg", type: "image/svg+xml", bytes: [60, 115, 118, 103, 62] }]);
      await page.waitForFunction(() => /SVG isn't supported/.test(document.querySelector('[data-testid="conf-image-error"]')?.textContent ?? ""));
      await addFiles("drop", [{ name: "x.gif", type: "image/gif", bytes: [71, 73, 70, 56, 57, 97] }]);
      await page.waitForFunction(() => /GIF isn't supported/.test(document.querySelector('[data-testid="conf-image-error"]')?.textContent ?? ""));
      assert.equal(await thumbs.count(), 4);
      // Oversize is refused client-side.
      await addFiles("drop", [{ name: "huge.png", type: "image/png", bytes: new Array(3.75 * 1024 * 1024 + 1).fill(0) }]);
      await page.waitForFunction(() => /too large/.test(document.querySelector('[data-testid="conf-image-error"]')?.textContent ?? ""));
      assert.equal(await thumbs.count(), 4);
      await form.scrollIntoViewIfNeeded();
      if (shots) await page.screenshot({ path: join(shots, `composer-${phone ? "phone" : "desktop"}.png`) });

      // Remove one.
      await form.getByRole("button", { name: "Remove four.png" }).click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="conf-pending-image"]').length === 3);
      // Survives a reload (stored on the server).
      await page.reload({ waitUntil: "domcontentloaded" });
      await screen.getByTestId("conf-pending-image").first().waitFor();
      assert.equal(await screen.getByTestId("conf-pending-image").count(), 3);

      // Pitch: staged images move onto the round; the composer empties.
      await screen.getByRole("textbox", { name: "Pitch", exact: true }).fill("Look at these");
      await screen.getByRole("button", { name: "Pitch", exact: true }).click();
      const roundThumbs = screen.getByTestId("conf-round-image");
      await roundThumbs.first().waitFor();
      assert.equal(await roundThumbs.count(), 3);
      assert.equal(await screen.getByTestId("conf-pending-image").count(), 0);
      assert.ok(await roundThumbs.first().locator("img").evaluate(img => img.complete && img.naturalWidth === 64));
      // Reply badge on the two seats that did not get the images.
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="conf-reply"]').length === 3, null, { timeout: 30_000 });
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="conf-images-not-sent"]').length === 2);
      assert.equal(await screen.getByTestId("conf-images-not-sent").count(), 2);
      await roundThumbs.first().scrollIntoViewIfNeeded();
      if (shots) await page.screenshot({ path: join(shots, `round-${phone ? "phone" : "desktop"}.png`) });
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
      await fx.close();
    }
  });
}
