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
const val = async (page, name, what = "now") => Number(await page.getByRole("separator", { name }).getAttribute(`aria-value${what}`));
const widths = page => page.evaluate(() => {
  const w = sel => document.querySelector(sel)?.getBoundingClientRect().width ?? 0;
  const grid = w('[data-testid="shell-v2-cockpit-grid"]');
  return { grid, chat: w(".shell-v2-right-stack"), center: w(".shell-v2-cockpit-center"), track: w(".shell-v2-track"),
    overflow: document.documentElement.scrollWidth > innerWidth };
});

test("L1 cockpit columns: 25% chat default, draggable dividers, saved per device, one decision surface", { skip: browserSkipReason({ pw, exe }) }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 240_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    for (const [name, url] of [["station", stationUrl], ["build", "/?team=vibesquad&focus=1"]]) {
      await t.test(`default widths on the ${name} page: chat ~25%, center widest, 1440 and 2560`, async () => {
        const page = await open(t, openPage, baseUrl, url, { width: 1440, height: 900 });
        for (const [width, height] of [[1440, 900], [2560, 1440]]) {
          await page.setViewportSize({ width, height });
          await page.waitForTimeout(150);
          const m = await widths(page);
          const share = m.chat / m.grid;
          // 25% since the Promise track column went (idea-3140; was 22%).
          assert.ok(share > 0.24 && share < 0.26, `${name} ${width}: chat share ${share.toFixed(3)}`);
          assert.ok(m.center > m.chat && m.track === 0, `${name} ${width}: center is widest ${JSON.stringify(m)}`);
          assert.equal(m.overflow, false);
        }
      });
      await t.test(`drag, persist across reload, reset on the ${name} page`, async () => {
        const page = await open(t, openPage, baseUrl, url, { width: 1920, height: 1080 });
        // The Track width divider went with the Promise track column (idea-3140).
        assert.equal(await page.getByRole("separator", { name: "Track width" }).count(), 0, "no track divider");
        const dividers = ["Overlord chat width"];
        for (const label of dividers) {
          const sep = page.getByRole("separator", { name: label });
          const before = await val(page, label);
          const box = await sep.boundingBox();
          const x = box.x + box.width / 2, y = box.y + box.height / 2;
          const dx = label === "Track width" ? 60 : -80;
          await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + dx, y, { steps: 5 }); await page.mouse.up();
          assert.equal(await val(page, label), before + Math.abs(dx), `${label} dragged`);
          await page.reload();
          await page.getByRole("separator", { name: label }).waitFor();
          assert.equal(await val(page, label), before + Math.abs(dx), `${label} remembered after reload`);
          await page.getByRole("separator", { name: label }).dblclick();
          assert.equal(await val(page, label), before, `${label} reset`);
        }
        assert.equal(await page.evaluate(() => localStorage.getItem("vs.desk.cols.track")), null);
      });
    }
    await t.test("a saved width wider than the shrunk window gives way and keeps the center usable", async () => {
      const page = await open(t, openPage, baseUrl, stationUrl, { width: 2560, height: 1440 });
      await page.evaluate(() => { localStorage.setItem("vs.cockpitChatWidth.v2", "900"); localStorage.setItem("vs.desk.cols.track", "400"); });
      await page.reload();
      await page.getByRole("separator", { name: "Overlord chat width" }).waitFor();
      assert.equal(await val(page, "Overlord chat width"), 900);
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(200);
      const m = await widths(page);
      assert.ok(m.center >= 360 - 1 && m.chat >= 260 - 1 && m.track === 0 && !m.overflow, JSON.stringify(m));
      await page.setViewportSize({ width: 2560, height: 1440 });
      await page.waitForTimeout(200);
      assert.equal(await val(page, "Overlord chat width"), 900, "the saved width comes back when there is room");
    });
    for (const [name, url] of [["station", stationUrl], ["build", "/?team=vibesquad&focus=1"]]) {
      await t.test(`1440x900 ${name}: transcript gets half the rail, each decision renders once`, async () => {
        const page = await open(t, openPage, baseUrl, url, { width: 1440, height: 900 });
        const rail = page.getByTestId("shell-v2-right-stack");
        await rail.getByRole("region", { name: "Needs you" }).waitFor();
        await rail.locator(".timeline .tl-assistant").first().waitFor();
        await page.waitForTimeout(300);
        const { rail: railH, transcript } = await page.evaluate(() => ({
          rail: document.querySelector(".shell-v2-right-stack").getBoundingClientRect().height,
          transcript: document.querySelector(".shell-v2-right-stack .timeline").getBoundingClientRect().height }));
        assert.ok(transcript >= railH / 2, `${name}: transcript ${transcript}px of ${railH}px rail; list ${await rail.getByRole("list", { name: "Open decisions" }).evaluate(u => u.parentElement.getBoundingClientRect().height)}`);
        assert.equal(await page.getByTestId("decision-sticky-stack").count(), 0);
        // The Needs you list has visible rows (at least two folded rows, about 80px), not just a header.
        const list = await rail.getByRole("list", { name: "Open decisions" }).evaluate(ul => { const body = ul.parentElement.getBoundingClientRect();
          return { body: body.height, rows: [...ul.children].filter(li => { const r = li.getBoundingClientRect(), b = ul.parentElement.getBoundingClientRect();
            return r.height > 0 && r.top >= b.top - 1 && r.bottom <= b.bottom + 1; }).length }; });
        assert.ok(list.body >= 80, `${name}: Needs you list is ${list.body}px tall`);
        assert.ok(list.rows >= 2, `${name}: ${list.rows} Needs you rows fully visible`);
        if (name === "build") {
          const strip = page.getByTestId("shell-v2-build-timeline");
          await strip.waitFor();
          assert.equal(await strip.getByText("Needs you", { exact: true }).count(), 0, "no generic Needs you label on the tiles");
          assert.equal(await strip.getByText(items[0].ask, { exact: true }).count() + await strip.getByText(items[1].ask, { exact: true }).count(), 2, "each gated Decision Desk tile shows its own ask");
          assert.equal(await strip.getByText(chatAsk).count(), 0, "chat decisions have no strip tile");
        }
        for (const ask of [chatAsk, items[0].ask, items[1].ask]) {
          const n = await page.getByText(ask, { exact: true }).evaluateAll(els => els.filter(e => e.getClientRects().length).length);
          const tile = name === "build" && ask !== chatAsk ? 1 : 0; // the Build strip tile names its decision; the rail row is the other
          assert.equal(n, 1 + tile, `${name}: "${ask}" shown ${n} times`);
        }
        if (name === "build") assert.equal(await page.getByTestId("shell-v2-build-needs").locator("li").count(), 0);
        // Follow output is in view and clickable without scrolling the rail; it never covers the last message.
        await page.evaluate(() => { document.querySelector(".shell-v2-right-stack .timeline").scrollTop = 0; });
        const follow = rail.getByTestId("tl-jump-bottom");
        await follow.waitFor();
        const hit = await follow.evaluate(el => { const r = el.getBoundingClientRect(), rail = document.querySelector(".shell-v2-right-stack"), rr = rail.getBoundingClientRect();
          const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
          return { inRail: r.top >= rr.top && r.bottom <= rr.bottom, reachable: el === top || el.contains(top), railScroll: rail.scrollTop,
            coversTimeline: r.top < document.querySelector(".shell-v2-right-stack .timeline").getBoundingClientRect().bottom }; });
        assert.deepEqual(hit, { inRail: true, reachable: true, railScroll: 0, coversTimeline: false }, `${name}: Follow output ${JSON.stringify(hit)}`);
        await follow.click();
        await follow.waitFor({ state: "detached" });
        // An opened row shows every answer button once its list is scrolled; none is cut off.
        const openRow = rail.getByRole("list", { name: "Open decisions" }).getByRole("button", { name: items[0].ask });
        await openRow.click();
        for (const label of ["Ship it", "Hold"]) {
          const b = rail.getByRole("group", { name: items[0].ask }).getByRole("button", { name: label, exact: true });
          await b.evaluate(el => el.scrollIntoView({ block: "nearest" }));
          const fit = await b.evaluate(el => { const r = el.getBoundingClientRect(), body = el.closest(".shell-v2-right-disclosure-body").getBoundingClientRect();
            return r.top >= body.top - 1 && r.bottom <= body.bottom + 1 && r.height >= 24; });
          assert.ok(fit, `${name}: "${label}" is fully inside the Needs you list once scrolled to`);
        }
        // Every option of every decision can be reached by scrolling the Needs you list.
        const hold = rail.getByRole("button", { name: "Hold" }).first();
        await hold.scrollIntoViewIfNeeded();
        assert.ok(await hold.isVisible());
        await rail.getByRole("list", { name: "Open decisions" }).getByRole("button", { name: chatAsk }).click();
        const more = rail.getByTestId("decision-more");
        await more.scrollIntoViewIfNeeded();
        await more.click();
        const alt = rail.getByRole("button", { name: "Re-slice s0 into smaller reviewable pieces" });
        await alt.scrollIntoViewIfNeeded();
        assert.ok(await alt.isVisible(), "the chat decision keeps its alternatives");
      });
    }
  });
});

test("B5: no station has a Promise track or splitter and the center takes the width (Timeline and Usage)", { skip: browserSkipReason({ pw, exe }) }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const timeline = await open(t, openPage, baseUrl, "/?team=vibesquad&focus=1&agent=station%3Atimeline", { width: 1440, height: 900 });
    assert.equal(await timeline.getByTestId("shell-v2-track").count(), 0, "no Promise track on Timeline");
    assert.equal(await timeline.getByRole("separator", { name: "Track width" }).count(), 0, "no track splitter on Timeline");
    const tw = await widths(timeline);
    assert.equal(tw.track, 0);
    assert.ok(tw.center > tw.grid * 0.6, `center gets the width back: ${tw.center} of ${tw.grid}`);
    assert.equal(tw.overflow, false);
    const usage = await open(t, openPage, baseUrl, stationUrl, { width: 1440, height: 900 });
    // idea-3140: the column is gone from every station, not only Timeline.
    assert.equal(await usage.getByTestId("shell-v2-track").count(), 0, "no track on Usage either");
    assert.equal(await usage.getByRole("separator", { name: "Track width" }).count(), 0);
    const uw = await widths(usage);
    assert.ok(uw.center > uw.grid * 0.6, `Usage center gets the width back: ${uw.center} of ${uw.grid}`);
  });
});
