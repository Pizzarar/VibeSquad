// idea-3894: dropped-message banner uses plain user-facing copy ("chat closed" / "chats closed" instead
// of "(agent left roster)") and gives the message text the full width underneath the buttons row on narrow
// viewports (phone 320px–390px and the narrow Shell V2 notices popover).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const DIST_ASSETS = resolve(import.meta.dirname, "../dist/assets");
const LONG_MSG =
  "Could not deliver queued message after closing while checking /home/user/.vibesquad/worktrees/VibeSquad/solid-w39-dropped-banner/very-long-unbroken-segment-name-for-wrapping-check/docs/lanes/solid/artifacts/dropped-queued-message-report.md — please copy and resend once the replacement is online.";
const SECOND_MSG = "Second unsent note kept intact with   exact spacing.";

function readBuiltCss() {
  const file = readdirSync(DIST_ASSETS).find((name) => /^index-.*\.css$/.test(name));
  assert.ok(file, "built dist/assets/index-*.css must exist");
  return readFileSync(join(DIST_ASSETS, file), "utf8");
}

function makeInitScript(items, { vibe = "boring", skin = "final-mock", theme = "dark" } = {}) {
  const prefs = JSON.stringify({ "app.vibe": vibe, "app.theme": theme });
  return `
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.vibeMigratedNormal", "1");
    localStorage.setItem("vs.skin", ${JSON.stringify(skin)});
    localStorage.setItem("vs.prefs.v1", ${JSON.stringify(prefs)});
    localStorage.setItem("vs.composer-queue-unsent", ${JSON.stringify(JSON.stringify(items))});
  `;
}

function renderBannerMarkup(items) {
  const esc = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const count = items.length;
  const heading = `${count} unsent queued ${count === 1 ? "message" : "messages"} (${count === 1 ? "chat closed" : "chats closed"})`;
  const rows = items
    .map(
      (item) => `
        <div class="dropped-queued-item" data-testid="dropped-queued-item-${esc(item.id)}">
          <div class="dropped-queued-actions">
            <button type="button" class="btn small ghost" data-testid="copy-dropped-queued-${esc(item.id)}" aria-label="Copy unsent message">Copy</button>
            <button type="button" class="btn small ghost" data-testid="dismiss-dropped-queued-${esc(item.id)}" aria-label="Dismiss unsent message">✕</button>
          </div>
          ${item.imagesMarkup ?? `<pre class="dropped-queued-text">${esc(item.text)}</pre>`}
        </div>`,
    )
    .join("");
  return `
    <div class="dropped-queued-banner warning-banner" data-testid="dropped-queued-banner" role="alert">
      <div>
        <strong>${esc(heading)}</strong>
        <div class="dropped-queued-list">${rows}</div>
      </div>
    </div>`;
}

test("mixed recovered message wraps and separates text from image controls", { skip }, async (t) => {
  const name = `${"recovered-picture-".repeat(24)}.png`;
  // This is the mixed-content markup from the image-recovery branch (idea-3891 L2).
  const imagesMarkup = `<div class="dropped-queued-text">
    <pre class="dropped-queued-text">Keep   this spacing.
${"longword".repeat(50)}</pre>
    <div><button class="btn small ghost" style="white-space: normal; max-width: 100%">Download image: ${name}</button></div>
    <div>Image unavailable after reload: ${name}</div>
  </div>`;
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: null }, async ({ openPage }) => {
    const { page } = await openPage({ contextOptions: { viewport: { width: 1920, height: 1080 } } });
    await page.setContent(`<!doctype html><html data-vibe="fun" data-theme="light">
      <head><style>${readBuiltCss()}</style></head>
      <body style="margin:0">${renderBannerMarkup([{ id: "mixed", text: "", imagesMarkup }])}</body></html>`);
    const item = page.getByTestId("dropped-queued-item-mixed");
    for (const width of [1920, 320]) {
      await page.setViewportSize({ width, height: 1080 });
      const layout = await item.evaluate((row) => {
        const content = row.querySelector(":scope > .dropped-queued-text");
        const actions = row.querySelector(".dropped-queued-actions").getBoundingClientRect();
        const [text, download, unavailable] = content.children;
        const rect = content.getBoundingClientRect();
        const textRect = text.getBoundingClientRect();
        const downloadRect = download.getBoundingClientRect();
        return {
          fits: [row, content, text, download.firstElementChild, unavailable].every(el => el.scrollWidth <= el.clientWidth + 1)
            && document.documentElement.scrollWidth <= innerWidth,
          textWhitespace: getComputedStyle(text).whiteSpace,
          contentWhitespace: getComputedStyle(content).whiteSpace,
          textAligned: textRect.left === rect.left && textRect.right === rect.right,
          spaced: downloadRect.top > textRect.bottom && unavailable.getBoundingClientRect().top > downloadRect.bottom,
          actionsAside: rect.right <= actions.left,
          actionsAbove: actions.bottom <= rect.top,
          contentFullWidth: rect.width === row.getBoundingClientRect().width,
        };
      });
      assert.equal(layout.fits, true, `${width}px: long text and image names fit`);
      assert.equal(layout.textWhitespace, "pre-wrap");
      assert.equal(layout.contentWhitespace, "normal");
      assert.ok(layout.textAligned && layout.spaced, `${width}px: text aligns with the image controls and has a gap between entries`);
      assert.ok(width === 320 ? layout.actionsAbove && layout.contentFullWidth : layout.actionsAside,
        `${width}px: the content and actions use the correct row layout`);
    }
  });
});

async function measureItem(page, itemId) {
  return page.evaluate((id) => {
    const banner = document.querySelector('[data-testid="dropped-queued-banner"]');
    const heading = banner?.querySelector("strong")?.textContent?.trim() ?? "";
    const item = document.querySelector(`[data-testid="dropped-queued-item-${id}"]`);
    const actions = item?.querySelector(".dropped-queued-actions");
    const text = item?.querySelector("pre.dropped-queued-text");
    const copyBtn = document.querySelector(`[data-testid="copy-dropped-queued-${id}"]`);
    const dismissBtn = document.querySelector(`[data-testid="dismiss-dropped-queued-${id}"]`);
    const ir = item?.getBoundingClientRect();
    const ar = actions?.getBoundingClientRect();
    const tr = text?.getBoundingClientRect();
    const cr = copyBtn?.getBoundingClientRect();
    const dr = dismissBtn?.getBoundingClientRect();
    return {
      vw: innerWidth,
      sw: document.documentElement.scrollWidth,
      heading,
      itemW: ir?.width ?? 0,
      textW: tr?.width ?? 0,
      textTop: tr?.top ?? 0,
      textRight: tr?.right ?? 0,
      actionsBottom: ar?.bottom ?? 0,
      actionsLeft: ar?.left ?? 0,
      copyW: cr?.width ?? 0,
      dismissW: dr?.width ?? 0,
    };
  }, itemId);
}

// withBrowserSession bounds the work after slot acquisition, so queueing never consumes the test's work budget.
test("dropped-queued banner classic app 720px: plain copy, side-by-side layout, and dismiss updates count", { skip }, async (t) => {
  const items = [
    { id: "m1", agentId: "gone-1", text: LONG_MSG, createdAt: 1, droppedAt: 2 },
    { id: "m2", agentId: "gone-2", text: SECOND_MSG, createdAt: 1, droppedAt: 3 },
  ];
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [["**/api/teams", (r) => r.fulfill({ json: TEAMS_REGISTRY })]],
      url: baseUrl + "/?demo=1&calm=1&team=vibesquad",
      contextOptions: { viewport: { width: 720, height: 800 } },
      initScript: makeInitScript(items, { vibe: "fun", skin: "off", theme: "light" }),
    });
    const banner = page.getByTestId("dropped-queued-banner");
    await banner.waitFor({ timeout: 8000 });

    const m1 = await measureItem(page, "m1");
    assert.equal(m1.heading, "2 unsent queued messages (chats closed)");
    assert.doesNotMatch(m1.heading, /roster|agent/i);
    assert.ok(m1.sw <= m1.vw, `no horizontal overflow: ${m1.sw} > ${m1.vw}`);
    assert.ok(m1.textRight <= m1.actionsLeft + 1, `desktop keeps message beside buttons (${m1.textRight} <= ${m1.actionsLeft})`);
    assert.ok(m1.textW >= m1.itemW * 0.65, `desktop text keeps majority of width (${m1.textW} / ${m1.itemW})`);

    await page.getByTestId("dismiss-dropped-queued-m1").click();
    await page.getByTestId("dropped-queued-item-m1").waitFor({ state: "detached", timeout: 3000 });
    const after = await measureItem(page, "m2");
    assert.equal(after.heading, "1 unsent queued message (chat closed)");
  });
});

test("dropped-queued banner in narrow desktop Shell V2 notices popover stacks full width", { skip }, async (t) => {
  const items = [
    { id: "m1", agentId: "gone-1", text: LONG_MSG, createdAt: 1, droppedAt: 2 },
    { id: "m2", agentId: "gone-2", text: SECOND_MSG, createdAt: 1, droppedAt: 3 },
  ];
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [["**/api/teams", (r) => r.fulfill({ json: TEAMS_REGISTRY })]],
      url: baseUrl + "/?demo=1&calm=1&team=vibesquad",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: makeInitScript(items, { vibe: "boring", skin: "final-mock", theme: "light" }),
    });
    await page.getByTestId("shell-v2-notices").click();
    await page.getByTestId("shell-v2-notices-panel").waitFor({ timeout: 8000 });
    const banner = page.getByTestId("dropped-queued-banner");
    await banner.waitFor({ timeout: 8000 });

    const m1 = await measureItem(page, "m1");
    const m2 = await measureItem(page, "m2");
    assert.equal(m1.heading, "2 unsent queued messages (chats closed)");
    assert.doesNotMatch(m1.heading, /roster|agent/i);
    assert.ok(m1.actionsBottom <= m1.textTop + 1, `narrow notice popover stacks buttons above text (${m1.actionsBottom} <= ${m1.textTop})`);
    assert.ok(m1.textW >= m1.itemW - 1, `narrow notice popover text spans full width (${m1.textW} >= ${m1.itemW})`);
    assert.ok(m2.actionsBottom <= m2.textTop + 1);
    assert.ok(m2.textW >= m2.itemW - 1);

    await page.getByTestId("dismiss-dropped-queued-m1").click();
    await page.getByTestId("dropped-queued-item-m1").waitFor({ state: "detached", timeout: 3000 });
    const after = await measureItem(page, "m2");
    assert.equal(after.heading, "1 unsent queued message (chat closed)");
  });
});

for (const vp of [
  { width: 320, height: 740, theme: "light", label: "320-light", narrow: true },
  { width: 390, height: 844, theme: "light", label: "390-light", narrow: true },
  { width: 390, height: 844, theme: "dark", label: "390-dark", narrow: true },
  { width: 720, height: 600, theme: "light", label: "720-light", narrow: false },
]) {
  test(`dropped-queued banner built CSS at ${vp.label}`, { skip }, async (t) => {
    const items = [{ id: "m1", agentId: "gone-1", text: LONG_MSG, createdAt: 1, droppedAt: 2 }];
    await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: null, workTimeoutMs: 60_000 }, async ({ openPage }) => {
      const { page } = await openPage({
        contextOptions: { viewport: { width: vp.width, height: vp.height } },
      });
      const css = readBuiltCss();
      await page.setContent(`<!doctype html>
      <html data-vibe="fun" data-theme="${vp.theme}">
        <head><meta charset="utf-8"><style>${css}</style></head>
        <body style="margin:0;padding:0;background:var(--bg)">${renderBannerMarkup(items)}</body>
      </html>`);

      const m = await measureItem(page, "m1");
      assert.equal(m.heading, "1 unsent queued message (chat closed)");
      assert.doesNotMatch(m.heading, /roster|agent/i);
      assert.ok(m.sw <= m.vw, `no horizontal overflow: ${m.sw} > ${m.vw}`);
      assert.ok(m.copyW > 0 && m.dismissW > 0, "Copy and dismiss buttons remain visible");
      if (vp.narrow) {
        assert.ok(m.actionsBottom <= m.textTop + 1, `phone stacks buttons above message text (${m.actionsBottom} <= ${m.textTop})`);
        assert.ok(m.textW >= m.itemW - 1, `phone text spans full item width (${m.textW} >= ${m.itemW})`);
      } else {
        assert.ok(m.textRight <= m.actionsLeft + 1, `desktop keeps message beside buttons (${m.textRight} <= ${m.actionsLeft})`);
        assert.ok(m.textW >= m.itemW * 0.65, `desktop text keeps majority of width (${m.textW} / ${m.itemW})`);
      }
    });
  });
}

for (const viewport of [{ width: 1920, height: 1080 }, { width: 320, height: 844 }]) {
  test(`One Chat at ${viewport.width}px resends to the current coordinator and dismisses without sending`, { skip }, async (t) => {
    const old = { id: "rn-old", provider: "claude", cwd: "/workspace/project", status: "idle", title: "Old Overlord", labels: { team: "vibesquad", lane: "hub", role: "lead" } };
    const current = { ...old, id: "rn-current", title: "Overlord" };
    const teams = [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "hub", name: "Hub", hub: true }] }];
    const sends = [];
    const dismissals = [];
    let reject = true;
    let items = [
      { agentId: old.id, seq: 4, team: "vibesquad", lane: "hub", text: LONG_MSG, ts: 1 },
      { agentId: old.id, seq: 6, team: "vibesquad", lane: "hub", text: SECOND_MSG, ts: 2 },
    ];
    // Start the 60s work budget after browser-slot acquisition so queue waits never consume it (idea-4939).
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        contextOptions: { viewport, ...(viewport.width === 320 ? { isMobile: true, hasTouch: true } : {}) },
        initScript: makeInitScript([]) + `
          localStorage.setItem("vs.shell", "v2");
          localStorage.setItem("vs.firstRunDone", "1");
          window.EventSource = class {
            constructor() {
              window.replaceCoordinator = agents => this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents }) });
              setTimeout(() => {
                this.onopen?.();
                this.onmessage?.({ data: JSON.stringify({ kind: "connected" }) });
                window.replaceCoordinator(${JSON.stringify([old])});
              }, 50);
            }
            close() {}
            addEventListener() {}
          };
        `,
        routeHandlers: [
          ["**/api/teams", route => route.fulfill({ json: { teams, folders: [] } })],
          ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
          ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
          ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
          [/\/runner\/agents\/[^/]+\/timeline\?/, route => route.fulfill({ json: { entries: [], hasOlder: false } })],
          [/\/runner\/undelivered-owner-inputs(?:\?|$)/, route => {
            if (route.request().method() === "GET") {
              const params = new URL(route.request().url()).searchParams;
              return route.fulfill({ json: { items: items.filter(item => item.team === params.get("team") && item.lane === params.get("lane")) } });
            }
            const source = route.request().postDataJSON();
            dismissals.push(source);
            items = items.filter(item => item.seq !== source.seq);
            return route.fulfill({ json: { dismissed: true } });
          }],
          [/\/runner\/agents\/[^/]+\/input$/, route => {
            const request = route.request();
            const body = request.postDataJSON();
            sends.push({ path: new URL(request.url()).pathname, body });
            if (reject) {
              reject = false;
              return route.fulfill({ status: 409, json: { error: "Coordinator changed. Try again." } });
            }
            items = items.filter(item => item.seq !== body.resendOwnerInput.seq);
            return route.fulfill({ status: 202, json: { ok: true, queued: false } });
          }],
        ],
        url: baseUrl + "/?team=vibesquad&focus=1",
      });
      if (viewport.width === 320) {
        const session = await page.context().newCDPSession(page);
        await session.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 20, left: 16, right: 16, bottom: 24 } });
        await page.locator("#shell-v2-phone-tab-chat").click();
      }
      const banner = page.getByTestId("undelivered-owner-messages");
      await banner.waitFor({ timeout: 8000 });
      if (viewport.width === 320) {
        const layout = await banner.evaluate(el => {
          const [first, second] = el.querySelectorAll(".dropped-queued-item");
          const heading = el.querySelector("strong");
          const startsBelowText = row => row.querySelector("pre").getBoundingClientRect().bottom <=
            row.querySelector(".dropped-queued-actions").getBoundingClientRect().top;
          const top = heading.getBoundingClientRect().top;
          el.scrollTop = 30;
          const sticky = el.scrollTop > 0 && Math.abs(heading.getBoundingClientRect().top - top) < 10;
          el.scrollTop = 0;
          return {
            divider: getComputedStyle(second).borderTopWidth,
            textFirst: startsBelowText(first) && startsBelowText(second),
            sticky,
          };
        });
        assert.deepEqual(layout, { divider: "1px", textFirst: true, sticky: true });
      }
      assert.equal(await banner.locator("strong").textContent(), "2 messages not delivered — resend?");
      assert.equal(sends.length, 0);
      await page.evaluate(agent => window.replaceCoordinator([agent]), current);
      if (viewport.width === 1920) {
        await page.locator('[data-testid="shell-v2-right-chat-to"][data-target-id="rn-current"]').waitFor({ state: "attached", timeout: 8000 });
      } else {
        await page.locator(".phone-chat .drawer .composer textarea").waitFor({ timeout: 8000 });
      }

      const resend = banner.getByTestId("resend-owner-rn-old-4");
      await resend.click();
      const inlineError = banner.getByText("Coordinator changed. Try again.");
      await inlineError.waitFor();
      const errorRow = await inlineError.evaluate(el => {
        const row = el.closest(".dropped-queued-item");
        const actions = row.querySelector(".dropped-queued-actions");
        return {
          top: el.getBoundingClientRect().top,
          actionBottom: actions.getBoundingClientRect().bottom,
          width: el.getBoundingClientRect().width,
          rowWidth: row.clientWidth,
        };
      });
      assert.ok(errorRow.top >= errorRow.actionBottom && errorRow.width >= errorRow.rowWidth - 1,
        `the inline error fills its own row (${JSON.stringify(errorRow)})`);
      assert.ok(await resend.evaluate(el => Number(getComputedStyle(el).fontWeight) >
        Number(getComputedStyle(el.nextElementSibling).fontWeight)), "Resend has stronger weight");
      assert.equal(await resend.isEnabled(), true);
      await resend.click();
      await resend.waitFor({ state: "detached" });
      assert.equal(await banner.locator("strong").textContent(), "Not delivered — resend?");
      assert.deepEqual(sends.map(({ path, body }) => ({ path, text: body.text, source: body.resendOwnerInput })), [
        { path: "/__vibesquad/runner/agents/rn-current/input", text: LONG_MSG, source: { agentId: old.id, seq: 4 } },
        { path: "/__vibesquad/runner/agents/rn-current/input", text: LONG_MSG, source: { agentId: old.id, seq: 4 } },
      ]);
      assert.equal(await banner.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= document.documentElement.clientWidth + 1 && el.scrollWidth <= el.clientWidth + 1;
      }), true, "banner and actions fit the viewport");
      const dismiss = banner.getByTestId("dismiss-owner-rn-old-6");
      if (viewport.width === 320) {
        assert.equal(await dismiss.evaluate(el => {
          const rect = el.getBoundingClientRect();
          return rect.left >= 16 && rect.right <= document.documentElement.clientWidth - 16 && rect.height >= 44;
        }), true, "phone action respects the simulated safe area and tap target");
      }
      await dismiss.click();
      await banner.waitFor({ state: "detached" });
      assert.deepEqual(dismissals, [{ agentId: old.id, seq: 6 }]);
      assert.equal(sends.length, 2);
      await page.reload();
      if (viewport.width === 320) await page.locator("#shell-v2-phone-tab-chat").click();
      await page.waitForFunction(() => !!document.querySelector(".composer textarea"));
      assert.equal(await banner.count(), 0);
    });
  });
}
