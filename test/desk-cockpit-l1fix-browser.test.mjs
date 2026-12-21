import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const agent = { id: "rn-overlord", title: "Overlord", status: "idle", provider: "codex",
  cwd: "/workspace/project", labels: { team: "vibesquad", lane: "hub", role: "lead" } };
const teams = [{ id: "vibesquad", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "release", name: "Release" }] }];
const chatAsk = "Pick how to land the stalled slices";
const decision = "```vs:decision\nsummary: " + chatAsk + "\ndo: Approve the whole stack\nalt: Re-slice s0 into smaller reviewable pieces\nalt: Hold\n```";
const deskItem = (id, ask) => ({ id, squad: "vibesquad", lane: "hub", ask, ts: Date.now(), source: "log", structured: true,
  kind: "yesno", decides: "What lands tonight", lean: "Ship it", alts: ["Ship it", "Hold"] });
const mk = n => Array.from({ length: n }, (_, i) => deskItem(`ny-fix-${i}`, `Decision number ${i}: which way do we go?`));
const row = (text, index) => ({ item: { type: "assistant_message", text }, timestamp: new Date(1700000000000 + index * 1000).toISOString(), seqStart: index + 1 });
const chatRows = withDecision => [...(withDecision ? [row(decision, 0)] : []),
  ...Array.from({ length: 40 }, (_, i) => row("Chat update " + i + ": the quick brown fox jumps over the lazy dog.", i + 1))];
const blocked = { workId: "gate-1", project: "vibesquad", lane: "release", state: "blocked", nextAction: "Approve the release gate", promiseRef: "Release only after the owner picks a channel" };

async function open(openPage, baseUrl, { items = [], withChat = false, work = [], viewport, url = "/?team=vibesquad&focus=1", scheme = "dark" }) {
  const { page } = await openPage({
    contextOptions: { viewport, colorScheme: scheme },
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
      ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { work, projects: {} } })],
      ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
      [/\/runner\/agents\/[^/]+\/timeline\?/, route => route.fulfill({ json: { entries: chatRows(withChat), hasOlder: false } })],
    ],
    url: baseUrl + url,
  });
  await page.getByTestId("shell-v2-right-stack").waitFor();
  return page;
}
const skip = browserSkipReason({ pw, exe });
const listBox = page => page.locator('section[aria-label="Needs you"] > .shell-v2-right-disclosure-body');
const inside = async (page, loc) => {
  const l = await listBox(page).boundingBox(), b = await loc.boundingBox();
  return !!b && b.y >= l.y - 1 && b.y + b.height <= l.y + l.height + 1;
};

test("L1 rework: Needs you list size, open rows, reply, links, Direction", { skip, timeout: 280_000 }, async t => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    await t.test("item 1: three folded rows fit at 1440x900 and 2560x1440; overflow says how many are below", async () => {
      const three = await open(openPage, baseUrl, { items: mk(3), viewport: { width: 1440, height: 900 } });
      await listBox(three).waitFor();
      for (let i = 0; i < 3; i++) assert.ok(await inside(three, three.locator(`[data-need-id="ny-fix-${i}"]`)), `row ${i} fully visible at 1440x900`);
      await three.setViewportSize({ width: 2560, height: 1440 });
      await three.waitForTimeout(200);
      for (let i = 0; i < 3; i++) assert.ok(await inside(three, three.locator(`[data-need-id="ny-fix-${i}"]`)), `row ${i} fully visible at 2560`);
      const eight = await open(openPage, baseUrl, { items: mk(8), viewport: { width: 1440, height: 900 } });
      const more = eight.getByTestId("needs-you-more-below");
      await more.waitFor();
      // 8 waiting: the rail lists 5 rows and links the other 3; the label counts everything below the list edge.
      const cut = await listBox(eight).evaluate(body => [...body.querySelectorAll(":scope > ul > li")].filter(li => li.getBoundingClientRect().bottom > body.getBoundingClientRect().bottom + 1).length);
      assert.match(await more.innerText(), new RegExp(`\\+${cut + 3} more`));
    });

    await t.test("item 2: an open decision keeps its answer buttons in reach and the chat stays usable", async () => {
      for (const withChat of [false, true]) {
        const page = await open(openPage, baseUrl, { items: withChat ? [] : mk(1), withChat, viewport: { width: 1440, height: 900 } });
        const first = withChat ? page.getByTestId("decision-do") : page.locator('[data-need-id="ny-fix-0"] .boring-decision-choice').first();
        await first.waitFor();
        await page.waitForTimeout(200);
        assert.ok(await inside(page, first), `${withChat ? "chat" : "desk"} decision: first action fully inside the list`);
        const composer = await page.locator(".shell-v2-right-stack .composer-row textarea").boundingBox();
        const tl = await page.locator(".shell-v2-right-stack .timeline").boundingBox();
        assert.ok(composer && composer.y + composer.height <= 900, "composer on screen");
        assert.ok(tl.height >= 120, `transcript ${tl.height}px`);
      }
    });

    await t.test("item 3: Reply myself reopens a hidden chat and focuses the composer (840px)", async () => {
      const page = await open(openPage, baseUrl, { withChat: true, viewport: { width: 840, height: 900 } });
      await page.locator(".shell-v2-right-toggle").click();
      await page.getByRole("button", { name: "Hide chat" }).click();
      await page.getByRole("button", { name: "Open chat" }).waitFor();
      await page.getByTestId("decision-more").click();
      await page.getByTestId("decision-reply").click();
      await page.getByRole("button", { name: "Hide chat" }).waitFor();
      await page.waitForFunction(() => document.activeElement?.matches(".composer-row textarea"));
    });

    await t.test("item 4: each strip tile opens its own decision, also two in one lane; blocked promises match", async () => {
      const page = await open(openPage, baseUrl, { items: mk(2), work: [blocked], viewport: { width: 1440, height: 900 } });
      const tiles = page.getByTestId("shell-v2-build-timeline").getByTestId("shell-v2-build-node-gated").getByRole("button");
      await tiles.first().waitFor();
      const labels = await tiles.evaluateAll(els => els.map(e => e.getAttribute("aria-label")));
      const target = id => page.locator(`[data-need-id="${id}"] .shell-v2-right-fold, [data-need-id="${id}"] .shell-v2-right-need-open`).first();
      for (const id of ["ny-fix-1", "ny-fix-0"]) {
        const idx = labels.findIndex(l => l.includes(`Decision number ${id.slice(-1)}`));
        assert.ok(idx >= 0, `a tile names ${id}: ${labels}`);
        await tiles.nth(idx).click();
        await page.waitForFunction(i => document.querySelector(`[data-need-id="${i}"] .shell-v2-right-fold`)?.getAttribute("aria-expanded") === "true", id);
        assert.ok(await inside(page, target(id)), `${id} scrolled into view`);
      }
      const gate = labels.findIndex(l => l.includes("Approve the release gate"));
      assert.ok(gate >= 0, "blocked promise tile is named by its title in the label");
      await tiles.nth(gate).click();
      await page.waitForFunction(() => document.activeElement?.closest('[data-need-id="blocked:gate-1"]'));
    });

    await t.test("item 6: Direction shows the decision but answers in the rail", async () => {
      for (const viewport of [{ width: 1440, height: 900 }, { width: 840, height: 900 }]) {
        const page = await open(openPage, baseUrl, { items: mk(2), withChat: true, viewport: { width: 1440, height: 900 } });
        await page.locator("#station-tab-direction").click();
        await page.setViewportSize(viewport);
        const panel = page.getByTestId("shell-v2-station-panel");
        await panel.getByText("Decision number 1: which way do we go?").first().waitFor();
        const live = await panel.locator("[data-testid^=boring-decision-alt-], [data-testid^=boring-decision-lean-], [data-testid^=boring-decision-not-], .boring-decision-answer-row").evaluateAll(els => els.map(e => e.textContent));
        assert.deepEqual(live, [], "no live answer buttons in Direction");
        assert.equal(await panel.getByTestId("decision-do").count(), 0);
        await panel.getByTestId("boring-decision-rail-link-ny-fix-1").click();
        await page.waitForFunction(() => document.querySelector('[data-need-id="ny-fix-1"] .shell-v2-right-fold')?.getAttribute("aria-expanded") === "true");
      }
    });
  });
});
