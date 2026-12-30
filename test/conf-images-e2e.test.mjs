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
// The codex seat needs its probed CLI version (idea-2923 M4); tests never run the real binary.
const caps = { disabledProviders: [], cappedProviders: [], ignoreDiskCaps: true, guestCliVersion: () => "codex-cli 0.177.3" };
// Sonnet can receive images; Sol and Neon cannot. Neon's web search adds a second reply badge.
const seats = guestSeats(caps).filter(s => s.available);
const lineup = ["claude-sonnet-5-5", "gpt-6.2-sol", "gemini-4-neon"].map(model => seats.find(s => s.model === model));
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
  const received = []; // what each seat's runner was really handed: { model, images: [{ mime, bytes }] | null }
  const gate = { held: null }; // set to a promise to hold the last seat (keeps the round running)
  const root = mkdtempSync(join(tmpdir(), "conference-img-root-"));
  const service = createConferenceRoom({
    resolveSquadRoot: squad => squad === "vibesquad" ? root : null,
    baseHome: mkdtempSync(join(tmpdir(), "conference-img-")),
    attachmentsRoot: mkdtempSync(join(tmpdir(), "conference-img-files-")),
    capOpts: caps,
    async runGuest({ prompt, seat, images }) {
      received.push({ model: seat.model, images: images ? images.map(i => ({ mime: i.mime, bytes: Buffer.from(i.data) })) : null });
      if (seat.model === lineup.at(-1).model && gate.held) await gate.held;
      const result = prompt.includes("```slate") ? "ok\n\n```slate\nSlate.\n```" : "A reply";
      // Like runGuestSeat: a run handed images confirms how many it sent; the relay records only that.
      return { ok: true, text: JSON.stringify({ result, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 } }),
        ...(images && { images: { sent: images.length } }) };
    },
  });
  writeFileSync(join(root, "teams.json"), JSON.stringify(TEAMS_REGISTRY));
  const middleware = createVibesquadMiddleware(root, { conferenceRoom: service, backend: { async listAgents() { return []; }, async sendAgentPrompt() {} } });
  const server = createServer((req, res) => middleware(req, res, () => res.writeHead(404).end()));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { room } = { room: await service.create({ squad: "vibesquad", title: "Image room", lineup }) };
  return { room, service, received, gate, url: `http://127.0.0.1:${server.address().port}`, close: () => closeServer(server) };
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
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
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
        // Pass-through only: reply.images comes from the real server relay.
        const body = Buffer.from(await response.arrayBuffer());
        return route.fulfill({ status: response.status, body, headers: { "content-type": response.headers.get("content-type") ?? "" } });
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
      const cue = screen.getByTestId("conf-drop-cue");
      const addButton = form.getByRole("button", { name: "🖼 Add image" });
      assert.equal(await cue.textContent(), "Paste or drop images here");
      assert.equal(await form.evaluate(el => getComputedStyle(el).display), "grid");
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
      // Hint names the seats that get text + file names only (live tray flags), before Pitch.
      assert.equal(await screen.getByTestId("conf-images-hint").textContent(),
        "Text and file names only (can't see images): GPT 6.2 Sol, Gemini 4 Neon · 2 of 3 models");
      assert.equal(await cue.textContent(), "3 of 4 images · Paste or drop images here");

      // 4th is fine even with no MIME type (extension fallback, any case); 5th is refused with a visible message.
      await addFiles("paste", [{ name: "four.PNG", type: "", bytes: png }]);
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="conf-pending-image"]').length === 4);
      assert.equal(await cue.textContent(), "4 of 4 images · Remove one to add another");
      assert.equal(await addButton.isDisabled(), true);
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
      assert.match(await error.textContent(), /3\.75 MiB max/);
      if (phone) {
        // 44px remove targets, clear of the thumbnail's open link.
        const box = await form.getByRole("button", { name: "Remove four.PNG" }).boundingBox();
        const link = await thumbs.last().locator("a").boundingBox();
        assert.ok(box.width >= 44 && box.height >= 44, JSON.stringify(box));
        assert.ok(box.y >= link.y + link.height || box.x >= link.x + link.width, JSON.stringify({ box, link }));
      }
      await form.scrollIntoViewIfNeeded();
      if (shots) await page.screenshot({ path: join(shots, `composer-${phone ? "phone" : "desktop"}.png`) });

      // Remove one; the picker comes back.
      await form.getByRole("button", { name: "Remove four.PNG" }).click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="conf-pending-image"]').length === 3);
      assert.equal(await addButton.isDisabled(), false);
      // Survives a reload (stored on the server).
      await page.reload({ waitUntil: "domcontentloaded" });
      await screen.getByTestId("conf-pending-image").first().waitFor();
      assert.equal(await screen.getByTestId("conf-pending-image").count(), 3);

      // Pitch: staged images move onto the round; the composer empties. Hold the last seat so the round stays running.
      const release = Promise.withResolvers();
      fx.gate.held = release.promise;
      await screen.getByRole("textbox", { name: "Pitch", exact: true }).fill("Look at these");
      await screen.getByRole("button", { name: "Pitch to Conference", exact: true }).click();
      const roundThumbs = screen.getByTestId("conf-round-image");
      await roundThumbs.first().waitFor();
      assert.equal(await roundThumbs.count(), 3);
      assert.equal(await screen.getByTestId("conf-pending-image").count(), 0);
      assert.ok(await roundThumbs.first().locator("img").evaluate(img => img.complete && img.naturalWidth === 64));
      // While the round runs, a pasted image is refused out loud (not swallowed) and nothing is staged.
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="conf-reply"]').length === 2, null, { timeout: 30_000 });
      const pasteDefault = await page.evaluate(bytes => {
        const dt = new DataTransfer();
        dt.items.add(new File([new Uint8Array(bytes)], "late.png", { type: "image/png" }));
        const ev = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
        document.querySelector('[data-testid="conf-pitch-form"] textarea').dispatchEvent(ev);
        return ev.defaultPrevented;
      }, png);
      assert.equal(pasteDefault, false);
      await page.waitForFunction(() => /Wait for the round to finish/.test(document.querySelector('[data-testid="conf-image-error"]')?.textContent ?? ""));
      assert.equal(await screen.getByTestId("conf-pending-image").count(), 0);
      release.resolve();

      // Reply badge on the two seats that did not get the images, from the real server relay.
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="conf-reply"]').length === 3, null, { timeout: 30_000 });
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="conf-images-not-sent"]').length === 2);
      // The refusal clears once the round is over.
      await page.waitForFunction(() => !document.querySelector('[data-testid="conf-image-error"]'));
      const stored = fx.service.get(fx.room.id).rounds.at(-1);
      assert.deepEqual(stored.replies.map(r => r.images), [
        { sent: 3 }, { sent: 0, skipped: 3, reason: "unsupported" }, { sent: 0, skipped: 3, reason: "unsupported" },
      ]);
      // The capable seat really got the bytes; the others got none.
      assert.deepEqual(fx.received.map(r => [r.model, r.images?.length ?? 0]), [[lineup[0].model, 3], [lineup[1].model, 0], [lineup[2].model, 0]]);
      assert.deepEqual(fx.received[0].images.map(i => i.mime), ["image/png", "image/jpeg", "image/webp"]);
      assert.ok(fx.received[0].images[0].bytes.equals(Buffer.from(png)));
      assert.ok(fx.received[0].images[1].bytes.equals(Buffer.from(jpeg)));
      assert.ok(fx.received[0].images[2].bytes.equals(Buffer.from(webp)));
      // Expanded reply says "Images not sent" and why, as visible text (not a tooltip).
      const neonReply = screen.locator(`[data-testid="conf-reply"][data-model="${lineup[2].model}"]`);
      const replyHead = neonReply.locator(".conf-reply-head");
      await replyHead.click();
      const reason = neonReply.getByTestId("conf-images-not-sent-reason");
      await reason.waitFor();
      assert.ok(await reason.isVisible());
      assert.equal(await reason.textContent(), "Images not sent · this model can't read images, so it got the text and the file names only.");
      assert.equal(await screen.locator('[data-model="claude-sonnet-5-5"] [data-testid="conf-images-not-sent"]').count(), 0);
      if (phone) await roundThumbs.first().scrollIntoViewIfNeeded();
      else await reason.evaluate(el => el.scrollIntoView({ block: "center" }));
      if (shots) await page.screenshot({ path: join(shots, `round-${phone ? "phone" : "desktop"}.png`) });
      // No sideways overflow in the relay (thumbs, note, composer) at the narrowest and widest checked sizes.
      await page.setViewportSize(phone ? { width: 320, height: 700 } : { width: 1920, height: 1080 });
      const singleBadgeHead = screen.locator(`[data-testid="conf-reply"][data-model="${lineup[1].model}"] .conf-reply-head`);
      const wrap = head => head.evaluate(el => getComputedStyle(el).flexWrap);
      assert.equal(await wrap(replyHead), phone ? "wrap" : "nowrap");
      assert.equal(await wrap(singleBadgeHead), "nowrap");
      const checkBadgeBounds = async () => {
        for (const selector of [".conf-search-badge", ".conf-img-badge"]) {
          const badge = replyHead.locator(selector);
          await badge.waitFor();
          const overhang = await badge.evaluate(el => {
            const badge = el.getBoundingClientRect();
            const relay = el.closest(".conf-panel.conf-relay").getBoundingClientRect();
            return Math.max(0, relay.left - badge.left, badge.right - relay.right);
          });
          assert.equal(overhang, 0, `${selector} overflows the relay`);
        }
      };
      await checkBadgeBounds();
      if (phone) {
        // Emulate an engine that rejects :has() in both selectors and feature queries.
        const replaced = await page.evaluate(() => {
          for (const sheet of document.styleSheets) {
            const index = [...sheet.cssRules].findIndex(rule =>
              rule instanceof CSSMediaRule && rule.cssText.includes(".conf-reply-head:has("));
            if (index === -1) continue;
            const legacy = sheet.cssRules[index].cssText.replaceAll(":has(", ":unsupported-pseudo(");
            sheet.deleteRule(index);
            sheet.insertRule(legacy, index);
            return true;
          }
          return false;
        });
        assert.ok(replaced, "conference narrow header rules found in the built CSS");
        assert.equal(await wrap(replyHead), "wrap");
        await checkBadgeBounds();
        const singleBadgeLayout = await singleBadgeHead.evaluate(head => {
          const excerpt = head.querySelector(".conf-seat-excerpt");
          const badge = head.querySelector(".conf-img-badge");
          excerpt.textContent = "A long reply preview. ".repeat(30);
          return {
            sameLine: excerpt.getBoundingClientRect().top < badge.getBoundingClientRect().bottom,
            truncated: excerpt.clientWidth > 0 && excerpt.scrollWidth > excerpt.clientWidth,
          };
        });
        assert.deepEqual(singleBadgeLayout, { sameLine: true, truncated: true });
      }
      const overflow = await page.evaluate(() => [".conf-relay", '[data-testid="conf-pitch-form"]', ".conf-img-note"]
        .map(sel => document.querySelector(sel)).filter(Boolean).filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className));
      assert.deepEqual(overflow, []);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
      await fx.close();
    }
  });
}
