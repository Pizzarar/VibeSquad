import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { PROMISE_VIEW_KEY_V2 } from "../src/timelinePromiseLogic.ts";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const project = "harborworks";
const team = { id: project, name: "HarborWorks", lanes: [{ id: "dock", name: "Dock" }] };
const promises = ["Fog Horn", "Anchor Winch", "Dry Dock"].map((title, i) => ({
  id: `prop-${i}`,
  title,
  detail: "Inspect the dock equipment and confirm it can operate through the winter storms.",
  order: i,
  updatedAt: new Date().toISOString(),
  groups: [],
  parts: [
    { id: `part-${i}-a`, title: "Main equipment inspection", pieces: [{ id: "a", text: "Inspect motor", done: false }], ready: false, working: [] },
    { id: `part-${i}-b`, title: "Weather shutdown controls", pieces: [{ id: "b", text: "Test switch", done: false }], ready: false, working: [] },
  ],
}));
const scheduler = {
  ok: true,
  projects: { [project]: { waveNumber: 1 } },
  work: [],
  promises: promises.map(({ id, title }) => ({
    proposalId: id, project, lane: "dock", title, state: "awaiting-start", workIds: [],
  })),
  laneNext: {
    [`${project}/dock`]: [{ id: "next-beacon", status: "todo", goal: "Check the signal mirror", feature: "Beacon" }],
  },
};

const routeHandlers = [
  ["**/__vibesquad/**", (route) => route.fulfill({ json: {} })],
  ["**/api/teams", (route) => route.fulfill({ json: { teams: [team], folders: [] } })],
  ["**/__vibesquad/first-run/status", (route) => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
  ["**/__vibesquad/health", (route) => route.fulfill({ json: { ok: true, localAccess: "owner", allowedTeams: [project] } })],
  ["**/__vibesquad/runner/status", (route) => route.fulfill({ json: { enabled: true } })],
  [/\/__vibesquad\/scheduler\/status(?:\?|$)/, (route) => route.fulfill({ json: scheduler })],
  [/\/__vibesquad\/timeline-promises(?:\?|$)/, (route) => route.fulfill({ json: { promises } })],
];

test("Floor quiet day: Approved content fits and stays reachable in short windows", { skip }, async (t) => {
  // withBrowserSession starts workTimeoutMs after slot acquisition so queue waits never consume the test budget (idea-4522).
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    for (const viewport of [{ width: 390, height: 450 }, { width: 844, height: 390 }, { width: 320, height: 450 }]) {
      await t.test(`${viewport.width}x${viewport.height}`, async (t) => {
        const phone = viewport.width < 600;
        const narrow = viewport.width === 320;
        const { page, context } = await openPage({
          contextOptions: { viewport, colorScheme: "dark", isMobile: phone, hasTouch: phone },
          initScript: `
            localStorage.setItem("vs.vibePicked", "1");
            localStorage.setItem("vs.shell", "v2");
            localStorage.setItem("vs.firstRunDone", "1");
            localStorage.setItem("vs.skin", "final-mock");
            localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "floor");
            window.EventSource = class {
              constructor() {
                setTimeout(() => {
                  this.onopen?.();
                  this.onmessage?.({ data: JSON.stringify({ kind: "connected" }) });
                  this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: [] }) });
                }, 0);
              }
              close() {}
            };
          `,
          routeHandlers,
          url: `${baseUrl}/?team=${project}${phone ? "" : "&agent=station%3Atimeline"}${narrow ? "&focus=needs-you" : ""}`,
        });
        try {
          if (narrow) {
            const cdp = await context.newCDPSession(page);
            await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { left: 12, right: 12, bottom: 20 } });
            await cdp.detach();
          }
          if (phone) await page.getByRole("tab", { name: "Timeline", exact: true }).click();
          await page.getByTestId("floor-page-classic").click();
          const band = page.getByTestId("floor-approved");
          const cards = band.locator(".floor-approved-card");
          await cards.last().locator(".floor-approved-detail").waitFor({ state: "attached", timeout: 10_000 });
          assert.equal(await cards.count(), promises.length);
          await page.evaluate(() => document.fonts.ready);
          const measurements = await band.evaluate((band) => {
            const bandBox = band.getBoundingClientRect();
            const cards = [...band.querySelectorAll(".floor-approved-card")];
            return cards.map((card, i) => {
              const box = card.getBoundingClientRect();
              const content = [...card.children].map((child) => child.getBoundingClientRect());
              const footer = card.querySelector(".floor-approved-meta").getBoundingClientRect();
              const previous = cards.slice(0, i).map((card) => card.getBoundingClientRect());
              return {
                height: box.height,
                contentHeight: content.at(-1).bottom - content[0].top,
                footerHeight: footer.height,
                footerSpill: Math.max(0, footer.bottom - box.bottom, box.top - footer.top, footer.right - box.right, box.left - footer.left),
                bandSpill: Math.max(0, box.bottom - bandBox.bottom, box.right - bandBox.right),
                overlaps: previous.some((other) => (
                  other.bottom > box.top && other.top < box.bottom && other.right > box.left && other.left < box.right
                )),
              };
            });
          });
          t.diagnostic(JSON.stringify(measurements));
          for (const [i, { height, contentHeight, footerHeight, footerSpill, bandSpill, overlaps }] of measurements.entries()) {
            const label = `card ${i + 1}`;
            assert.equal(footerSpill, 0, `${label}: footer spills outside the card`);
            assert.ok(footerHeight > 0 && height >= contentHeight && height >= footerHeight, `${label}: card fits its content`);
            assert.equal(bandSpill, 0, `${label}: card stays inside the Approved band`);
            assert.equal(overlaps, false, `${label}: card does not overlap its neighbors`);
          }
          const lastFooter = cards.last().locator(".floor-approved-meta .floor-wait-tag");
          await lastFooter.scrollIntoViewIfNeeded();
          assert.equal(await lastFooter.evaluate((tag) => {
            const rect = tag.getBoundingClientRect();
            return tag.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
          }), true, "the final footer can be scrolled into view without clipping");
          await lastFooter.click();
          await page.getByTestId("floor-inspector").waitFor({ state: "visible" });
        } finally {
          await context.close();
        }
      });
    }
  });
});
