import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: true });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const SHOTS_DIR = process.env.W24_SHOTS_DIR || "/home/brimblebean/.vibesquad/scratch/VibeSquad/w24-queue-reasons";

const now = new Date().toISOString();
const mkAgent = (id, title, team, lane, role, extra = {}) => ({
  id,
  title,
  provider: "claude",
  status: "idle",
  labels: { team, lane, role },
  cwd: `/projects/${team}`,
  createdAt: now,
  updatedAt: now,
  pendingPermissions: [],
  requiresAttention: false,
  ...extra,
});

const project = (id, name, lane, laneName) => ({
  id,
  name,
  color: "#2d7562",
  paths: [name],
  lanes: [{ id, name: `${name} desk`, hub: true }, { id: lane, name: laneName }],
});

const teams = {
  teams: [
    project("garden", "Garden", "catalog", "Seed Catalog"),
    project("orchard", "Orchard", "pears", "Pear Trees"),
  ],
};

function makeRoutes(agents, { onInput } = {}) {
  return async (ctx) => {
    await ctx.route("**/api/teams", (route) => route.fulfill({ json: teams }));
    await ctx.route("**/__vibesquad/**", (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/health")) return route.fulfill({ json: { ok: true, localAccess: "owner" } });
      if (path.endsWith("/first-run/status")) return route.fulfill({ status: 404 });
      if (path.endsWith("/runner/status")) return route.fulfill({ json: { enabled: true, lanes: [] } });
      if (path.endsWith("/runner/events")) {
        return route.fulfill({
          contentType: "text/event-stream",
          body: `retry: 60000\ndata: ${JSON.stringify({ kind: "roster", agents })}\n\n`,
        });
      }
      if (/\/runner\/agents\/[^/]+\/input$/.test(path)) {
        if (onInput) onInput(route.request().postDataJSON());
        return route.fulfill({ json: { ok: true } });
      }
      if (path.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
      if (path.endsWith("/inbox")) return route.fulfill({ json: { cards: [] } });
      if (path.endsWith("/log")) return route.fulfill({ json: [] });
      if (path.endsWith("/decisions")) return route.fulfill({ json: { items: [] } });
      if (path.endsWith("/scheduler/status")) return route.fulfill({ json: { work: [], projects: {} } });
      if (path.endsWith("/proposals/find")) return route.fulfill({ json: { ok: true, items: [] } });
      return route.fulfill({ json: {} });
    });
  };
}

test("idea-3291: CommandPalette Jump to project leaves open lane chat and shows project view in Normal mode", async (t) => {
  assert.ok(!skip, skip);
  const roster = [
    mkAgent("rn-garden-ovl", "Garden Overlord", "garden", "garden", "lead"),
    mkAgent("rn-catalog-buddy", "Catalog Buddy", "garden", "catalog", "brainstorm"),
    mkAgent("rn-orchard-ovl", "Orchard Overlord", "orchard", "orchard", "lead"),
    mkAgent("rn-pears-buddy", "Pears Buddy", "orchard", "pears", "brainstorm"),
  ];
  mkdirSync(SHOTS_DIR, { recursive: true });
  await withBrowserSession(
    { signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist },
    async ({ openPage, baseUrl }) => {
      for (const theme of ["dark", "light"]) {
        const { page, context } = await openPage({
          url: `${baseUrl}/?team=garden&agent=rn-catalog-buddy`,
          defaultTimeout: 10_000,
          contextOptions: { viewport: { width: 1440, height: 900 } },
          initScript: `
            localStorage.setItem("vs.skin", "off");
            localStorage.setItem("vs.vibePicked", "1");
            localStorage.setItem("vs.shell", "v2");
            localStorage.setItem("vs.firstRunDone", "1");
            localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": ${JSON.stringify(theme)} }));
          `,
          routes: makeRoutes(roster),
        });
        await page.locator(".shell-v2-center footer.composer textarea").first().waitFor();
        // Open CommandPalette, bind Orchard via Tab, then click "Jump to project"
        await page.keyboard.press("Control+k");
        const palette = page.getByRole("dialog", { name: "Command palette" });
        const input = palette.getByTestId("command-palette-input");
        await input.fill("Orchard");
        await palette.getByTestId("command-palette-item").filter({ hasText: "Orchard" }).first().waitFor();
        await input.press("Tab");
        const jumpBtn = palette.getByRole("button", { name: /Jump to project/ });
        await jumpBtn.waitFor();
        await jumpBtn.click();
        await palette.waitFor({ state: "hidden" });

        // URL must point at orchard with no agent param, and the open lane chat must be gone.
        await page.waitForFunction(() => {
          const p = new URLSearchParams(location.search);
          return p.get("team") === "orchard" && !p.get("agent");
        }, { timeout: 5000 });
        await page.locator(".shell-v2-center footer.composer textarea").waitFor({ state: "hidden", timeout: 5000 });
        if (process.env.W24_SAVE_SHOTS === "1") {
          await page.screenshot({ path: join(SHOTS_DIR, `palette-jump-project-1440-${theme}.png`), animations: "disabled" });
        }
        await context.close();
      }
    },
  );
});

test("idea-3072: One Chat queued wait banner at 1440/1024/390 dark+light (touch targets, live region, unknown fallback, restart disabled)", async (t) => {
  assert.ok(!skip, skip);
  mkdirSync(SHOTS_DIR, { recursive: true });
  const viewports = [
    { width: 1440, height: 900 },
    { width: 1024, height: 768 },
    { width: 390, height: 844 },
  ];

  await withBrowserSession(
    { signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist },
    async ({ openPage, baseUrl }) => {
      for (const theme of ["dark", "light"]) {
        for (const vp of viewports) {
          const roster = [
            mkAgent("rn-garden-ovl", "Garden Overlord", "garden", "garden", "lead", {
              status: "running",
              openToolName: "Bash",
            }),
          ];
          const { page, context } = await openPage({
            url: `${baseUrl}/?team=garden${vp.width === 390 ? "&agent=rn-garden-ovl" : ""}`,
            defaultTimeout: 10_000,
            contextOptions: { viewport: vp },
            initScript: `
              localStorage.setItem("vs.skin", "off");
              localStorage.setItem("vs.vibePicked", "1");
              localStorage.setItem("vs.shell", "v2");
              localStorage.setItem("vs.firstRunDone", "1");
              localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": ${JSON.stringify(theme)} }));
              localStorage.setItem("vs.composer-queue", JSON.stringify({
                "rn-garden-ovl": [{ id: "q-1", text: "Please check the mobile layout next", createdAt: ${Date.now()} }]
              }));
            `,
            routes: makeRoutes(roster),
          });
          const banner = page.getByTestId("composer-queued-banner").first();
          await banner.waitFor();
          const waitMeta = page.getByTestId("composer-queue-wait").first();
          await waitMeta.waitFor();

          // Live region must announce wait details politely without duplicating role=status inside the banner.
          assert.equal(await waitMeta.getAttribute("role"), "status");
          assert.equal(await waitMeta.getAttribute("aria-live"), "polite");
          assert.equal(await banner.locator('[role="status"]').count(), 1);

          // Check no overlap between Send this now button, cancel button, and meta text, and aria-describedby resolves.
          const metrics = await page.evaluate(() => {
            const b = document.querySelector('[data-testid="composer-queued-banner"]');
            const sendBtn = b.querySelector('[data-testid="composer-send-now-btn"]');
            const cancelBtn = b.querySelector('[data-testid="composer-queued-cancel-btn"]');
            const meta = b.querySelector('[data-testid="composer-queue-wait"]');
            const steer = b.querySelector('[data-testid="composer-queue-steer"]');
            const descId = sendBtn.getAttribute("aria-describedby");
            const descEl = descId ? document.getElementById(descId) : null;
            const r = (el) => el.getBoundingClientRect().toJSON();
            const overlap = (a, c) => !(a.right <= c.left + 1 || c.right <= a.left + 1 || a.bottom <= c.top + 1 || c.bottom <= a.top + 1);
            return {
              banner: r(b),
              sendBtn: r(sendBtn),
              cancelBtn: r(cancelBtn),
              meta: r(meta),
              descId,
              descMatchesSteer: Boolean(descEl && descEl === steer),
              dupIdCount: descId ? document.querySelectorAll(`[id="${CSS.escape(descId)}"]`).length : 0,
              sendCancelOverlap: overlap(r(sendBtn), r(cancelBtn)),
              sendMetaOverlap: overlap(r(sendBtn), r(meta)),
              cancelMetaOverlap: overlap(r(cancelBtn), r(meta)),
              overflowX: b.scrollWidth > b.clientWidth + 1,
            };
          });
          assert.ok(metrics.descId, `Send this now missing aria-describedby at ${vp.width} ${theme}`);
          assert.equal(metrics.descMatchesSteer, true, `aria-describedby must resolve to steer span at ${vp.width} ${theme}`);
          assert.equal(metrics.dupIdCount, 1, `aria-describedby target id must be unique at ${vp.width} ${theme}`);
          assert.equal(metrics.sendCancelOverlap, false, `send/cancel overlap at ${vp.width} ${theme}`);
          assert.equal(metrics.sendMetaOverlap, false, `send/meta overlap at ${vp.width} ${theme}`);
          assert.equal(metrics.cancelMetaOverlap, false, `cancel/meta overlap at ${vp.width} ${theme}`);
          assert.equal(metrics.overflowX, false, `banner overflow at ${vp.width} ${theme}`);
          if (vp.width === 390) {
            assert.ok(metrics.sendBtn.height >= 44, `Send this now height ${metrics.sendBtn.height} < 44px at 390 ${theme}`);
            assert.ok(metrics.cancelBtn.height >= 44 && metrics.cancelBtn.width >= 44, `Cancel ${metrics.cancelBtn.width}x${metrics.cancelBtn.height} < 44px at 390 ${theme}`);
          }
          if (process.env.W24_SAVE_SHOTS === "1") {
            await page.screenshot({ path: join(SHOTS_DIR, `queue-wait-${vp.width}-${theme}.png`), animations: "disabled" });
          }
          await context.close();
        }
      }

      // Restarting state: Send this now must be disabled, muted (>= 4.5:1 contrast), cursor not-allowed, and steer copy says unavailable.
      const restartViewports = [
        { width: 1440, height: 900 },
        { width: 390, height: 844 },
      ];
      for (const theme of ["dark", "light"]) {
        for (const vp of restartViewports) {
          const roster = [
            mkAgent("rn-garden-ovl", "Garden Overlord", "garden", "garden", "lead", {
              status: "initializing",
            }),
          ];
          const { page, context } = await openPage({
            url: `${baseUrl}/?team=garden${vp.width === 390 ? "&agent=rn-garden-ovl" : ""}`,
            defaultTimeout: 10_000,
            contextOptions: { viewport: vp },
            initScript: `
              localStorage.setItem("vs.skin", "off");
              localStorage.setItem("vs.vibePicked", "1");
              localStorage.setItem("vs.shell", "v2");
              localStorage.setItem("vs.firstRunDone", "1");
              localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": ${JSON.stringify(theme)} }));
              localStorage.setItem("vs.composer-queue", JSON.stringify({
                "rn-garden-ovl": [{ id: "q-r", text: "Wait for restart", createdAt: ${Date.now()} }]
              }));
            `,
            routes: makeRoutes(roster),
          });
          const banner = page.getByTestId("composer-queued-banner").first();
          await banner.waitFor();
          const sendBtn = page.getByTestId("composer-send-now-btn").first();
          assert.equal(await sendBtn.isDisabled(), true, "Send this now must be disabled while restarting");
          assert.match(await page.getByTestId("composer-queue-steer").first().innerText(), /unavailable/i);

          const styleCheck = await page.evaluate(() => {
            const btn = document.querySelector('[data-testid="composer-send-now-btn"]');
            const steer = document.querySelector('[data-testid="composer-queue-steer"]');
            const descId = btn.getAttribute("aria-describedby");
            const descEl = descId ? document.getElementById(descId) : null;
            const cs = getComputedStyle(btn);
            const parseRgb = (s) => {
              const m = s.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
              if (!m) return null;
              return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
            };
            const relLum = ({ r, g, b }) => {
              const f = (c) => {
                const v = c / 255;
                return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
              };
              return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
            };
            const fg = parseRgb(cs.color);
            const bg = parseRgb(cs.backgroundColor);
            let contrast = 0;
            if (fg && bg) {
              const l1 = relLum(fg);
              const l2 = relLum(bg);
              contrast = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
            }
            return {
              color: cs.color,
              backgroundColor: cs.backgroundColor,
              borderColor: cs.borderColor,
              cursor: cs.cursor,
              opacity: cs.opacity,
              contrast: Math.round(contrast * 100) / 100,
              descId,
              descMatchesSteer: Boolean(descEl && descEl === steer),
            };
          });
          t.diagnostic(`restarting ${vp.width} ${theme}: fg=${styleCheck.color} bg=${styleCheck.backgroundColor} border=${styleCheck.borderColor} cursor=${styleCheck.cursor} opacity=${styleCheck.opacity} contrast=${styleCheck.contrast}:1`);
          assert.equal(styleCheck.cursor, "not-allowed", `disabled cursor at ${vp.width} ${theme}`);
          assert.ok(styleCheck.contrast >= 4.5, `disabled button contrast ${styleCheck.contrast}:1 < 4.5:1 at ${vp.width} ${theme}`);
          assert.equal(styleCheck.descMatchesSteer, true, `restarting aria-describedby must resolve to steer span at ${vp.width} ${theme}`);

          if (process.env.W24_SAVE_SHOTS === "1") {
            await page.screenshot({ path: join(SHOTS_DIR, `queue-restarting-${vp.width}-${theme}.png`), animations: "disabled" });
          }
          await context.close();
        }
      }
    },
  );
});
