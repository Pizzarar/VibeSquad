// Phone One Chat PWA composer & overflow regression tests (390x844 and 360x800).
// A Playwright/browser SKIP is not a pass: when the browser is unavailable this test FAILS unless VS_ALLOW_E2E_SKIP=1.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const unavailable = browserSkipReason({ pw, exe });

// Tiny valid 1x1 PNG bytes for file-input attachment verification.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

test("desk-phone-pwa-composer skip guard: browser must be available (a SKIP is not a pass)", () => {
  if (unavailable && process.env.VS_ALLOW_E2E_SKIP !== "1") assert.fail(`browser e2e unavailable: ${unavailable}`);
});

test("ComposerMore trigger exposes data-testid=composer-more-btn and descriptive aria-label", () => {
  const src = readFileSync(new URL("../src/ComposerMore.tsx", import.meta.url), "utf8");
  assert.match(src, /data-testid="composer-more-btn"/);
  assert.doesNotMatch(src, /data-testid="composer-more-tab"/);
  assert.match(src, /aria-label=\{label\}/);
  assert.match(src, /More composer controls/);
});

test("Phone One Chat at 390x844 and 360x800 has visible >=44x44 attach button, PNG attach, 0 horizontal overflow, and full-width textarea", { skip: unavailable }, async (t) => {
  const agents = [
    {
      id: "rn-overlord",
      title: "★ OVERLORD · VibeSquad hub",
      status: "running",
      openToolName: "Bash",
      cwd: join(homedir(), ".vibesquad", "worktrees", "VibeSquad", "desk-phone-pwa-fixes-very-long-workspace-path"),
      provider: "claude",
      model: "claude-opus-4-5",
      labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1" },
    },
  ];
  const teams = [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", name: "Hub", hub: true }] }];
  const events = [
    { type: "input", seq: 0, ts: 1700000000000, owner: true, text: "Check phone layout" },
    {
      type: "tool_call",
      seq: 1,
      ts: 1700000000001,
      callId: "sub-1",
      name: "Agent",
      detail: {
        subAgentId: "sub-agent-1",
        subAgentType: "research",
        description: "Inspecting very_long_unbroken_module_identifier_path_for_phone_overflow_check",
      },
      status: "completed",
    },
    { type: "output", seq: 2, ts: 1700000000002, text: "Checked." },
  ];
  const entries = toTimeline(events);

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    for (const [width, height] of [[390, 844], [360, 800]]) {
      await t.test(`${width}x${height}`, async () => {
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width, height }, hasTouch: true, isMobile: true, colorScheme: "dark" },
          initScript: `
            localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
            localStorage.setItem("vs.firstRunDone", "1");
            localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme": "dark", "app.vibe": "boring"}));
            class FixtureEventSource {
              constructor() {
                setTimeout(() => {
                  this.onopen?.();
                  this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(agents)} }) });
                }, 50);
              }
              close() {}
            }
            window.EventSource = FixtureEventSource;
          `,
          routeHandlers: [
            ["**/api/teams", (route) => route.fulfill({ json: { teams, folders: [] } })],
            [/\/__vibesquad\/log(?:\?|$)/, (route) => route.fulfill({ json: [] })],
            ["**/__vibesquad/decisions", (route) => route.fulfill({ json: { ok: true, items: [], count: 0, agentsOk: true } })],
            ["**/__vibesquad/proposals/find*", (route) => route.fulfill({ json: { ok: true, items: [] } })],
            ["**/__vibesquad/scheduler/status", (route) => route.fulfill({ json: { ok: true, projects: {}, work: [] } })],
            ["**/__vibesquad/first-run/status", (route) => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
            ["**/__vibesquad/health", (route) => route.fulfill({ json: { ok: true, lanEnabled: false } })],
            ["**/__vibesquad/runner/status", (route) => route.fulfill({ json: { enabled: true } })],
            [/\/runner\/agents\/[^/]+\/timeline\?/, (route) => route.fulfill({ json: { entries, hasOlder: false } })],
          ],
        });

        await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-overlord`);
        await page.getByTestId("phone-cockpit").waitFor({ timeout: 10_000 });
        const chatTab = page.locator("#shell-v2-phone-tab-chat");
        if (await chatTab.count()) await chatTab.click();
        const overlordTab = page.getByRole("tab", { name: "Overlord" });
        if (await overlordTab.count()) await overlordTab.click();

        const attachBtn = page.getByTestId("boring-composer-attach-btn");
        await attachBtn.waitFor({ timeout: 10_000 });
        assert.equal(await attachBtn.isVisible(), true, "boring-composer-attach-btn must be visible without opening ComposerMore");

        const layout = await page.evaluate(() => {
          const vw = window.innerWidth;
          const offenders = [];
          for (const el of document.querySelectorAll("*")) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            if (r.right > vw + 1 || r.left < -1) {
              const st = getComputedStyle(el);
              if (st.visibility === "hidden" || st.display === "none") continue;
              offenders.push({
                tag: el.tagName,
                cls: String(el.className),
                text: (el.textContent || "").trim().slice(0, 60),
                left: Math.round(r.left),
                right: Math.round(r.right),
              });
            }
          }
          const attachRect = document.querySelector('[data-testid="boring-composer-attach-btn"]').getBoundingClientRect();
          const rowRect = document.querySelector(".composer-row").getBoundingClientRect();
          const taEl = document.querySelector(".composer-row textarea");
          const taRect = taEl.getBoundingClientRect();
          const barRect = document.querySelector('[data-testid="boring-composer-bar"]').getBoundingClientRect();
          const fileInput = document.querySelector('footer.composer input[type="file"]');
          return {
            vw,
            scrollWidth: document.documentElement.scrollWidth,
            offenders,
            attachWidth: attachRect.width,
            attachHeight: attachRect.height,
            rowWidth: rowRect.width,
            taWidth: taRect.width,
            taBottom: taRect.bottom,
            barTop: barRect.top,
            placeholder: taEl.getAttribute("placeholder"),
            fileAccept: fileInput?.getAttribute("accept") ?? "",
            fileMultiple: fileInput?.hasAttribute("multiple") ?? false,
          };
        });

        assert.equal(layout.offenders.length, 0, `expected 0 horizontal overflow offenders at ${width}x${height}, got: ${JSON.stringify(layout.offenders)}`);
        assert.ok(layout.scrollWidth <= layout.vw + 1, `scrollWidth (${layout.scrollWidth}) <= vw (${layout.vw})`);
        assert.ok(layout.attachWidth >= 44 && layout.attachHeight >= 44, `attach touch target must be >=44x44, got ${layout.attachWidth}x${layout.attachHeight}`);
        assert.equal(layout.placeholder, "Message Overlord…", "concise mobile placeholder");
        assert.ok(layout.taWidth >= layout.rowWidth - 32, `textarea (${layout.taWidth}px) should span composer row (${layout.rowWidth}px)`);
        assert.ok(layout.taBottom <= layout.barTop + 2, `textarea bottom (${layout.taBottom}) should sit above action bar (${layout.barTop})`);
        assert.match(layout.fileAccept, /image\/\*/);
        assert.equal(layout.fileMultiple, true);

        // Verify clicking the visible Attach button opens the file chooser and renders a thumbnail preview.
        const [fileChooser] = await Promise.all([
          page.waitForEvent("filechooser"),
          attachBtn.click(),
        ]);
        await fileChooser.setFiles({ name: "screenshot.png", mimeType: "image/png", buffer: TINY_PNG });
        const thumb = page.locator(".composer-thumbs .composer-thumb img");
        await thumb.waitFor({ timeout: 5_000 });
        assert.equal(await thumb.count(), 1, "attached PNG should render in composer-thumbs");
      });
    }
  });
});

test("Phone One Chat Shift+Tab sends only one mode-change request", { skip: unavailable }, async (t) => {
  const agents = [
    {
      id: "rn-overlord",
      title: "★ OVERLORD · VibeSquad hub",
      status: "idle",
      cwd: join(homedir(), ".vibesquad", "worktrees", "VibeSquad", "desk-phone-pwa-fixes"),
      provider: "claude",
      model: "claude-opus-4-5",
      currentModeId: "default",
      availableModes: [
        { id: "default", name: "Default" },
        { id: "acceptEdits", name: "Accept Edits" },
        { id: "plan", name: "Plan" },
      ],
      labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1" },
    },
  ];
  const teams = [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", name: "Hub", hub: true }] }];
  const modeRequests = [];

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark" },
      initScript: `
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.firstRunDone", "1");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme": "dark", "app.vibe": "boring"}));
        class FixtureEventSource {
          constructor() {
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(agents)} }) });
            }, 50);
          }
          close() {}
        }
        window.EventSource = FixtureEventSource;
      `,
      routeHandlers: [
        ["**/api/teams", (route) => route.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, (route) => route.fulfill({ json: [] })],
        ["**/__vibesquad/decisions", (route) => route.fulfill({ json: { ok: true, items: [], count: 0, agentsOk: true } })],
        ["**/__vibesquad/proposals/find*", (route) => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/scheduler/status", (route) => route.fulfill({ json: { ok: true, projects: {}, work: [] } })],
        ["**/__vibesquad/first-run/status", (route) => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", (route) => route.fulfill({ json: { ok: true, lanEnabled: false } })],
        ["**/__vibesquad/runner/status", (route) => route.fulfill({ json: { enabled: true } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, (route) => route.fulfill({ json: { entries: [], hasOlder: false } })],
        [/\/runner\/agents\/[^/]+\/config$/, async (route) => {
          const body = route.request().postDataJSON();
          modeRequests.push(body);
          await route.fulfill({ json: { ok: true, busy: false } });
        }],
      ],
    });

    await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-overlord`);
    await page.getByTestId("phone-cockpit").waitFor({ timeout: 10_000 });
    const chatTab = page.locator("#shell-v2-phone-tab-chat");
    if (await chatTab.count()) {
      await chatTab.click();
    } else {
      const overlordTab = page.getByRole("tab", { name: "Overlord" });
      await overlordTab.waitFor({ timeout: 10_000 });
      await overlordTab.click();
    }
    assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "overlord");

    await page.getByTestId("boring-composer-attach-btn").waitFor({ timeout: 10_000 });
    await page.keyboard.press("Shift+Tab");
    await page.waitForTimeout(200);
    assert.equal(modeRequests.length, 1, `expected 1 mode-change request on Shift+Tab, got ${modeRequests.length}: ${JSON.stringify(modeRequests)}`);
    assert.equal(modeRequests[0].modeId, "acceptEdits");
  });
});
