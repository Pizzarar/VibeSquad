// idea-3124, idea-3155, idea-3006: browser check for One Chat quiet chat at 1440x900 and 390x844 (dark & light),
// plus non-compact agent-bubble labeling. Viewport-size screenshots saved under the w24-quiet-chat scratch dir.
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { BROWSER_SLOT_WAIT_MS } from "../scripts/ui-overlap/browser-slots.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const SHOTS_DIR = "/home/brimblebean/.vibesquad/scratch/VibeSquad/w24-quiet-chat";

const agents = [
  { id: "rn-overlord", title: "Overlord", lane: "hub", role: "lead" },
  { id: "rn-feature-lead", title: "Feature Lead", lane: "feature", role: "lead" },
].map(({ id, title, lane, role }) => ({
  id, title, status: "idle", cwd: "/workspace/project", provider: "codex",
  labels: { team: "vibesquad", lane, role },
}));
const teams = [{
  id: "vibesquad",
  name: "Project",
  lanes: [
    { id: "hub", name: "Hub", hub: true },
    { id: "feature", name: "Feature" },
  ],
}];

const events = [
  { type: "input", text: "What is the release status?", owner: true },
  { type: "output", text: "Everything is green and ready for review." },
  { type: "turn_done" },
  { type: "status", status: "idle" },
  // Agent turn with tool call + resolved wake reply -> must fold into backstage
  { type: "input", text: "Lane status ping", senderId: "rn-feature-lead" },
  { type: "tool", phase: "call", id: "t-agent", name: "Bash", input: { run_in_background: true } },
  { type: "tool", phase: "result", id: "t-agent" },
  { type: "output", text: "Background check started for lane." },
  { type: "turn_done" },
  { type: "status", status: "idle" },
  { type: "status", status: "running" },
  { type: "wake", toolUseIds: ["t-agent"] },
  { type: "output", text: "Resolved agent wake reply (should fold)." },
  { type: "turn_done" },
  { type: "status", status: "idle" },
  // Explicit owner: false prompt without senderId -> must NOT appear as "You"
  { type: "input", text: "External non-owner check-in", owner: false },
  { type: "output", text: "Non-owner reply (should fold)." },
  { type: "turn_done" },
  { type: "status", status: "idle" },
  // Unresolved wake -> MUST stay visible (fail open)
  { type: "status", status: "running" },
  { type: "wake", toolUseIds: ["t-missing-outside-window"] },
  { type: "output", text: "Unresolved wake reply stays visible." },
  { type: "turn_done" },
  { type: "status", status: "idle" },
  // Final owner turn
  { type: "input", text: "Thanks, keep me posted.", owner: true },
  { type: "output", text: "Will do." },
  { type: "turn_done" },
  { type: "status", status: "idle" },
].map((event, seq) => ({ ...event, seq, ts: 1700000000000 + seq }));

test("One Chat keeps owner & unresolved wake visible, folds agent turns & owner:false traffic (1440 & 390, dark & light)", {
  timeout: 180_000 + BROWSER_SLOT_WAIT_MS,
  skip: browserSkipReason({ pw, exe }),
}, async (t) => {
  await mkdir(SHOTS_DIR, { recursive: true });
  const entries = toTimeline(events);

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    for (const [width, height, label] of [[1440, 900, "desktop-1440"], [390, 844, "phone-390"]]) {
      for (const theme of ["dark", "light"]) {
        await t.test(`${label}-${theme}`, async () => {
          const { page } = await openPage({
            url: null,
            contextOptions: { viewport: { width, height }, colorScheme: theme },
            initScript: `
              localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
              localStorage.setItem("vs.shell", "v2");
              localStorage.setItem("vs.firstRunDone", "1");
              localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme": ${JSON.stringify(theme)}}));
              class FixtureEventSource {
                constructor() {
                  window.emitRunner = event => this.onmessage({ data: JSON.stringify(event) });
                  setTimeout(() => {
                    this.onopen();
                    window.emitRunner({ kind: "roster", agents: ${JSON.stringify(agents)} });
                  }, 0);
                }
                close() {}
              }
              window.EventSource = FixtureEventSource;
            `,
            routeHandlers: [
              ["**/api/teams", (route) => route.fulfill({ json: { teams, folders: [] } })],
              [/\/__vibesquad\/log(?:\?|$)/, (route) => route.fulfill({ json: [] })],
              ["**/__vibesquad/first-run/status", (route) => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
              ["**/__vibesquad/health", (route) => route.fulfill({ json: { ok: true, lanEnabled: false } })],
              ["**/__vibesquad/runner/status", (route) => route.fulfill({ json: { enabled: true } })],
              [/\/runner\/agents\/[^/]+\/timeline\?/, (route) => route.fulfill({ json: { entries, hasOlder: false } })],
            ],
          });

          await page.goto(baseUrl + (width <= 600 ? "/?team=vibesquad" : "/?team=vibesquad&focus=needs-you"));
          const scope = width <= 600
            ? page.getByTestId("phone-cockpit")
            : page.getByRole("region", { name: "Overlord chat" });
          if (width <= 600) {
            await scope.waitFor();
            const chatTab = page.getByRole("tab", { name: /^Chat/ });
            if (await chatTab.count()) await chatTab.first().click();
          }
          await scope.getByText("What is the release status?").waitFor({ timeout: 20_000 });

          // Owner messages visible
          assert.ok(await scope.getByText("Everything is green and ready for review.").isVisible());
          assert.ok(await scope.getByText("Thanks, keep me posted.").isVisible());
          // Unresolved wake reply stays visible
          assert.ok(await scope.getByText("Unresolved wake reply stays visible.").isVisible());
          // Resolved agent wake reply and owner:false reply are folded away
          assert.equal(await scope.getByText("Resolved agent wake reply (should fold).").count(), 0);
          assert.equal(await scope.getByText("Non-owner reply (should fold).").count(), 0);
          // Agent traffic prompts are NOT visible as owner bubbles
          assert.equal(await scope.getByText("Lane status ping").count(), 0);
          assert.equal(await scope.getByText("External non-owner check-in").count(), 0);
          assert.ok(await scope.locator(".tl-backstage-toggle").count() >= 1, "backstage toggle must appear");
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no horizontal overflow");

          await page.screenshot({ path: join(SHOTS_DIR, `${label}-${theme}.png`), fullPage: false });
        });
      }
    }
  });
});
