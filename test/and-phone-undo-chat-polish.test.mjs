// Phone chat polish regression tests (idea-3743):
// - Stop / Send now / Queue spacing (>= 8px) and accessible names matching visible labels at 320, 360, 390
// - Failed send: Retry and Dismiss >= 44px, draft NOT restored (and attachments cleared) so Retry + Send cannot double-send,
//   and Retry reuses the exact same clientMsgId
// - Dictation flushes interim words on tab switch (and natural onend) without duplicating finals or accepting late results
// (idea-3742 undo survival across tab switches is already fixed by e0fa2c2ca/f7fd053dd and tested in desk-cockpit-d5-phone-approval.test.mjs.)
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const SHOTS_DIR = process.env.VS_TEST_AND708_SHOTS || "";
const ANDROID_UA = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Mobile Safari/537.36";
const OVERLORD = "rn-overlord";
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const teams = [{
  id: "vibesquad",
  name: "VibeSquad",
  color: "#9b72e8",
  paths: ["VibeSquad"],
  lanes: [{ id: "vibesquad", name: "VibeSquad", hub: true, paths: ["VibeSquad"] }],
}];

const START = Date.parse("2026-12-25T11:44:00Z");
const history = toTimeline([
  { type: "input", owner: true, text: "Check the phone composer spacing and retry flow.", seq: 0, ts: START },
  { type: "output", text: "On it — checking Stop, Send now, Queue, and failed send retry.", seq: 1, ts: START + 60_000 },
  { type: "turn_done", seq: 2, ts: START + 120_000 },
]);

const profiles = {
  profiles: [{ name: "gemini-default", provider: "gemini", model: "gemini-4-neon", status: "active" }],
  providers: [{ id: "gemini", name: "Gemini", status: "active", models: ["gemini-4-neon", "gemini-4-pro"] }],
};

const FAKE_SPEECH = `
  window.__recognizers = [];
  window.SpeechRecognition = class {
    constructor() { window.__recognizers.push(this); this.started = 0; this.stopped = 0; this.interimResults = false; }
    start() { this.started++; }
    stop() { this.stopped++; this.onend?.(); }
  };`;

function makeAgent(status = "idle") {
  return {
    id: OVERLORD,
    title: "Overlord",
    lane: "vibesquad",
    role: "lead",
    status,
    cwd: "/workspace/VibeSquad",
    provider: "gemini",
    model: "gemini-4-neon",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead" },
    usedTokens: 45000,
    contextWindow: 150000,
    ...(status === "running" ? { openToolName: "Bash" } : {}),
  };
}

function makeOptions({
  agents = [makeAgent("idle")],
  viewport = { width: 390, height: 844 },
  onRequest = () => null,
  onRoute = null,
  getTimeline = () => ({ entries: history, hasOlder: false }),
} = {}) {
  return {
    url: null,
    contextOptions: { viewport, hasTouch: true, isMobile: true, colorScheme: "dark", userAgent: ANDROID_UA },
    initScript: `
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.firstRunDone", "1");
      localStorage.setItem("vs.skin", "final-mock");
      localStorage.setItem("vs.shell", "v2");
      localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": "dark", "app.vibe": "boring" }));
      ${FAKE_SPEECH}
      window.__esList = [];
      window.EventSource = class {
        constructor() { window.__esList.push(this); setTimeout(() => { this.onopen?.(); this.onmessage?.({ data: ${JSON.stringify(JSON.stringify({ kind: "roster", agents }))} }); }, 15); }
        close() {}
      };`,
    routeHandlers: [
      ["**/api/teams", (r) => r.fulfill({ json: { teams, folders: [] } })],
      [/\/__vibesquad\//, async (r) => {
        const req = r.request();
        const url = new URL(req.url());
        if (onRoute && await onRoute(r, req, url)) return;
        const custom = onRequest(req, url);
        if (custom) return r.fulfill(custom);
        const { pathname } = url;
        if (pathname.endsWith(`/agents/${OVERLORD}/timeline`)) return r.fulfill({ json: getTimeline() });
        if (pathname.endsWith("/timeline")) return r.fulfill({ json: { entries: [], hasOlder: false } });
        if (pathname.endsWith("/health")) return r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner", lanEnabled: false, exposedIps: [] } });
        if (pathname.endsWith("/runner/status")) return r.fulfill({ json: { enabled: true } });
        if (pathname.endsWith("/first-run/status")) return r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } });
        if (pathname.endsWith("/profiles")) return r.fulfill({ json: profiles });
        if (pathname.endsWith("/log")) return r.fulfill({ json: [] });
        if (pathname.endsWith("/proposals/find")) return r.fulfill({ json: { ok: true, items: [] } });
        if (pathname.endsWith("/decisions")) return r.fulfill({ json: { ok: true, items: [] } });
        if (pathname.endsWith("/proposals/stages")) return r.fulfill({ json: { ok: true, stages: {} } });
        if (pathname.includes("/scheduler/")) return r.fulfill({ json: { ok: true, projects: {}, work: [], events: [], pending: {} } });
        if (pathname.endsWith("/leave")) return r.fulfill({ json: { ok: true, projects: [] } });
        if (pathname.includes("/conference/")) return r.fulfill({ json: { ok: true, rooms: [] } });
        if (pathname.endsWith("/timeline-promises")) return r.fulfill({ json: { promises: [] } });
        if (pathname.includes("/return")) return r.fulfill({ json: { projects: [] } });
        if (pathname.includes("/usage")) return r.fulfill({ json: { ok: true, windows: [] } });
        if (pathname.includes("/inbox")) return r.fulfill({ json: { ok: true, items: [] } });
        if (pathname.includes("/devices")) return r.fulfill({ json: { ok: true, devices: [] } });
        if (pathname.includes("/pair/pending")) return r.fulfill({ json: { ok: true, pending: [] } });
        if (pathname.endsWith("/input") || pathname.endsWith("/cancel")) return r.fulfill({ json: { ok: true } });
        return r.fulfill({ json: { ok: true } });
      }],
    ],
  };
}

test("phone chat polish (idea-3743): spacing, accessible names, failed-send double-send guard + 44px Retry/Dismiss, dictation interim flush", { skip }, async (t) => {
  const { server, baseUrl } = await serveDist();
  try {
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage }) => {
      await t.test("busy composer: Stop / Send now / Queue spacing >= 8px and accessible names match visible labels at 320, 360, 390", async () => {
        for (const [width, height] of [[320, 640], [360, 640], [390, 844]]) {
          const { page } = await openPage(makeOptions({ agents: [makeAgent("running")], viewport: { width, height } }));
          await page.goto(`${baseUrl}/?team=vibesquad`);
          await page.locator("#shell-v2-phone-tab-chat").tap();
          const frame = page.getByTestId("phone-mock-chat");
          await frame.waitFor();

          // Accessible names must match visible labels exactly.
          const stopBtn = frame.getByRole("button", { name: "Stop", exact: true });
          const sendNowBtn = frame.getByRole("button", { name: "Send now", exact: true });
          const queueBtn = frame.getByRole("button", { name: "Queue", exact: true });
          assert.equal(await stopBtn.getAttribute("data-testid"), "composer-stop-btn");
          assert.equal(await sendNowBtn.getAttribute("data-testid"), "composer-interrupt-btn");
          assert.equal(await queueBtn.evaluate((el) => el.classList.contains("shell-v2-chat-send")), true);
          assert.match((await sendNowBtn.innerText()).trim(), /^Send now$/);
          assert.equal((await queueBtn.innerText()).trim(), "Queue");

          // Spacing between Stop -> Send now and Send now -> Queue must be >= 8px, all >= 44px, no overflow.
          const stopBox = await stopBtn.boundingBox();
          const sendNowBox = await sendNowBtn.boundingBox();
          const queueBox = await queueBtn.boundingBox();
          assert.ok(stopBox && sendNowBox && queueBox, "expected all busy buttons to have bounding boxes");
          const stopToSendNow = sendNowBox.x - (stopBox.x + stopBox.width);
          const sendNowToQueue = queueBox.x - (sendNowBox.x + sendNowBox.width);
          assert.ok(stopToSendNow >= 7.5, `${width}px: Stop to Send now gap too tight (${stopToSendNow.toFixed(1)}px)`);
          assert.ok(sendNowToQueue >= 7.5, `${width}px: Send now to Queue gap too tight (${sendNowToQueue.toFixed(1)}px)`);
          assert.ok(Math.abs(stopBox.y - sendNowBox.y) < 2 && Math.abs(sendNowBox.y - queueBox.y) < 2, `${width}px: busy buttons must share one row`);
          assert.ok(Math.abs(stopBox.height - 44) < 1 && Math.abs(sendNowBox.height - 44) < 1 && Math.abs(queueBox.height - 44) < 1, `${width}px: busy buttons must all be 44px tall`);

          // Visual fill (::before) of Queue must match Stop and Send now (no border-image shrink).
          const visuals = await page.evaluate(() => {
            const read = (sel) => {
              const el = document.querySelector(`.phone-mock-chat ${sel}`);
              if (!el) return null;
              const cs = getComputedStyle(el, "::before");
              return { top: cs.top, bottom: cs.bottom, height: cs.height, borderImageSource: cs.borderImageSource, borderWidth: cs.borderWidth };
            };
            return { stop: read(".composer-stop-btn"), sendNow: read(".composer-interrupt-btn"), queue: read(".btn.shell-v2-chat-send") };
          });
          assert.equal(visuals.queue.top, visuals.stop.top, `${width}px: Queue visual top matches Stop`);
          assert.equal(visuals.queue.bottom, visuals.stop.bottom, `${width}px: Queue visual bottom matches Stop`);
          assert.equal(visuals.queue.height, visuals.sendNow.height, `${width}px: Queue visual height matches Send now`);
          assert.equal(visuals.queue.borderImageSource, "none", `${width}px: Queue must not shrink via border-image`);

          const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
          assert.ok(overflow <= 1, `${width}px: horizontal overflow ${overflow}px`);

          if (width === 390 && SHOTS_DIR) {
            mkdirSync(SHOTS_DIR, { recursive: true });
            await frame.locator(".composer").screenshot({ path: path.join(SHOTS_DIR, "busy-composer-390.png") });
          }
          await page.close();
        }
      });

      await t.test("failed send: Retry/Dismiss >= 44px, draft cleared (no double-send), Retry reuses clientMsgId", async () => {
        let shouldFail = true;
        const inputPosts = [];
        const { page } = await openPage(makeOptions({
          agents: [makeAgent("idle")],
          onRequest: (req, url) => {
            if (req.method() === "POST" && url.pathname.endsWith("/input")) {
              let body = null;
              try { body = req.postDataJSON(); } catch { /* ignore */ }
              inputPosts.push(body);
              if (shouldFail) return { status: 500, json: { ok: false, error: "agent unreachable" } };
              return { status: 200, json: { ok: true } };
            }
            return null;
          },
        }));
        await page.goto(`${baseUrl}/?team=vibesquad`);
        await page.locator("#shell-v2-phone-tab-chat").tap();
        const frame = page.getByTestId("phone-mock-chat");
        await frame.waitFor();

        // Text + image failed send: neither text draft nor staged image may remain ready to double-send.
        await frame.locator('input[type="file"]').setInputFiles({ name: "shot.png", mimeType: "image/png", buffer: TINY_PNG });
        await frame.locator(".composer-thumb").waitFor();
        const ta = frame.locator("textarea");
        await ta.fill("Unique failed message");
        const sendBtn = frame.locator(".shell-v2-chat-send");
        await sendBtn.tap();

        const failed = frame.getByTestId("tl-pending-failed");
        await failed.waitFor({ timeout: 5_000 });
        assert.equal(await frame.getByTestId("send-error").count(), 0, "no duplicate send-error banner");

        // Draft is empty, staged image is cleared, placeholder hints Retry, and Send is disabled so Retry + Send cannot double-send.
        assert.equal(await ta.inputValue(), "", "failed phone send must not restore draft alongside Retry bubble");
        assert.equal(await ta.getAttribute("placeholder"), "Message is in Retry above", "composer must hint that the failed message is in Retry above");
        assert.equal(await frame.locator(".composer-thumb").count(), 0, "failed phone send must clear staged image alongside Retry bubble");
        assert.equal(await sendBtn.isDisabled(), true, "Send button must be disabled when Retry bubble holds the message");

        if (SHOTS_DIR) {
          mkdirSync(SHOTS_DIR, { recursive: true });
          await page.screenshot({ path: path.join(SHOTS_DIR, "failed-send-390.png") });
        }

        const retryBtn = failed.getByRole("button", { name: "Retry", exact: true });
        const dismissBtn = failed.getByRole("button", { name: "Dismiss", exact: true });
        const retryBox = await retryBtn.boundingBox();
        const dismissBox = await dismissBtn.boundingBox();
        assert.ok(retryBox && retryBox.width >= 43.5 && retryBox.height >= 43.5, `Retry target < 44px: ${JSON.stringify(retryBox)}`);
        assert.ok(dismissBox && dismissBox.width >= 43.5 && dismissBox.height >= 43.5, `Dismiss target < 44px: ${JSON.stringify(dismissBox)}`);

        // Retry with server healthy: exactly one retry request with the exact same clientMsgId.
        assert.equal(inputPosts.length, 1);
        const firstId = inputPosts[0]?.clientMsgId;
        assert.ok(firstId, "first send should include clientMsgId");
        shouldFail = false;
        await retryBtn.tap();
        await page.waitForTimeout(200);
        assert.equal(inputPosts.length, 2, "Retry should send exactly once");
        assert.equal(inputPosts[1]?.clientMsgId, firstId, "Retry must reuse original clientMsgId");
        assert.equal(inputPosts[1]?.text, "Unique failed message");
        assert.ok(Array.isArray(inputPosts[1]?.images) && inputPosts[1].images.length === 1, "Retry must preserve image payload");
        assert.notEqual(await ta.getAttribute("placeholder"), "Message is in Retry above", "placeholder hint must clear after Retry");
        await page.close();
      });

      await t.test("demo failed-send fixture (?demo=1&idle=1&demoFailSend=1): fails once then succeeds on Retry or clears on Dismiss", async () => {
        const inputPosts = [];
        const { page } = await openPage(makeOptions({
          agents: [makeAgent("idle")],
          onRequest: (req, url) => {
            if (req.method() === "POST" && url.pathname.endsWith("/input")) {
              inputPosts.push(url.pathname);
              return { status: 500, json: { ok: false, error: "should not hit network in demo" } };
            }
            return null;
          },
        }));
        await page.goto(`${baseUrl}/?team=vibesquad&demo=1&idle=1&demoFailSend=1`);
        await page.locator("#shell-v2-phone-tab-chat").tap();
        const frame = page.getByTestId("phone-mock-chat");
        await frame.waitFor();

        const ta = frame.locator("textarea");
        const sendBtn = frame.locator(".shell-v2-chat-send");
        await ta.fill("Demo fail once message");
        await sendBtn.tap();

        const failed = frame.getByTestId("tl-pending-failed");
        await failed.waitFor({ timeout: 5_000 });
        assert.match(await failed.getByRole("alert").innerText(), /Not sent: demo: connection dropped/);
        assert.equal(await frame.getByTestId("send-error").count(), 0, "demo failed bubble must suppress duplicate send-error banner");
        assert.equal(await ta.inputValue(), "", "demo failed send must keep draft in Retry bubble");
        assert.equal(await ta.getAttribute("placeholder"), "Message is in Retry above");
        assert.equal(await sendBtn.isDisabled(), true);
        assert.equal(inputPosts.length, 0, "demo failed send must not hit /input");

        const retryBtn = failed.getByRole("button", { name: "Retry", exact: true });
        const dismissBtn = failed.getByRole("button", { name: "Dismiss", exact: true });
        const retryBox = await retryBtn.boundingBox();
        const dismissBox = await dismissBtn.boundingBox();
        assert.ok(retryBox && retryBox.width >= 43.5 && retryBox.height >= 43.5, `demo Retry target < 44px: ${JSON.stringify(retryBox)}`);
        assert.ok(dismissBox && dismissBox.width >= 43.5 && dismissBox.height >= 43.5, `demo Dismiss target < 44px: ${JSON.stringify(dismissBox)}`);

        if (SHOTS_DIR) {
          mkdirSync(SHOTS_DIR, { recursive: true });
          await page.screenshot({ path: path.join(SHOTS_DIR, "demo-failed-390.png") });
        }

        // Retry succeeds in demo mode and removes the bubble without leaving Sending… stuck.
        await retryBtn.tap();
        await page.waitForFunction(() => {
          const root = document.querySelector('[data-testid="phone-mock-chat"]');
          if (!root) return false;
          const taEl = root.querySelector("textarea");
          return !root.querySelector('[data-testid="tl-pending-failed"]')
            && !root.querySelector('[data-testid="tl-pending-pending"]')
            && taEl?.getAttribute("placeholder") === "Steer Overlord";
        }, undefined, { timeout: 5_000 });
        assert.equal(await frame.getByTestId("tl-pending-failed").count(), 0);
        assert.equal(await frame.getByTestId("tl-pending-pending").count(), 0);
        assert.equal(await ta.getAttribute("placeholder"), "Steer Overlord");
        assert.equal(await ta.inputValue(), "");
        assert.equal(inputPosts.length, 0, "demo Retry must not hit /input");

        // Send stays disabled while empty (draftEmpty in Composer.tsx), and is re-enabled once the user types.
        assert.equal(await sendBtn.isDisabled(), true, "Send button stays disabled while composer is empty");
        await ta.fill("Demo dismiss message");
        assert.equal(await sendBtn.isDisabled(), false, "Send button must be enabled after Retry once user types");

        // Dismiss path clears the failed bubble and placeholder hint while keeping draft cleared
        // (AgentDrawer.tsx intentionally does not restore draft on phone chat so Retry + Send cannot double-send).
        await sendBtn.tap();
        await failed.waitFor({ timeout: 5_000 });
        assert.equal(await ta.getAttribute("placeholder"), "Message is in Retry above");
        assert.equal(await ta.inputValue(), "");
        await dismissBtn.tap();
        await page.waitForFunction(() => {
          const root = document.querySelector('[data-testid="phone-mock-chat"]');
          if (!root) return false;
          const taEl = root.querySelector("textarea");
          return !root.querySelector('[data-testid="tl-pending-failed"]')
            && !root.querySelector('[data-testid="tl-pending-pending"]')
            && taEl?.getAttribute("placeholder") === "Steer Overlord";
        }, undefined, { timeout: 5_000 });
        assert.equal(await frame.getByTestId("tl-pending-failed").count(), 0);
        assert.equal(await frame.getByTestId("tl-pending-pending").count(), 0);
        assert.equal(await ta.getAttribute("placeholder"), "Steer Overlord");
        assert.equal(await ta.inputValue(), "", "Dismiss must keep draft cleared (not restored)");
        await page.close();

        // Plain ?demo=1 (without demoFailSend) keeps no-op send behavior.
        const plain = await openPage(makeOptions({ agents: [makeAgent("idle")] }));
        await plain.page.goto(`${baseUrl}/?team=vibesquad&demo=1&idle=1`);
        await plain.page.locator("#shell-v2-phone-tab-chat").tap();
        const plainFrame = plain.page.getByTestId("phone-mock-chat");
        await plainFrame.waitFor();
        await plainFrame.locator("textarea").fill("Plain demo message");
        await plainFrame.locator(".shell-v2-chat-send").tap();
        await plain.page.waitForFunction(() => {
          const taEl = document.querySelector('[data-testid="phone-mock-chat"] textarea');
          return Boolean(taEl && taEl.value === "");
        }, undefined, { timeout: 5_000 });
        await plain.page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await plainFrame.getByTestId("tl-pending-failed").count(), 0);
        assert.equal(await plainFrame.getByTestId("tl-pending-pending").count(), 0);
        assert.equal(await plainFrame.getByTestId("send-error").count(), 0);
        await plain.page.close();
      });

      await t.test("320x640 failed send scrolls Retry button fully into view even when scrolled up", async () => {
        const { page } = await openPage(makeOptions({
          agents: [makeAgent("idle")],
          viewport: { width: 320, height: 640 },
        }));
        await page.goto(`${baseUrl}/?team=vibesquad&demo=1&idle=1&demoFailSend=1`);
        await page.locator("#shell-v2-phone-tab-chat").tap();
        const frame = page.getByTestId("phone-mock-chat");
        await frame.waitFor();
        await page.waitForFunction(() => {
          const tl = document.querySelector('[data-testid="phone-mock-chat"] .timeline');
          return Boolean(tl && tl.scrollHeight > tl.clientHeight + 20);
        });
        await frame.locator(".timeline").evaluate((el) => {
          el.scrollTop = 0;
          el.dispatchEvent(new Event("scroll"));
        });
        await frame.getByTestId("tl-jump-bottom").waitFor({ timeout: 5_000 });

        await frame.locator("textarea").fill("Demo fail at 320");
        await frame.locator(".shell-v2-chat-send").tap();
        const failed = frame.getByTestId("tl-pending-failed");
        await failed.waitFor({ timeout: 5_000 });
        await page.waitForTimeout(150);

        const metrics = await failed.getByRole("button", { name: "Retry", exact: true }).evaluate((btn) => {
          const r = btn.getBoundingClientRect();
          const c = document.querySelector(".composer").getBoundingClientRect();
          return {
            top: r.top,
            bottom: r.bottom,
            composerTop: c.top,
            vh: window.innerHeight,
            jumpCount: document.querySelectorAll('[data-testid="tl-jump-bottom"]').length,
          };
        });
        assert.ok(metrics.top >= 0, `Retry top (${metrics.top}) must be >= 0`);
        assert.ok(metrics.bottom <= metrics.vh, `Retry bottom (${metrics.bottom}) must be inside ${metrics.vh}px viewport`);
        assert.ok(metrics.bottom <= metrics.composerTop, `Retry bottom (${metrics.bottom}) must sit above composer (${metrics.composerTop})`);
        assert.equal(metrics.jumpCount, 0, "Follow output pill must hide after user's own send scrolls into view");
        await page.close();
      });

      await t.test("320x640 scrolled-up reader is not pulled down by incoming messages or already-seen failed bubble", async () => {
        // Long history so the chat log comfortably overflows at 320x640.
        const longEvents = [];
        for (let i = 0; i < 12; i++) {
          const base = START + i * 120_000;
          longEvents.push(
            { type: "input", owner: true, text: `History message ${i + 1}: checking scroll stability when reading older turns.`, seq: i * 3, ts: base },
            { type: "output", text: `Reply ${i + 1}: noted, keeping transcript long enough to scroll at 320px.`, seq: i * 3 + 1, ts: base + 30_000 },
            { type: "turn_done", seq: i * 3 + 2, ts: base + 60_000 },
          );
        }
        let currentEntries = toTimeline(longEvents);
        let nextSeq = 100;

        const { page } = await openPage(makeOptions({
          agents: [makeAgent("idle")],
          viewport: { width: 320, height: 640 },
          getTimeline: () => ({ entries: currentEntries, hasOlder: false }),
          onRequest: (req, url) => {
            if (req.method() === "POST" && url.pathname.endsWith("/input")) {
              return { status: 500, json: { ok: false, error: "agent unreachable" } };
            }
            return null;
          },
        }));
        await page.goto(`${baseUrl}/?team=vibesquad`);
        await page.locator("#shell-v2-phone-tab-chat").tap();
        const frame = page.getByTestId("phone-mock-chat");
        await frame.waitFor();
        await page.waitForFunction(() => {
          const tl = document.querySelector('[data-testid="phone-mock-chat"] .timeline');
          return Boolean(tl && tl.scrollHeight > tl.clientHeight + 80);
        });

        const tl = frame.locator(".timeline");
        const jumpPill = frame.getByTestId("tl-jump-bottom");
        const scrollUpToTop = async () => {
          await tl.evaluate((el) => {
            el.scrollTop = 0;
            el.dispatchEvent(new Event("scroll"));
          });
          await jumpPill.waitFor({ timeout: 5_000 });
        };
        const emitTimeline = async () => {
          await page.evaluate((id) => {
            for (const es of window.__esList ?? []) {
              es.onmessage?.({ data: JSON.stringify({ kind: "timeline", agentId: id }) });
            }
          }, OVERLORD);
        };
        const readScrollState = () => tl.evaluate((el) => ({
          scrollTop: el.scrollTop,
          distFromBottom: el.scrollHeight - el.scrollTop - el.clientHeight,
          jumpVisible: Boolean(el.parentElement?.querySelector('[data-testid="tl-jump-bottom"]') || document.querySelector('[data-testid="phone-mock-chat"] [data-testid="tl-jump-bottom"]')),
          failedCount: document.querySelectorAll('[data-testid="phone-mock-chat"] [data-testid="tl-pending-failed"]').length,
        }));

        await scrollUpToTop();

        // 1) Incoming assistant message must not pull a scrolled-up reader down.
        currentEntries = [
          ...currentEntries,
          ...toTimeline([
            { type: "output", text: "INCOMING_REPLY_MARKER from agent", seq: nextSeq++, ts: START + 2_000_000 },
            { type: "turn_done", seq: nextSeq++, ts: START + 2_001_000 },
          ]),
        ];
        await emitTimeline();
        await frame.getByText("INCOMING_REPLY_MARKER from agent").waitFor({ timeout: 5_000 });
        await page.waitForTimeout(150);
        const afterAssistant = await readScrollState();
        assert.ok(afterAssistant.scrollTop <= 2, `incoming assistant reply jumped scrollTop to ${afterAssistant.scrollTop}`);
        assert.ok(afterAssistant.distFromBottom > 80, `reader should remain away from bottom (dist=${afterAssistant.distFromBottom})`);
        assert.equal(afterAssistant.jumpVisible, true, "Follow output pill must stay visible after incoming assistant message");

        // 2) Incoming message from another device/sender (not the user's own pending send) must not pull down.
        currentEntries = [
          ...currentEntries,
          ...toTimeline([
            { type: "input", owner: true, clientMsgId: "other-device-msg-1", text: "INCOMING_OTHER_SENDER_MARKER", seq: nextSeq++, ts: START + 2_100_000 },
            { type: "turn_done", seq: nextSeq++, ts: START + 2_101_000 },
          ]),
        ];
        await emitTimeline();
        await frame.getByText("INCOMING_OTHER_SENDER_MARKER").waitFor({ timeout: 5_000 });
        await page.waitForTimeout(150);
        const afterOtherSender = await readScrollState();
        assert.ok(afterOtherSender.scrollTop <= 2, `incoming non-pending message jumped scrollTop to ${afterOtherSender.scrollTop}`);
        assert.ok(afterOtherSender.distFromBottom > 80, `reader should remain away from bottom (dist=${afterOtherSender.distFromBottom})`);
        assert.equal(afterOtherSender.jumpVisible, true, "Follow output pill must stay visible after incoming other-sender message");

        // 3) User's own failed send reveals the bubble (seenPendingRef records it as failed),
        // then scrolling back up must hold through re-renders and tab switches.
        await frame.locator("textarea").fill("Seen failed send at 320");
        await frame.locator(".shell-v2-chat-send").tap();
        const failed = frame.getByTestId("tl-pending-failed");
        await failed.waitFor({ timeout: 5_000 });
        await page.waitForTimeout(150);
        assert.equal((await readScrollState()).jumpVisible, false, "positive check: user's own failed send scrolled to bottom");

        await scrollUpToTop();

        // Trigger re-renders via incoming timeline message + roster/agent SSE update.
        currentEntries = [
          ...currentEntries,
          ...toTimeline([
            { type: "output", text: "AFTER_FAILED_INCOMING_MARKER", seq: nextSeq++, ts: START + 2_200_000 },
            { type: "turn_done", seq: nextSeq++, ts: START + 2_201_000 },
          ]),
        ];
        await emitTimeline();
        await page.evaluate((agent) => {
          for (const es of window.__esList ?? []) {
            es.onmessage?.({ data: JSON.stringify({ kind: "agent", agent }) });
          }
        }, { ...makeAgent("idle"), usedTokens: 46_000 });
        await frame.getByText("AFTER_FAILED_INCOMING_MARKER").waitFor({ timeout: 5_000 });
        await page.waitForTimeout(150);
        const afterRerender = await readScrollState();
        assert.ok(afterRerender.scrollTop <= 2, `re-render with already-seen failed bubble jumped scrollTop to ${afterRerender.scrollTop}`);
        assert.ok(afterRerender.distFromBottom > 80, `reader should remain away from bottom after re-render (dist=${afterRerender.distFromBottom})`);
        assert.equal(afterRerender.jumpVisible, true, "Follow output pill must stay visible after re-render with seen failed bubble");
        assert.equal(afterRerender.failedCount, 1, "already-seen failed bubble must remain rendered");

        // Tab switch away and back must not re-scroll for the already-seen failed bubble.
        await page.getByRole("tab", { name: /^Needs you/ }).tap();
        await page.waitForTimeout(100);
        await page.getByRole("tab", { name: /^Chat/ }).tap();
        await page.waitForTimeout(150);
        const afterTabSwitch = await readScrollState();
        assert.ok(afterTabSwitch.scrollTop <= 2, `tab switch with already-seen failed bubble jumped scrollTop to ${afterTabSwitch.scrollTop}`);
        assert.ok(afterTabSwitch.distFromBottom > 80, `reader should remain away from bottom after tab switch (dist=${afterTabSwitch.distFromBottom})`);
        assert.equal(afterTabSwitch.jumpVisible, true, "Follow output pill must stay visible after tab switch with seen failed bubble");
        assert.equal(afterTabSwitch.failedCount, 1, "already-seen failed bubble must survive tab switch");
        await page.close();
      });

      await t.test("320x640 send failing while Chat tab is hidden reveals Retry on return, and pendingSig changes respect seenPendingRef", async () => {
        const longEvents = [];
        for (let i = 0; i < 12; i++) {
          const base = START + i * 120_000;
          longEvents.push(
            { type: "input", owner: true, text: `Hidden-tab message ${i + 1}: ensuring chat overflows at 320x640.`, seq: i * 3, ts: base },
            { type: "output", text: `Reply ${i + 1}: keeping transcript comfortably scrollable.`, seq: i * 3 + 1, ts: base + 30_000 },
            { type: "turn_done", seq: i * 3 + 2, ts: base + 60_000 },
          );
        }
        const heldInputs = [];
        const holdNextInput = () => new Promise((resolve) => { heldInputs.push(resolve); });
        const rejectNextHeld = (error = "agent unreachable") => {
          const resolve = heldInputs.shift();
          assert.ok(resolve, "expected a held /input request");
          resolve({ status: 500, json: { ok: false, error } });
        };

        const { page } = await openPage(makeOptions({
          agents: [makeAgent("idle")],
          viewport: { width: 320, height: 640 },
          getTimeline: () => ({ entries: toTimeline(longEvents), hasOlder: false }),
          onRoute: async (r, req, url) => {
            if (req.method() === "POST" && url.pathname.endsWith("/input")) {
              const reply = await holdNextInput();
              await r.fulfill(reply);
              return true;
            }
            return false;
          },
        }));
        await page.goto(`${baseUrl}/?team=vibesquad`);
        await page.locator("#shell-v2-phone-tab-chat").tap();
        const frame = page.getByTestId("phone-mock-chat");
        await frame.waitFor();
        await page.waitForFunction(() => {
          const tl = document.querySelector('[data-testid="phone-mock-chat"] .timeline');
          return Boolean(tl && tl.scrollHeight > tl.clientHeight + 80);
        });

        const tl = frame.locator(".timeline");
        const jumpPill = frame.getByTestId("tl-jump-bottom");
        const failed = frame.getByTestId("tl-pending-failed");
        const pending = frame.getByTestId("tl-pending-pending");
        const scrollUpToTop = async () => {
          await tl.evaluate((el) => {
            el.scrollTop = 0;
            el.dispatchEvent(new Event("scroll"));
          });
          await jumpPill.waitFor({ timeout: 5_000 });
        };
        const waitForRetryInView = () => page.waitForFunction(() => {
          const btn = document.querySelector('[data-testid="phone-mock-chat"] [data-testid="tl-pending-failed"] button');
          const comp = document.querySelector('[data-testid="phone-mock-chat"] .composer');
          const jump = document.querySelector('[data-testid="phone-mock-chat"] [data-testid="tl-jump-bottom"]');
          if (!btn || !comp || jump) return false;
          const r = btn.getBoundingClientRect();
          const c = comp.getBoundingClientRect();
          return r.height >= 40 && r.top >= 0 && r.bottom <= window.innerHeight && r.bottom <= c.top;
        }, undefined, { timeout: 5_000 });
        const readRetryMetrics = () => failed.getByRole("button", { name: "Retry", exact: true }).evaluate((btn) => {
          const r = btn.getBoundingClientRect();
          const c = document.querySelector('[data-testid="phone-mock-chat"] .composer').getBoundingClientRect();
          return {
            top: r.top,
            bottom: r.bottom,
            composerTop: c.top,
            vh: window.innerHeight,
            jumpCount: document.querySelectorAll('[data-testid="phone-mock-chat"] [data-testid="tl-jump-bottom"]').length,
          };
        });
        const waitForScrollFrames = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

        // (a) Send while on Chat (held in flight), scroll up, switch to Needs you, fail send while hidden, return to Chat.
        await frame.locator("textarea").fill("Failed while tab hidden");
        await frame.locator(".shell-v2-chat-send").tap();
        await pending.waitFor({ timeout: 5_000 });
        assert.equal(heldInputs.length, 1, "first /input should be in flight");

        await scrollUpToTop();
        await page.getByRole("tab", { name: /^Needs you/ }).tap();
        await page.waitForFunction(() => {
          const el = document.querySelector('[data-testid="phone-mock-chat"] .timeline');
          return Boolean(el && !el.offsetParent);
        });

        rejectNextHeld("dropped while hidden");
        await failed.waitFor({ state: "attached", timeout: 5_000 });
        assert.equal(await tl.evaluate((el) => el.offsetParent === null), true, "Chat log must still be hidden when send fails");

        await page.getByRole("tab", { name: /^Chat/ }).tap();
        await page.waitForFunction(() => {
          const el = document.querySelector('[data-testid="phone-mock-chat"] .timeline');
          return Boolean(el && el.offsetParent);
        });
        await waitForRetryInView();
        const afterReturn = await readRetryMetrics();
        assert.ok(afterReturn.top >= 0, `Retry top (${afterReturn.top}) must be >= 0 after return`);
        assert.ok(afterReturn.bottom <= afterReturn.vh, `Retry bottom (${afterReturn.bottom}) must be within ${afterReturn.vh}px viewport`);
        assert.ok(afterReturn.bottom <= afterReturn.composerTop, `Retry bottom (${afterReturn.bottom}) must sit above composer (${afterReturn.composerTop})`);
        assert.equal(afterReturn.jumpCount, 0, "Follow output pill must hide when hidden-tab failed send is revealed");

        // Returning again after the bubble was already revealed must NOT re-scroll a scrolled-up reader.
        await scrollUpToTop();
        await page.getByRole("tab", { name: /^Needs you/ }).tap();
        await page.waitForFunction(() => !document.querySelector('[data-testid="phone-mock-chat"] .timeline')?.offsetParent);
        await page.getByRole("tab", { name: /^Chat/ }).tap();
        await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="phone-mock-chat"] .timeline')?.offsetParent));
        await waitForScrollFrames();
        assert.ok(await tl.evaluate((el) => el.scrollTop <= 2), "already-flushed failed bubble must not re-scroll on next return");
        assert.equal(await jumpPill.isVisible(), true, "Follow output pill must stay visible when returning with already-revealed bubble");

        // (b) pendingSig changes while bubble is already seen:
        // 1) failed -> pending (Retry started while scrolled up) must NOT pull reader down.
        await failed.getByRole("button", { name: "Retry", exact: true }).evaluate((btn) => btn.click());
        await pending.waitFor({ state: "attached", timeout: 5_000 });
        assert.equal(heldInputs.length, 1, "retry /input should be in flight");
        await waitForScrollFrames();
        assert.ok(await tl.evaluate((el) => el.scrollTop <= 2), "failed -> pending transition must not pull scrolled-up reader down");
        assert.equal(await jumpPill.isVisible(), true, "Follow output pill must stay visible during Retry pending");

        // 2) pending -> failed (Retry fails again while still scrolled up) MUST reveal Retry again.
        rejectNextHeld("retry failed again");
        await failed.waitFor({ state: "attached", timeout: 5_000 });
        await waitForRetryInView();
        const afterRetryFail = await readRetryMetrics();
        assert.ok(afterRetryFail.top >= 0 && afterRetryFail.bottom <= afterRetryFail.composerTop, `Retry must be revealed again on retry failure: ${JSON.stringify(afterRetryFail)}`);
        assert.equal(afterRetryFail.jumpCount, 0, "Follow output pill must hide after retry failure reveal");

        // 3) pending -> failed on Retry while Chat tab is hidden MUST also flush and reveal on return.
        await scrollUpToTop();
        await failed.getByRole("button", { name: "Retry", exact: true }).evaluate((btn) => btn.click());
        await pending.waitFor({ state: "attached", timeout: 5_000 });
        await page.getByRole("tab", { name: /^Needs you/ }).tap();
        await page.waitForFunction(() => !document.querySelector('[data-testid="phone-mock-chat"] .timeline')?.offsetParent);
        rejectNextHeld("retry failed while hidden");
        await failed.waitFor({ state: "attached", timeout: 5_000 });
        await page.getByRole("tab", { name: /^Chat/ }).tap();
        await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="phone-mock-chat"] .timeline')?.offsetParent));
        await waitForRetryInView();
        assert.equal((await readRetryMetrics()).jumpCount, 0, "hidden retry failure must reveal on return");

        // 4) Two already-seen failed bubbles: dismissing one changes pendingSig while the other is still seen, and must NOT pull reader down.
        await frame.locator("textarea").fill("Second failed send");
        await frame.locator(".shell-v2-chat-send").tap();
        await pending.waitFor({ timeout: 5_000 });
        rejectNextHeld("second send failed");
        await page.waitForFunction(() => document.querySelectorAll('[data-testid="phone-mock-chat"] [data-testid="tl-pending-failed"]').length === 2);
        await waitForRetryInView();
        await scrollUpToTop();
        await failed.nth(1).getByRole("button", { name: "Dismiss", exact: true }).evaluate((btn) => btn.click());
        await page.waitForFunction(() => document.querySelectorAll('[data-testid="phone-mock-chat"] [data-testid="tl-pending-failed"]').length === 1);
        await waitForScrollFrames();
        assert.ok(await tl.evaluate((el) => el.scrollTop <= 2), "dismissing a second bubble while scrolled up must not pull reader down to the remaining seen bubble");
        assert.equal(await jumpPill.isVisible(), true, "Follow output pill must stay visible after dismissing one of two seen failed bubbles");

        await page.close();
      });

      await t.test("dictation: interimResults enabled on phone, interim words flushed on tab switch and onend, late results ignored", async () => {
        const { page } = await openPage(makeOptions({ agents: [makeAgent("idle")] }));
        await page.goto(`${baseUrl}/?team=vibesquad`);
        await page.locator("#shell-v2-phone-tab-chat").tap();
        const frame = page.getByTestId("phone-mock-chat");
        await frame.waitFor();

        const mic = frame.getByTestId("one-chat-dictate");
        const ta = frame.locator("textarea");
        await mic.tap();
        assert.equal(await page.evaluate(() => window.__recognizers[0].interimResults), true);

        // Emit cumulative final + interim, then update interim without finalizing.
        await page.evaluate(() => {
          const r = window.__recognizers[0];
          const final0 = Object.assign([{ transcript: "hello" }], { isFinal: true });
          const interim1 = Object.assign([{ transcript: "last wor" }], { isFinal: false });
          r.onresult?.({ resultIndex: 0, results: [final0, interim1] });
          const interim1Updated = Object.assign([{ transcript: "last words here" }], { isFinal: false });
          r.onresult?.({ resultIndex: 1, results: [final0, interim1Updated] });
        });
        await page.waitForTimeout(50);
        assert.equal(await ta.inputValue(), "hello", "interim should wait until finalized or flushed");

        // Switch away from Chat tab -> interim text flushed into draft, recognizer stopped.
        await page.getByRole("tab", { name: /^Needs you/ }).tap();
        await page.waitForTimeout(80);
        await page.evaluate(() => {
          const r = window.__recognizers[0];
          r.onresult?.({ results: [Object.assign([{ transcript: "should not appear" }], { isFinal: true })] });
        });
        await page.getByRole("tab", { name: /^Chat/ }).tap();
        await page.waitForTimeout(80);
        assert.equal(await ta.inputValue(), "hello last words here", "interim words must be flushed on tab switch without duplicating finals or accepting late results");

        // Natural stop (onend) also flushes interim words.
        await mic.tap();
        await page.evaluate(() => {
          const r = window.__recognizers[1];
          r.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: "and goodbye" }], { isFinal: false })] });
          r.stop();
        });
        await page.waitForTimeout(80);
        assert.equal(await ta.inputValue(), "hello last words here and goodbye");
        await page.close();
      });
    });
  } finally {
    await new Promise((r) => server.close(r));
  }
});
