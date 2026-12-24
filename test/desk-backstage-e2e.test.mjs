import test from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const agents = [
  { id: "rn-overlord", title: "Overlord", lane: "hub", role: "lead" },
  { id: "rn-feature-lead", title: "Feature Lead", lane: "feature", role: "lead" },
  { id: "rn-feature-buddy", title: "Buddy", lane: "feature", role: "brainstorm" },
].map(({ id, title, lane, role }) => ({
  id, title, status: "idle", cwd: "/workspace/project", provider: "codex",
  labels: { team: "project", lane, role },
}));
const teams = [{ id: "project", name: "Project", lanes: [
  { id: "hub", name: "Hub", hub: true },
  { id: "feature", name: "Feature" },
] }];

function fixture() {
  const events = [];
  const add = (type, fields) => events.push({ type, seq: events.length, ts: 1700000000000 + events.length, ...fields });
  const turn = (stamp, prompt, reply, work) => {
    add("input", { text: prompt, ...stamp });
    work?.();
    add("output", { text: reply });
    add("turn_done");
  };
  turn({ owner: true }, "Owner opening prompt", "Opening reply");
  for (const n of [1, 2, 3]) {
    turn({ senderId: `rn-lane-${n}` }, `Lane report ${n}`, `Report reply ${n}`, n === 2 ? () => {
      add("tool", { phase: "call", id: "log", name: "Bash", input: { command: "vs log decision 'Routine bookkeeping'" } });
      add("tool", { phase: "result", id: "log" });
    } : undefined);
  }
  turn({}, "Legacy owner prompt", "Legacy owner reply");
  turn({ origin: "bg-wake" }, "Background wake", "Background reply");
  turn({ senderId: "rn-lane-4" }, "Promise source", "Promise reply\n```vs:promise\nprop-a300000a\n```");
  turn({ senderId: "rn-lane-4" }, "Looks-done source", "Looks-done reply\n```\nvs:looks-done\n```");
  for (const type of ["needs-you", "needs_you", "decision"]) {
    turn({ senderId: "rn-lane-4" }, `Structured source ${type}`, `Structured reply ${type}`, () => {
      add("thought", { text: type, entryType: type });
    });
  }
  turn({ senderId: "rn-lane-4" }, "Decision source", "Review needed\n```vs:decision\nsummary: Approve the change?\ndo: Approve\n```");
  const entries = () => toTimeline(events).map(entry => {
    const type = events[entry.seqStart].entryType;
    return type ? { ...entry, item: { type } } : entry;
  });
  return { entries, turn };
}

const pw = resolvePlaywright();
const exe = findBrowser();
for (const theme of ["dark", "light"]) {
  test(`Backstage in Normal mode at 1920 × 1080 (${theme})`, async (t) => {
    const unavailable = browserSkipReason({ pw, exe });
    if (unavailable) return t.skip(unavailable);
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 240_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
      const { entries, turn } = fixture();
      const { page } = await openPage({
        url: null,
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: theme },
        initScript: `
          localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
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
          [/\/runner\/agents\/[^/]+\/timeline\?/, (route) => route.fulfill({ json: { entries: entries(), hasOlder: false } })],
        ],
      });
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const timeline = page.locator(".timeline");
      await page.goto(`${baseUrl}/?team=project&agent=rn-overlord`);
      const strip = timeline.getByRole("button", { name: /3 backstage check-ins handled/ });
      await strip.waitFor();
      assert.equal(await page.locator('html[data-vibe="boring"]').getAttribute("data-theme"), theme);
      assert.equal(await strip.count(), 1);
      assert.equal(await strip.evaluate((button) => button.scrollWidth <= button.clientWidth), true);
      assert.equal(await strip.getAttribute("aria-expanded"), "false");
      assert.equal(await timeline.getByRole("button", { name: /1 backstage check-in handled/ }).count(), 1);
      for (const text of [
        "Owner opening prompt", "Opening reply", "Legacy owner reply", "Decision source", "Review needed",
        "Promise reply", "Looks-done reply", "Structured reply needs-you", "Structured reply needs_you",
        "Structured reply decision",
      ]) {
        assert.equal(await timeline.getByText(text).isVisible(), true, text);
      }
      await page.getByTestId("decision-card-inline").or(page.getByTestId("decision-card-pin"))
        .getByText("Approve the change?").waitFor();
      assert.equal(await timeline.getByText("Report reply 2", { exact: true }).count(), 0);
      const shots = join(homedir(), ".cache", "vs-test-tmp", "desk-backstage");
      await mkdir(shots, { recursive: true });
      await strip.scrollIntoViewIfNeeded();
      await page.mouse.move(0, 0);
      await page.screenshot({ path: join(shots, `${theme}-collapsed.png`) });
      await strip.click();
      assert.equal(await strip.getAttribute("aria-expanded"), "true");
      assert.equal(await timeline.getByText("Report reply 2", { exact: true }).isVisible(), true);
      assert.equal(await timeline.locator(".tl-backstage-item").count(), 7);
      assert.equal(await timeline.locator(".tl-backstage-item-last").getByText("Report reply 3").isVisible(), true);
      assert.match(await timeline.innerText(), /Owner opening prompt[\s\S]*Lane report 1[\s\S]*Lane report 3[\s\S]*Legacy owner prompt/);
      await page.screenshot({ path: join(shots, `${theme}-expanded.png`) });
      await strip.press("Space");
      assert.equal(await timeline.getByText("Report reply 2", { exact: true }).count(), 0);
      await strip.press("Enter");
      assert.equal(await strip.getAttribute("aria-expanded"), "true");

      turn({ senderId: "rn-lane-5" }, "Live report", "Live reply");
      await page.evaluate(() => window.emitRunner({ kind: "timeline", agentId: "rn-overlord" }));
      const singleStrips = timeline.getByRole("button", { name: /1 backstage check-in handled/ });
      await singleStrips.nth(1).waitFor();
      assert.equal(await singleStrips.count(), 2);
      assert.match(await timeline.innerText(), /1 backstage check-in handled[\s\S]*Review needed[\s\S]*1 backstage check-in handled/);
      assert.equal(await timeline.getByText("Live reply", { exact: true }).count(), 0);
      await page.getByTestId("decision-card-inline").or(page.getByTestId("decision-card-pin"))
        .getByText("Approve the change?").waitFor();
      await singleStrips.nth(1).click();
      assert.equal(await timeline.getByText("Live reply", { exact: true }).isVisible(), true);
      assert.equal(await singleStrips.nth(0).getAttribute("aria-expanded"), "false");
      const liveBoundary = timeline.locator(".tl-backstage-item-last").filter({ hasText: "Live reply" });
      await liveBoundary.evaluate((row) => row.scrollIntoView({ block: "end" }));
      await page.mouse.move(0, 0);
      await page.screenshot({ path: join(shots, `${theme}-split-boundary.png`) });

      await page.goto(`${baseUrl}/?team=project&agent=rn-feature-buddy`);
      await strip.waitFor();
      assert.equal(await strip.getAttribute("aria-expanded"), "false");
      assert.equal(await timeline.getByText("Report reply 2", { exact: true }).count(), 0);
      await strip.click();
      assert.equal(await timeline.getByText("Report reply 2", { exact: true }).isVisible(), true);

      await page.goto(`${baseUrl}/?team=project&agent=rn-feature-lead`);
      await timeline.getByText("Live reply", { exact: true }).waitFor();
      assert.equal(await timeline.locator(".tl-backstage").count(), 0);
      assert.equal(await timeline.getByText("Report reply 2", { exact: true }).isVisible(), true);
      assert.deepEqual(errors, []);
    });
  });
}
