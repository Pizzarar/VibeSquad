import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

// idea-3140: the Promise track column was removed (12-22). Its component tests (live-lane tiles and lines, Exploring rows, footer, arrow keys)
// went with it; the transport readout checks stay, on the Timeline station. Approve from a Coming row: desk-promise-track-removal-browser.
test("S3 transport readouts fit both themes without horizontal clipping (on the Timeline station since the track was removed)", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const project = "vibesquad";
    const work = [
      { workId: "landed", state: "done", nextAction: "Preview port", spend: { usd: 2, tokens: 4000 } },
      { workId: "active", state: "active", nextAction: "Phone layout", spend: { usd: 1.9, tokens: 9600 },
        dispatch: { attempts: [{ profile: "Implement", outcome: "written" }, { profile: "Review", agentId: "reviewer-s3" }] } },
      { workId: "building", state: "active", nextAction: "Build UI", spend: { usd: 0, tokens: 1200 },
        dispatch: { attempts: [{ profile: "Implement", agentId: "builder-s3" }] } },
      { workId: "blocked", state: "blocked", nextAction: "Undo toast", spend: { usd: 1.9, tokens: 9600 },
        deadlineAt: new Date(Date.now() + 193 * 60_000).toISOString() },
      ...Array.from({ length: 10 }, (_, index) => ({ workId: `queued-${index}`, state: "queued", nextAction: `Queued card ${index + 1}` })),
    ].map(item => ({ ...item, project, lane: "vibesquad" }));
    const proposal = { laneId: "vibesquad", authorizationState: "none", proposal: {
      id: "s3-proposal", title: "Auto-rollback guard", status: "open", revision: 1,
      promise: { kind: "deliver", direction: "Check rollback after marking a preview good", spendingLimit: { maxUsd: 3.5 } },
    } };
    for (const colorScheme of ["dark", "light"]) {
      let tokenBoost = 0;
      const { page } = await openPage({
        url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1&agent=station%3Atimeline",
        contextOptions: { viewport: { width: 2560, height: 1369 }, colorScheme },
        initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");',
        defaultTimeout: 5000,
        routeHandlers: [
          ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
          ["**/__vibesquad/scheduler/status", route => {
            const sampledWork = work.map(item => item.workId === "building"
              ? { ...item, spend: { ...item.spend, tokens: item.spend.tokens + tokenBoost } } : item);
            tokenBoost += 9000;
            return route.fulfill({ json: { work: sampledWork, projects: {
              [project]: { waveNumber: 3, kickoffCount: 3, today: { landed: 14, hitsFixed: 2, decided: 4 },
                spendingLimit: { maxUsd: 25 }, agentSpend: [{ agent: "Preview worker", usd: 1.9 }] },
            } } });
          }],
          ["**/__vibesquad/proposals/**", route => {
            const url = new URL(route.request().url());
            return route.fulfill({ json: url.searchParams.has("pending") ? { ok: true, items: [proposal] } : { ok: true, ...proposal } });
          }],
          ["**/__vibesquad/leave?*", route => route.fulfill({ json: { projects: [{ id: project, keepBuilding: true }] } })],
          ["**/__vibesquad/return?*", route => route.fulfill({ json: { projects: [] } })],
        ],
      });
      await page.clock.install();
      await page.reload();
      const header = page.locator(".shell-v2-header");
      await page.getByTestId("shell-v2-timeline").waitFor();
      assert.equal(await page.getByTestId("shell-v2-track").count(), 0, "no Promise track column");
      await page.clock.runFor(30_100);
      await page.waitForFunction(() => document.querySelectorAll(".shell-v2-transport-vu i[data-lit]").length > 0);

      for (const [width, height] of [[1280, 800], [1920, 1080], [2560, 1369]]) {
        await page.setViewportSize({ width, height });
        await header.getByRole("group", { name: "Run metrics" }).waitFor();
        assert.match(await header.locator(".shell-v2-transport-due-value").innerText(), /^Due\s+\d/);
        assert.equal(await header.getByRole("progressbar", { name: "Spend against cap" }).getAttribute("aria-valuetext"), "$5.80 / $25");
        const layout = await page.evaluate(() => {
          const bar = document.querySelector(".shell-v2-transport-bar");
          const metrics = bar.querySelector(".shell-v2-transport-metrics");
          const centers = [...metrics.children].map(node => {
            const rect = node.getBoundingClientRect();
            return rect.y + rect.height / 2;
          });
          return {
            documentFits: document.documentElement.scrollWidth <= innerWidth,
            barHeight: bar.getBoundingClientRect().height,
            controlHeights: [...bar.querySelectorAll("button")].filter(button => button.checkVisibility())
              .map(button => button.getBoundingClientRect().height),
            metricFontSizes: [...metrics.children].map(node => parseFloat(getComputedStyle(node).fontSize)),
            litVuColors: [...bar.querySelectorAll(".shell-v2-transport-vu i[data-lit]")]
              .map(node => getComputedStyle(node).backgroundColor),
            metricsFit: metrics.scrollWidth <= metrics.clientWidth + 1,
            metricCenters: centers,
          };
        });
        assert.ok(layout.documentFits, `${width}px ${colorScheme}: document fits`);
        assert.ok(layout.barHeight >= 44 && layout.barHeight <= 54,
          `${width}px ${colorScheme}: transport is comfortably tall on one row (${layout.barHeight}px)`);
        assert.ok(layout.controlHeights.every(height => height >= 34),
          `${width}px ${colorScheme}: transport click targets are at least 34px`);
        assert.ok(layout.metricFontSizes.every(size => size >= 13),
          `${width}px ${colorScheme}: metric typography is at least 13px`);
        assert.ok(layout.litVuColors.length > 0 && new Set(layout.litVuColors).size >= 2,
          `${width}px ${colorScheme}: live VU uses distinct saturated level colors`);
        assert.ok(layout.metricsFit, `${width}px ${colorScheme}: no horizontal clipping`);
        assert.ok(Math.max(...layout.metricCenters) - Math.min(...layout.metricCenters) <= 1,
          `${width}px ${colorScheme}: spend, rate and due stay aligned`);
      }
      const shots = process.env.VS_TEST_D9_SHOTS;
      if (shots) await header.screenshot({ path: join(shots, `transport-s3-2560-${colorScheme}.png`), animations: "disabled" });
      await page.close();
    }
  });
});

test("Selected card and track row print the same state label for wave-2 work in the all-projects scope", async () => {
  const { cockpitTrack, slotStateLabel } = await import("../src/shellV2Logic.ts");
  const status = { projects: { studio: { waveNumber: 1 } },
    work: [{ workId: "w2", project: "studio", lane: "build", state: "queued", waveNumber: 2 }] };
  const rowLabel = cockpitTrack(status, null, []).slots.find(slot => slot.state !== "proposed" && slot.work.workId === "w2").label;
  assert.equal(slotStateLabel(status, null, "w2"), rowLabel);
  assert.equal(rowLabel, "Queued");
  assert.equal(slotStateLabel(status, "studio", "w2"), "Wave 2", "the project scope still shows the later wave");
  // The Selected-card column is gone (one-needs-you); the row itself expands inline, so there is no second label to drift from the row's.
  const ade = readFileSync(join(import.meta.dirname, "../src/BoringAde.tsx"), "utf8");
  assert.doesNotMatch(ade, /BoringSelectedContextPanel/, "no separate Selected card that could print another label");
});

