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
  "Could not deliver queued message after closing while checking /home/brimblebean/.vibesquad/worktrees/VibeSquad/solid-w39-dropped-banner/very-long-unbroken-segment-name-for-wrapping-check/docs/lanes/solid/artifacts/dropped-queued-message-report.md — please copy and resend once the replacement is online.";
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
          <pre class="dropped-queued-text">${esc(item.text)}</pre>
        </div>`,
    )
    .join("");
  return `
    <div class="dropped-queued-banner warning-banner" data-testid="dropped-queued-banner" role="alert">
      <div class="dropped-queued-inner">
        <strong>${esc(heading)}</strong>
        <div class="dropped-queued-list">${rows}</div>
      </div>
    </div>`;
}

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

test("dropped-queued banner classic app 720px: plain copy, side-by-side layout, and dismiss updates count", { skip, timeout: 120_000 }, async (t) => {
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
    await page.waitForTimeout(100);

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

test("dropped-queued banner in narrow desktop Shell V2 notices popover stacks full width", { skip, timeout: 120_000 }, async (t) => {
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
    await page.waitForTimeout(100);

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
  test(`dropped-queued banner built CSS at ${vp.label}`, { skip, timeout: 60_000 }, async (t) => {
    const css = readBuiltCss();
    const items = [{ id: "m1", agentId: "gone-1", text: LONG_MSG, createdAt: 1, droppedAt: 2 }];
    const browser = await pw.chromium.launch({ executablePath: exe, headless: true });
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
    const page = await context.newPage();
    await page.setContent(`<!doctype html>
      <html data-vibe="fun" data-theme="${vp.theme}">
        <head><meta charset="utf-8"><style>${css}</style></head>
        <body style="margin:0;padding:0;background:var(--bg)">${renderBannerMarkup(items)}</body>
      </html>`);
    await page.waitForTimeout(50);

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
}
