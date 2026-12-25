// P4 phone chat browser tests (390x844 and 360x640, real touch).
// Verifies the phone chat matches the desktop new look: compact message box, faces/names/times,
// all old controls reachable, send/queue/interrupt/stop requests, photo attach/remove,
// dictation (stubbed, refused permission, unavailable), scroll place kept across tab switches,
// visualViewport keyboard shrink, non-Overlord speaker label, and old look unchanged.
// A skipped browser test is NOT a pass unless VS_ALLOW_E2E_SKIP=1.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const ANDROID_UA = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Mobile Safari/537.36";
const OVERLORD = "rn-overlord";
const BUDDY = "rn-buddy";
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const teams = [{
  id: "vibesquad",
  name: "VibeSquad",
  color: "#9b72e8",
  paths: ["VibeSquad"],
  lanes: [
    { id: "vibesquad", name: "VibeSquad", hub: true, paths: ["VibeSquad"] },
    { id: "feature", name: "Feature", paths: [] },
  ],
}];

const START = Date.parse("2026-12-25T11:44:00Z");
const stamp = events => events.map((event, seq) => ({ ...event, seq, ts: START + seq * 60_000 }));
const longHistory = stamp([
  ...Array.from({ length: 16 }, (_, n) => [
    { type: "input", owner: true, text: `Question ${n + 1}: checking scroll position and message styling on phone.` },
    { type: "output", text: `Answer ${n + 1}: everything stays compact and readable.` },
    { type: "turn_done" },
  ]).flat(),
  { type: "input", owner: true, text: "Latest question on phone" },
  { type: "output", text: "Latest reply with msg:-1 reference and face." },
  { type: "turn_done" },
]);

const profiles = {
  profiles: [
    { name: "gemini-default", provider: "gemini", model: "gemini-4-neon", status: "active" },
    { name: "claude-default", provider: "claude", model: "claude-opus-5-6", status: "active" },
  ],
  providers: [
    { id: "gemini", name: "Gemini", status: "active", models: ["gemini-4-neon", "gemini-4-pro"] },
    { id: "claude", name: "Claude", status: "active", models: ["claude-opus-5-6"] },
  ],
};

const FAKE_SPEECH = `
  window.__recognizers = [];
  window.__speechError = null;
  window.SpeechRecognition = class {
    constructor() { window.__recognizers.push(this); this.started = 0; this.stopped = 0; }
    start() {
      this.started++;
      if (window.__speechError) {
        setTimeout(() => this.onerror?.({ error: window.__speechError }), 5);
      }
    }
    stop() { this.stopped++; this.onend?.(); }
  };`;
const NO_SPEECH = "delete window.webkitSpeechRecognition; delete window.SpeechRecognition;";

function makeAgent(status = "idle", extra = {}) {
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
    usedTokens: 60000,
    contextWindow: 150000,
    ...(status === "running" ? { openToolName: "Bash" } : {}),
    ...extra,
  };
}

function makeOptions({
  agents = [makeAgent("idle")],
  entries = toTimeline(longHistory),
  viewport = { width: 390, height: 844 },
  skin = "final-mock",
  shell = "v2",
  theme = "dark",
  speech = FAKE_SPEECH,
  onRequest = () => null,
} = {}) {
  return {
    url: null,
    contextOptions: { viewport, hasTouch: true, isMobile: true, colorScheme: theme, userAgent: ANDROID_UA },
    initScript: `
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.firstRunDone", "1");
      localStorage.setItem("vs.skin", ${JSON.stringify(skin)});
      localStorage.setItem("vs.shell", ${JSON.stringify(shell)});
      localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": ${JSON.stringify(theme)}, "app.vibe": "boring" }));
      ${speech}
      window.EventSource = class {
        constructor() { setTimeout(() => { this.onopen?.(); this.onmessage?.({ data: ${JSON.stringify(JSON.stringify({ kind: "roster", agents }))} }); }, 15); }
        close() {}
      };`,
    routeHandlers: [
      ["**/api/teams", r => r.fulfill({ json: { teams, folders: [] } })],
      [/\/__vibesquad\//, r => {
        const req = r.request();
        const url = new URL(req.url());
        const custom = onRequest(req, url);
        if (custom) return r.fulfill(custom);
        const { pathname } = url;
        if (pathname.endsWith(`/agents/${OVERLORD}/timeline`) || pathname.endsWith(`/agents/${BUDDY}/timeline`)) {
          return r.fulfill({ json: { entries, hasOlder: false } });
        }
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
        if (pathname.endsWith("/providers/quota-alerts")) return r.fulfill({ json: { quotaAlerts: [], tripwireAlerts: [] } });
        return r.fulfill({ json: { ok: true } });
      }],
    ],
  };
}

test("p4-chat skip guard: browser must be available (a SKIP is not a pass)", () => {
  if (skip && process.env.VS_ALLOW_E2E_SKIP !== "1") assert.fail(`browser e2e unavailable: ${skip}`);
});

test("phone new-look chat e2e (390x844 and 360x640, real touch)", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    await t.test("faces/names/times, compact box growing to cap, 44px targets, short model label, all old controls reachable, no overflow", async () => {
      for (const [width, height] of [[390, 844], [360, 640], [320, 640]]) {
        const { page } = await openPage(makeOptions({ viewport: { width, height } }));
        await page.goto(`${baseUrl}/?team=vibesquad`);
        await page.locator("#shell-v2-phone-tab-chat").tap();
        const frame = page.getByTestId("phone-mock-chat");
        await frame.waitFor();
        await page.getByText("Latest reply with").waitFor();

        // No horizontal overflow
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        assert.ok(overflow <= 1, `${width}x${height}: horizontal overflow ${overflow}px`);

        // Duplicate provider bar is hidden in new look
        assert.equal(await page.getByTestId("phone-provider-bar").isVisible(), false);

        // Faces, names and timestamps on replies
        const lastAssistant = frame.locator(".tl-assistant").last();
        const meta = await lastAssistant.locator(".shell-v2-chat-meta").innerText();
        assert.match(meta, /Overlord/);
        assert.match(meta, /\d+:\d+/);
        const beforeBg = await lastAssistant.evaluate(el => getComputedStyle(el, "::before").backgroundImage);
        assert.match(beforeBg, /url\(/);

        // Compact composer height when empty (much smaller than old ~250px)
        const composer = frame.locator(".composer");
        const emptyBox = await composer.boundingBox();
        assert.ok(emptyBox && emptyBox.height <= 140, `${width}x${height} empty composer height ${emptyBox?.height}px should be <= 140px`);
        const wellEmpty = await frame.locator(".composer-row").boundingBox();
        assert.ok(wellEmpty && wellEmpty.height <= 105, `${width}x${height} empty composer well height ${wellEmpty?.height}px should be <= 105px`);

        // 44px hit areas on idle controls
        for (const [name, loc] of [
          ["Attach", frame.getByTestId("boring-composer-attach-btn")],
          ["Mic", frame.getByTestId("one-chat-dictate")],
          ["Model", frame.getByTestId("composer-more-btn")],
          ["Send", frame.locator(".shell-v2-chat-send")],
          ["Tools", frame.getByTestId("one-chat-tools-btn")],
        ]) {
          const box = await loc.boundingBox();
          assert.ok(box && box.width >= 43.5 && box.height >= 43.5, `${width}x${height} ${name} hit area too small: ${JSON.stringify(box)}`);
        }

        // Short model picker label fits cleanly while aria-label keeps provider + model
        const modelBtn = frame.getByTestId("composer-more-btn");
        const modelText = (await modelBtn.locator(".shell-v2-chat-config-model").innerText()).trim();
        assert.equal(modelText, "gemini-4-neon", `${width}x${height} expected short model name, got ${JSON.stringify(modelText)}`);
        const modelAria = await modelBtn.getAttribute("aria-label");
        assert.match(modelAria || "", /Provider: Gemini.*Model: gemini-4-neon/i);
        const modelClipped = await modelBtn.locator(".shell-v2-chat-config-model").evaluate(el => el.scrollWidth > el.clientWidth + 1);
        assert.equal(modelClipped, false, `${width}x${height} model label should not truncate`);

        // Growing with long text up to a cap
        const ta = frame.locator("textarea");
        const taEmpty = await ta.boundingBox();
        await ta.fill("Line 1\nLine 2\nLine 3\nLine 4\nLine 5\nLine 6\nLine 7\nLine 8\nLine 9\nLine 10");
        await page.waitForTimeout(80);
        const taLong = await ta.boundingBox();
        assert.ok(taLong.height > taEmpty.height + 40, `textarea should grow (${taEmpty.height} -> ${taLong.height})`);
        assert.ok(taLong.height <= 140, `textarea should cap (${taLong.height}px <= 140px)`);
        await ta.fill("");

        // Every old control reachable behind model picker
        await frame.getByTestId("composer-more-btn").tap();
        const menu = page.getByTestId("composer-more-menu");
        await menu.waitFor();
        assert.equal(await menu.getByTestId("drawer-provider-select").count(), 1);
        assert.equal(await menu.getByTestId("composer-secret-btn").count(), 1);
        const menuBox = await menu.boundingBox();
        assert.ok(menuBox.x >= 0 && menuBox.x + menuBox.width <= width + 1 && menuBox.y >= 0 && menuBox.y + menuBox.height <= height + 1, `picker clamped in viewport: ${JSON.stringify(menuBox)}`);
        await page.keyboard.press("Escape");

        // Attach button reachable directly
        assert.equal(await frame.getByTestId("boring-composer-attach-btn").isVisible(), true);
        await page.close();
      }
    });

    await t.test("send (idle), queue/interrupt/stop (busy), photo attach and remove", async () => {
      const calls = [];
      const onRequest = (req, url) => {
        if (req.method() === "POST" && (url.pathname.endsWith("/input") || url.pathname.endsWith("/cancel"))) {
          calls.push({ method: req.method(), path: url.pathname, body: req.postData() });
          return { json: { ok: true, id: "msg-1" } };
        }
        return null;
      };

      // Idle: photo attach -> preview -> remove -> attach & send
      {
        const { page } = await openPage(makeOptions({ agents: [makeAgent("idle")], onRequest }));
        await page.goto(`${baseUrl}/?team=vibesquad`);
        await page.locator("#shell-v2-phone-tab-chat").tap();
        const frame = page.getByTestId("phone-mock-chat");
        await frame.waitFor();

        await frame.locator('input[type="file"]').setInputFiles({ name: "camera.png", mimeType: "image/png", buffer: TINY_PNG });
        await frame.locator(".composer-thumb").waitFor();
        const removeBtnBox = await frame.locator(".composer-thumb-remove").boundingBox();
        assert.ok(removeBtnBox && removeBtnBox.width >= 43.5 && removeBtnBox.height >= 43.5, `photo remove hit area too small: ${JSON.stringify(removeBtnBox)}`);
        await frame.locator(".composer-thumb-remove").tap();
        assert.equal(await frame.locator(".composer-thumb").count(), 0);

        await frame.locator('input[type="file"]').setInputFiles({ name: "gallery.png", mimeType: "image/png", buffer: TINY_PNG });
        await frame.locator(".composer-thumb").waitFor();
        await frame.locator("textarea").fill("Hello from phone");
        await frame.locator(".shell-v2-chat-send").tap();
        await page.waitForTimeout(200);
        assert.ok(calls.some(c => c.path.endsWith(`/agents/${OVERLORD}/input`)), `expected input POST, got ${JSON.stringify(calls)}`);
        const sendCall = calls.find(c => c.path.endsWith(`/agents/${OVERLORD}/input`));
        assert.match(sendCall.body || "", /Hello from phone/);
        assert.match(sendCall.body || "", /images/);
        await page.close();
      }

      // Busy: Queue label, Stop and Send now visible labels + 44px hit areas at 320, 360, 390
      calls.length = 0;
      for (const [width, height] of [[320, 640], [360, 640], [390, 844]]) {
        const { page } = await openPage(makeOptions({ agents: [makeAgent("running")], viewport: { width, height }, onRequest }));
        await page.goto(`${baseUrl}/?team=vibesquad`);
        await page.locator("#shell-v2-phone-tab-chat").tap();
        const frame = page.getByTestId("phone-mock-chat");
        await frame.waitFor();

        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        assert.ok(overflow <= 1, `${width}x${height} busy: horizontal overflow ${overflow}px`);

        const sendBtn = frame.locator(".shell-v2-chat-send");
        const stopBtn = frame.getByTestId("composer-stop-btn");
        const interruptBtn = frame.getByTestId("composer-interrupt-btn");
        assert.equal((await sendBtn.innerText()).trim(), "Queue");
        assert.match((await stopBtn.innerText()).trim(), /Stop/);
        assert.match((await interruptBtn.innerText()).trim(), /Send now/);
        for (const [name, loc] of [["Stop", stopBtn], ["Send now", interruptBtn], ["Queue", sendBtn], ["Attach", frame.getByTestId("boring-composer-attach-btn")], ["Mic", frame.getByTestId("one-chat-dictate")]]) {
          const box = await loc.boundingBox();
          assert.ok(box && box.width >= 43.5 && box.height >= 43.5, `${width}x${height} busy ${name} hit area too small: ${JSON.stringify(box)}`);
          assert.ok(box.x >= 0 && box.x + box.width <= width + 1, `${width}x${height} busy ${name} clipped horizontally: ${JSON.stringify(box)}`);
        }

        if (width === 390) {
          await frame.locator("textarea").fill("Queued thought");
          await sendBtn.tap();
          await frame.getByTestId("composer-queued-banner").waitFor({ timeout: 5000 });
          assert.equal(calls.filter(c => c.path.endsWith(`/agents/${OVERLORD}/input`)).length, 0, "busy send queues locally instead of interrupting");

          await frame.locator("textarea").fill("Urgent steer");
          await interruptBtn.tap();
          await page.waitForTimeout(200);
          const interruptCall = calls.find(c => c.path.endsWith(`/agents/${OVERLORD}/input`) && (c.body || "").includes("interrupt"));
          assert.ok(interruptCall, `expected interrupt input POST, got ${JSON.stringify(calls)}`);
          assert.match(interruptCall.body || "", /Urgent steer/);

          await stopBtn.tap();
          await page.waitForTimeout(200);
          assert.ok(calls.some(c => c.path.endsWith(`/agents/${OVERLORD}/cancel`)), `expected cancel POST, got ${JSON.stringify(calls)}`);
        }
        await page.close();
      }

      // Failed send: inline bubble with Retry & Dismiss only (no duplicate send-error bar above box)
      {
        const { page } = await openPage(makeOptions({
          agents: [makeAgent("idle")],
          onRequest: (req, url) => req.method() === "POST" && url.pathname.endsWith("/input")
            ? { status: 502, json: { ok: false, error: "agent unreachable" } }
            : null,
        }));
        await page.goto(`${baseUrl}/?team=vibesquad`);
        await page.locator("#shell-v2-phone-tab-chat").tap();
        const frame = page.getByTestId("phone-mock-chat");
        await frame.waitFor();
        await frame.locator("textarea").fill("This one will fail");
        await frame.locator(".shell-v2-chat-send").tap();
        const failed = frame.getByTestId("tl-pending-failed");
        await failed.waitFor({ timeout: 5000 });
        assert.match(await failed.innerText(), /agent unreachable/);
        assert.equal(await failed.getByRole("button", { name: "Retry" }).count(), 1);
        assert.equal(await failed.getByRole("button", { name: "Dismiss" }).count(), 1);
        assert.equal(await frame.getByTestId("send-error").count(), 0, "phone must not show duplicate send-error bar");
        await page.close();
      }
    });

    await t.test("dictate stubbed, stops on tab switch and page hidden (late result ignored), refused permission, and hidden when unavailable", async () => {
      {
        const { page } = await openPage(makeOptions({ speech: FAKE_SPEECH }));
        await page.goto(`${baseUrl}/?team=vibesquad`);
        await page.locator("#shell-v2-phone-tab-chat").tap();
        const frame = page.getByTestId("phone-mock-chat");
        await frame.waitFor();
        const mic = frame.getByTestId("one-chat-dictate");
        await mic.waitFor();
        await mic.tap();
        assert.equal(await mic.getAttribute("aria-pressed"), "true");
        await page.evaluate(() => {
          const r = window.__recognizers[0];
          r.onresult?.({ results: [[{ transcript: "hello by voice" }]] });
          r.stop();
        });
        await page.waitForTimeout(80);
        assert.equal(await frame.locator("textarea").inputValue(), "hello by voice");
        assert.equal(await mic.getAttribute("aria-pressed"), "false");

        // Start listening, switch tab -> recognizer stopped, already-dictated text stays, late result ignored.
        await mic.tap();
        assert.equal(await mic.getAttribute("aria-pressed"), "true");
        assert.equal(await page.evaluate(() => window.__recognizers.length), 2);
        await page.getByRole("tab", { name: /^Needs you/ }).tap();
        await page.waitForTimeout(80);
        const tabStopState = await page.evaluate(() => {
          const r = window.__recognizers[1];
          r.onresult?.({ results: [[{ transcript: "should not appear" }]] });
          return { stopped: r.stopped };
        });
        assert.ok(tabStopState.stopped >= 1, "recognizer must stop when leaving the Chat tab");
        await page.getByRole("tab", { name: /^Chat/ }).tap();
        await page.waitForTimeout(80);
        assert.equal(await frame.locator("textarea").inputValue(), "hello by voice");
        assert.equal(await mic.getAttribute("aria-pressed"), "false");

        // Start listening, hide page (visibilitychange) -> recognizer stopped, late result ignored.
        await mic.tap();
        assert.equal(await mic.getAttribute("aria-pressed"), "true");
        assert.equal(await page.evaluate(() => window.__recognizers.length), 3);
        const visStopState = await page.evaluate(() => {
          Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
          document.dispatchEvent(new Event("visibilitychange"));
          const r = window.__recognizers[2];
          r.onresult?.({ results: [[{ transcript: "late after hide" }]] });
          Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
          document.dispatchEvent(new Event("visibilitychange"));
          return { stopped: r.stopped };
        });
        assert.ok(visStopState.stopped >= 1, "recognizer must stop when page becomes hidden");
        await page.waitForTimeout(80);
        assert.equal(await frame.locator("textarea").inputValue(), "hello by voice");
        assert.equal(await mic.getAttribute("aria-pressed"), "false");

        await page.evaluate(() => { window.__speechError = "not-allowed"; });
        await mic.tap();
        const notice = frame.getByTestId("composer-file-notice");
        await notice.waitFor();
        assert.match(await notice.innerText(), /permission to use the microphone/i);
        await page.close();
      }
      {
        const { page } = await openPage(makeOptions({ speech: NO_SPEECH }));
        await page.goto(`${baseUrl}/?team=vibesquad`);
        await page.locator("#shell-v2-phone-tab-chat").tap();
        const frame = page.getByTestId("phone-mock-chat");
        await frame.waitFor();
        assert.equal(await frame.getByTestId("one-chat-dictate").count(), 0);
        await page.close();
      }
    });

    await t.test("opens at latest, keeps scroll place across tabs, keyboard shrink, non-Overlord speaker name", async () => {
      {
        const { page } = await openPage(makeOptions({ viewport: { width: 390, height: 844 } }));
        await page.goto(`${baseUrl}/?team=vibesquad`);
        await page.locator("#shell-v2-phone-tab-chat").tap();
        const frame = page.getByTestId("phone-mock-chat");
        await frame.waitFor();
        await page.getByText("Latest reply with").waitFor();
        await page.waitForTimeout(150);

        const tl = frame.locator(".timeline");
        const atBottom = await tl.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
        assert.ok(atBottom < 60, `expected opened near bottom, gap=${atBottom}`);

        await tl.evaluate(el => { el.scrollTop = 180; el.dispatchEvent(new Event("scroll")); });
        await page.waitForTimeout(80);
        const savedTop = await tl.evaluate(el => el.scrollTop);
        assert.ok(savedTop > 100 && savedTop < 300, `savedTop=${savedTop}`);

        await page.getByRole("tab", { name: /^Needs you/ }).tap();
        await page.waitForTimeout(100);
        await page.getByRole("tab", { name: /^Chat/ }).tap();
        await page.waitForTimeout(100);
        const restoredTop = await tl.evaluate(el => el.scrollTop);
        assert.ok(Math.abs(restoredTop - savedTop) <= 40, `expected scroll restored near ${savedTop}, got ${restoredTop}`);
        await page.close();
      }

      {
        const opts = makeOptions({ viewport: { width: 390, height: 844 } });
        const { page } = await openPage({
          ...opts,
          initScript: `
            window.__vv = Object.assign(new EventTarget(), { width: 390, height: 844, offsetTop: 0, offsetLeft: 0, scale: 1 });
            Object.defineProperty(window, "visualViewport", { configurable: true, get: () => window.__vv });
          ` + opts.initScript,
        });
        await page.goto(`${baseUrl}/?team=vibesquad`);
        await page.locator("#shell-v2-phone-tab-chat").tap();
        const frame = page.getByTestId("phone-mock-chat");
        await frame.waitFor();
        await page.getByText("Latest reply with").waitFor();
        await page.waitForTimeout(150);

        await page.evaluate(() => {
          window.__vv.height = 480;
          window.__vv.dispatchEvent(new Event("resize"));
        });
        await page.waitForTimeout(150);
        const compBox = await frame.locator(".composer").boundingBox();
        const lastMsgBox = await frame.locator(".tl-assistant").last().boundingBox();
        const tabsBox = await page.getByRole("tablist", { name: "Cockpit", exact: true }).boundingBox();
        assert.ok(tabsBox.y + tabsBox.height <= 481, `tabs must fit inside keyboard-shrunk viewport: ${JSON.stringify(tabsBox)}`);
        assert.ok(compBox.y + compBox.height <= tabsBox.y + 1, `tabs must not cover composer: comp=${compBox.y + compBox.height}, tabs=${tabsBox.y}`);
        assert.ok(lastMsgBox.y + lastMsgBox.height <= compBox.y + 4, `last message must stay visible above composer: msg=${lastMsgBox.y + lastMsgBox.height}, comp=${compBox.y}`);
        await page.close();
      }

      {
        const buddy = {
          id: BUDDY,
          title: "Buddy",
          lane: "feature",
          role: "brainstorm",
          status: "idle",
          cwd: "/workspace/VibeSquad",
          provider: "gemini",
          model: "gemini-4-neon",
          labels: { team: "vibesquad", lane: "feature", role: "brainstorm" },
        };
        const { page } = await openPage(makeOptions({ agents: [buddy] }));
        await page.goto(`${baseUrl}/?team=vibesquad&agent=${BUDDY}`);
        const frame = page.getByTestId("phone-mock-chat");
        await frame.waitFor();
        await page.getByText("Latest reply with").waitFor();
        const meta = await frame.locator(".tl-assistant").last().locator(".shell-v2-chat-meta").innerText();
        assert.match(meta, /Buddy/);
        assert.doesNotMatch(meta, /Overlord/);
        await page.close();
      }
    });

    await t.test("old look stays unchanged when vs.skin=off and vs.shell=classic", async () => {
      const { page } = await openPage(makeOptions({ skin: "off", shell: "classic" }));
      await page.goto(`${baseUrl}/?team=vibesquad`);
      await page.getByTestId("phone-cockpit").waitFor();
      await page.getByRole("tablist", { name: "Cockpit surfaces" }).waitFor();
      await page.getByTestId("phone-tab-overlord").tap();
      await page.locator(".phone-cockpit .composer-row").waitFor({ timeout: 10_000 });
      assert.equal(await page.getByTestId("phone-mock-chat").count(), 0);
      assert.equal(await page.getByTestId("one-chat-dictate").count(), 0);
      assert.equal(await page.getByTestId("phone-provider-bar").isVisible(), true);
      await page.close();
    });
  });
});
