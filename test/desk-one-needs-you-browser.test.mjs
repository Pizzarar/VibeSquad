import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const agent = { id: "rn-overlord", title: "Overlord", status: "idle", provider: "codex",
  cwd: "/workspace/project", labels: { team: "vibesquad", lane: "hub", role: "lead" } };
const teams = [{ id: "vibesquad", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }] }];
const timestamp = index => new Date(1700000000000 + index * 1000).toISOString();
const longAlt = "Override: one review each on the three disputed slices before the merge window closes tonight";
const chatAsk = "Pick how to land the stalled slices";
const decision = "```vs:decision\nsummary: " + chatAsk + "\ndo: Approve the whole stack\nalt: Re-slice s0 into smaller reviewable pieces\nalt: Hold\n```";
const deskItem = (id, ask) => ({ id, squad: "vibesquad", lane: "hub", ask, ts: Date.now(), source: "log", structured: true,
  kind: "yesno", decides: "What lands tonight", lean: "Ship it", alts: ["Ship it", "Hold"] });
const items = [deskItem("ny-l1-a", "Reviews are split; how do we land s0?"), deskItem("ny-l1-b", "Which channel do we release on?")];
const row = (text, index) => ({ item: { type: "assistant_message", text }, timestamp: new Date(1700000000000 + index * 1000).toISOString(), seqStart: index + 1 });
const entries = [row(decision, 0), ...Array.from({ length: 40 }, (_, i) => row("Chat update " + i + ": the quick brown fox jumps over the lazy dog.", i + 1))];
const stationUrl = "/?team=vibesquad&focus=1&agent=station%3Ausage";

async function open(t, openPage, baseUrl, url, viewport) {
  const { page } = await openPage({
    contextOptions: { viewport },
    initScript: `
      localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.firstRunDone", "1");
      window.EventSource = class { constructor() { window.emitRunner = e => this.onmessage({ data: JSON.stringify(e) });
        setTimeout(() => { this.onopen(); window.emitRunner({ kind: "roster", agents: [${JSON.stringify(agent)}] }); }, 0); } close() {} };
    `,
    routeHandlers: [
      ["**/api/teams", route => route.fulfill({ json: { teams, folders: [] } })],
      [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
      ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
      ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
      ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
      ["**/__vibesquad/decisions", route => route.fulfill({ json: { items } })],
      ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { work: [], projects: {} } })],
      // The Bugs hits section fetches this; unmocked, dist's index.html answers, the fetch fails and the section's height flips mid-measure.
      ["**/__vibesquad/inbox?*", route => route.fulfill({ json: { ok: true, cards: [] } })],
      ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
      [/\/runner\/agents\/[^/]+\/timeline\?/, route => route.fulfill({ json: { entries, hasOlder: false } })],
    ],
    url: baseUrl + url,
  });
  await page.getByRole("separator", { name: "Overlord chat width" }).waitFor();
  return page;
}

const measure = page => page.evaluate(() => {
  const r = sel => document.querySelector(sel)?.getBoundingClientRect();
  const rail = r(".shell-v2-right-stack"), center = r(".shell-v2-cockpit-center"), chat = r("#shell-v2-overlord-chat"), grid = r('[data-testid="shell-v2-cockpit-grid"]');
  return { rail: rail?.width ?? 0, railH: rail?.height ?? 0, center: center?.width ?? 0, chat: chat?.width ?? 0, chatH: chat?.height ?? 0, grid: grid?.width ?? 0,
    needsCol: document.querySelectorAll('[data-testid="shell-v2-needs-column"],[data-testid="shell-v2-selected-column"]').length,
    selected: document.body.innerText.includes("Selected card"), hidden: /hidden by filter|\+\d+ hidden/.test(document.body.innerText), overflow: document.documentElement.scrollWidth > innerWidth };
});

test("one Needs-you: no middle Needs-you or Selected-card column, rail 1/5-1/4, One Chat fills the rail, count equals Decide", { skip: browserSkipReason({ pw, exe }) }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 240_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    for (const [name, url] of [["station", stationUrl], ["build", "/?team=vibesquad&focus=1"]]) {
      for (const [width, height] of [[1440, 900], [3840, 2160]]) {
        await t.test(`${name} ${width}x${height}`, async () => {
          const page = await open(t, openPage, baseUrl, url, { width, height });
          const rail = page.getByTestId("shell-v2-right-stack");
          await rail.getByRole("region", { name: "Needs you" }).waitFor();
          await page.waitForTimeout(300);
          const m = await measure(page);
          assert.equal(m.needsCol, 0, "no Needs-you / Selected-card column");
          assert.equal(m.selected, false, "no Selected card panel");
          assert.equal(m.hidden, false, "no hidden-by-filter chip");
          assert.equal(m.overflow, false);
          const ratio = m.rail / width;
          assert.ok(ratio >= 0.19 && ratio <= 0.26, `rail ratio ${ratio.toFixed(3)} ${JSON.stringify(m)}`);
          assert.ok(m.center > m.rail, `center ${m.center} wider than rail ${m.rail}`);
          assert.ok(m.chatH >= m.railH * 0.6, `One Chat ${m.chatH}px of ${m.railH}px rail`);
          const chatBottom = await page.evaluate(() => document.querySelector("#shell-v2-overlord-chat").getBoundingClientRect().bottom - document.querySelector(".shell-v2-right-stack").getBoundingClientRect().bottom);
          assert.ok(chatBottom >= -2 && chatBottom <= 2, `One Chat bottom is ${chatBottom}px off the rail bottom`);
          // One count: the rail header number is the Decide badge's.
          // The mock session is not the owner, so the project rail has no Decide link here; the rail count must still equal the rows it lists plus the "more elsewhere" line.
          const count = Number(await rail.locator(".shell-v2-right-count").first().innerText());
          const rows = await rail.getByRole("list", { name: "Open decisions" }).locator("> li").count();
          const elsewhere = Number(/^(\d+) more in other lanes\/projects → Decision Desk$/.exec(await rail.getByTestId("needs-you-elsewhere").innerText().catch(() => "0 more in other lanes/projects → Decision Desk"))?.[1]);
          assert.equal(count, rows + elsewhere, `rail count ${count} = ${rows} listed + ${elsewhere} elsewhere`);
          // The cockpit has no station bar, so the Decide badge on screen is the active project tile's (read by aria-current, not by position).
          const activeBadge = page.locator('.shell-v2-project-rail [data-rail-project][aria-current="true"] .shell-v2-rail-badge');
          assert.equal(await activeBadge.count(), 1, "the active project tile carries one Decide badge");
          const badgeText = (await activeBadge.innerText()).trim();
          assert.notEqual(badgeText, "", "the Decide badge is not empty");
          assert.equal(Number(badgeText), count, `Decide badge ${badgeText} equals the rail count ${count}`);
          const labels = await page.evaluate(() => [...document.querySelectorAll('[aria-label^="Decide"]')].map(e => e.getAttribute("aria-label")));
          for (const label of labels) assert.equal(Number(/(\d+)/.exec(label)?.[1]), count, `Decide badge ${label} equals the rail count`);
          assert.equal(await rail.getByText("This project only").count(), 0);
        });
      }
    }
    await t.test("a stored narrow width under the old key does not defeat the default; a stored sub-minimum width clamps to 260", async () => {
      const page = await open(t, openPage, baseUrl, stationUrl, { width: 1920, height: 1080 });
      await page.evaluate(() => { localStorage.setItem("vs.cockpitChatWidth", "200"); });
      await page.reload();
      await page.getByRole("separator", { name: "Overlord chat width" }).waitFor();
      const m = await measure(page);
      assert.ok(m.rail / m.grid > 0.2, `old narrow value ignored: ${m.rail}/${m.grid}`);
      await page.evaluate(() => { localStorage.setItem("vs.cockpitChatWidth.v2", "100"); });
      await page.reload();
      await page.getByRole("separator", { name: "Overlord chat width" }).waitFor();
      assert.ok((await measure(page)).rail >= 259);
    });
  });
});
