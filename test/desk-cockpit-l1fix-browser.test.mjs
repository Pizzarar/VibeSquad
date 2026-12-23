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

const hitCards = [0, 1].map(i => ({ id: "hit" + i, teamId: "vibesquad", intent: "apply", status: "open", source: "owner-playtest",
  createdAt: new Date(Date.now() - i * 3600e3).toISOString(), text: "owner\n" + ["Save button overlaps the footer", "Chat scroll jumps after sending"][i], telemetry: { buildId: "b-4c2e" + i } }));
const stationUrl = "/?team=vibesquad&focus=1&agent=station%3Atimeline";

async function open(openPage, baseUrl, { items = [], withChat = false, work = [], viewport, url = "/?team=vibesquad&focus=1", scheme = "dark", bugs = "hits" }) {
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
      [/\/__vibesquad\/inbox(?:\?|$)/, route => bugs === "error" ? route.fulfill({ status: 500, json: { ok: false } }) : route.fulfill({ json: { ok: true, cards: hitCards } })],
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

test("L1 rework: Needs you list size, open rows, reply, links, Direction", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 280_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    await t.test("item 1: three folded rows fit at 1440x900 and 2560x1440; overflow says how many are below", async () => {
      const three = await open(openPage, baseUrl, { items: mk(3), viewport: { width: 1440, height: 900 } });
      await listBox(three).waitFor();
      for (let i = 0; i < 3; i++) assert.ok(await inside(three, three.locator(`[data-need-id="ny-fix-${i}"]`)), `row ${i} fully visible at 1440x900 ${JSON.stringify(await three.evaluate(() => [...document.querySelectorAll(".shell-v2-right-panels, .shell-v2-right-panels > *")].map(e => [e.className.slice(0, 24), Math.round(e.getBoundingClientRect().top), Math.round(e.getBoundingClientRect().height), getComputedStyle(e).flex, getComputedStyle(e).minHeight])))}`);
      await three.setViewportSize({ width: 2560, height: 1440 });
      await three.waitForTimeout(200);
      for (let i = 0; i < 3; i++) assert.ok(await inside(three, three.locator(`[data-need-id="ny-fix-${i}"]`)), `row ${i} fully visible at 2560`);
      const eight = await open(openPage, baseUrl, { items: mk(8), viewport: { width: 1440, height: 900 } });
      const more = eight.getByTestId("needs-you-more-below");
      await more.waitFor();
      // 8 waiting: the rail lists 5 rows and links the other 3; the label counts the rows that start below the list edge.
      const cut = await listBox(eight).evaluate(body => [...body.querySelectorAll(":scope > ul > li")].filter(li => li.getBoundingClientRect().top >= body.getBoundingClientRect().bottom + 1).length);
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
      await page.getByRole("button", { name: "Minimize chat" }).click();
      await page.getByRole("button", { name: "Expand chat" }).waitFor();
      await page.getByTestId("decision-more").click();
      await page.getByTestId("decision-reply").click();
      await page.getByRole("button", { name: "Minimize chat" }).waitFor();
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

    await t.test("item 6 (B6): no Direction tab; the rail card answers in place and All projects stays in the cockpit", async () => {
      for (const viewport of [{ width: 1440, height: 900 }, { width: 840, height: 900 }]) {
        const page = await open(openPage, baseUrl, { items: mk(2), withChat: true, viewport: { width: 1440, height: 900 } });
        await page.setViewportSize(viewport);
        assert.equal(await page.locator("#station-tab-direction").count(), 0, "Direction tab is gone from the cockpit strip");
        const tray = page.getByTestId("shell-v2-right-stack").locator(".shell-v2-right-toggle");
        if (viewport.width < 1000 && await tray.getAttribute("aria-expanded") !== "true") await tray.click();
        const card = page.locator('[data-need-id="ny-fix-0"]');
        await card.waitFor();
        if (await card.locator(".shell-v2-right-fold").getAttribute("aria-expanded") !== "true") await card.locator(".shell-v2-right-fold").click();
        assert.ok(await card.locator(".boring-decision-choice").count() >= 3, "the answers live on the rail card");
        assert.equal(await page.getByTestId("shell-v2-right-stack").getByRole("button", { name: "All projects" }).count(), 0, "no All projects control");
        await card.waitFor();
        assert.equal(await page.getByTestId("boring-decision-desk").count(), 0, "the rail never opens the classic Decision Desk by itself");
        assert.equal(await page.getByTestId("shell-v2-decide-open").count(), 0);
        assert.equal(await page.locator("#station-tab-direction").count(), 0);
      }
    });

    await t.test("rework 2: answers fully visible and uncovered, one-line count pill, ▾ on open rows, tiles name their decision", async () => {
      for (const [width, height] of [[1440, 900], [1280, 800]]) for (const [pname, url] of [["build", "/?team=vibesquad&focus=1"], ["timeline", stationUrl]]) for (const bugs of ["hits", "error"]) {
        const where = `${pname} ${width}x${height} bugs ${bugs}`;
        for (const many of [false, true]) {
          const page = await open(openPage, baseUrl, { items: mk(many ? 6 : 1), withChat: many, viewport: { width, height }, url, bugs });
          const first = page.locator('[data-need-id="ny-fix-0"]');
          await first.waitFor();
          if (many) await first.locator(".shell-v2-right-fold").click();
          await page.waitForTimeout(300);
          const buttons = first.locator(".boring-decision-choice");
          assert.ok(await buttons.count() >= 3, `${where}: three answers`);
          const body = await listBox(page).boundingBox();
          const covered = await page.evaluate(() => [...document.querySelectorAll('[data-need-id="ny-fix-0"] .boring-decision-choice')].flatMap((el, i) => {
            const r = el.getBoundingClientRect(), bad = [];
            for (const [x, y] of [[.5, .5], [0, 0], [1, 0], [0, 1], [1, 1]].map(([a, b]) => [r.left + 4 + (r.width - 8) * a, r.top + 4 + (r.height - 8) * b])) {
              const hit = document.elementFromPoint(x, y);
              if (!hit || !(el === hit || el.contains(hit))) bad.push(i + ":" + (hit?.className || hit?.tagName));
            }
            return bad;
          }));
          assert.deepEqual(covered, [], `${where}: nothing over the answers ${JSON.stringify(await page.evaluate(() => [...document.querySelectorAll(".shell-v2-right-actions, .shell-v2-right-actions button")].map(e => { const r = e.getBoundingClientRect(); return [e.tagName, Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]; })))}`);
          for (let i = 0; i < await buttons.count(); i++) assert.ok(await inside(page, buttons.nth(i)), `${where}: answer ${i} inside the list (${JSON.stringify(await buttons.nth(i).boundingBox())} vs ${JSON.stringify(body)})`);
          const composer = await page.locator(".shell-v2-right-stack .composer-row textarea").boundingBox();
          const tl = await page.locator(".shell-v2-right-stack .timeline").boundingBox();
          assert.ok(composer && composer.y + composer.height <= height, `${where}: composer on screen`);
          assert.ok(tl.height >= 120, `${where}: transcript ${tl.height}px ${JSON.stringify(await page.evaluate(() => [...document.querySelectorAll(".shell-v2-right-stack, .shell-v2-right-toggle, .shell-v2-right-panels, .shell-v2-right-panels > section, .shell-v2-right-panels > section > .shell-v2-right-disclosure-body, .shell-v2-right-decision")].map(e => [e.getAttribute("aria-label") || e.className.slice(0,30), Math.round(e.getBoundingClientRect().top), Math.round(e.getBoundingClientRect().height)])))}`);
          const more = page.getByTestId("needs-you-more-below");
          if (many && await more.count()) {
            const m = await more.boundingBox();
            assert.ok(m.y >= body.y + body.height - 1, `${where}: count line under the list, not over it`);
            const clash = await page.evaluate(() => { const el = document.querySelector('[data-testid="needs-you-more-below"]'), r = el.getBoundingClientRect();
              return [[.5, .5], [0, 0], [1, 0], [0, 1], [1, 1]].map(([a, b]) => document.elementFromPoint(r.left + 4 + (r.width - 8) * a, r.top + 3 + (r.height - 6) * b))
                .filter(hit => !hit || !(el === hit || el.contains(hit))).length; });
            assert.equal(clash, 0, `${where}: count line is not covered, and covers nothing`);
            const list = await page.evaluate(() => { const l = document.querySelector('section[aria-label="Needs you"] > .shell-v2-right-disclosure-body').getBoundingClientRect(), p = document.querySelector('[data-testid="needs-you-more-below"]').getBoundingClientRect();
              return p.top >= l.bottom - 1 && p.height <= 40; });
            assert.ok(list, `${where}: count line is one line under the list`);
          }
          const marker = await first.locator(".shell-v2-right-fold").evaluate(el => ({ open: el.getAttribute("aria-expanded"), mark: getComputedStyle(el.querySelector(".shell-v2-right-chevron"), "::before").content }));
          assert.deepEqual(marker, { open: "true", mark: '"▾"' }, `${where}: open row marker`);
          if (many) {
            await first.locator(".shell-v2-right-fold").click();
            assert.equal(await first.locator(".shell-v2-right-fold").evaluate(el => getComputedStyle(el.querySelector(".shell-v2-right-chevron"), "::before").content), '"▸"');
          }
        }
      }
    });

    await t.test("rework 2: Build flow tiles show their own decision title", async () => {
      const page = await open(openPage, baseUrl, { items: mk(3), viewport: { width: 1440, height: 900 } });
      const tiles = page.getByTestId("shell-v2-build-timeline").getByTestId("shell-v2-build-node-gated").locator("strong");
      await tiles.first().waitFor();
      const got = await tiles.evaluateAll(els => els.map(e => [e.textContent, e.getAttribute("title"), getComputedStyle(e).textOverflow]));
      assert.deepEqual(got.map(g => g[0]).sort(), [0, 1, 2].map(i => `Decision number ${i}: which way do we go?`));
      for (const g of got) assert.deepEqual([g[1], g[2]], [g[0], "ellipsis"]);
    });

    await t.test("rework 3: Bugs hits is collapsed for real while a decision is open, and the owner's choice returns", async () => {
      const page = await open(openPage, baseUrl, { items: mk(2), withChat: true, viewport: { width: 1440, height: 900 }, url: stationUrl });
      const bugs = page.getByRole("region", { name: "Bugs hits" });
      const toggle = bugs.getByRole("button", { name: /Bugs hits/ });
      const hit = bugs.getByText("Save button overlaps the footer");
      const fold = page.locator('[data-need-id="ny-fix-0"] .shell-v2-right-fold');
      const state = async () => [await toggle.getAttribute("aria-expanded"), await hit.isVisible()];
      await hit.waitFor();
      assert.deepEqual(await state(), ["true", true], "default: hits open with nothing open");
      await fold.click();
      await page.waitForTimeout(200);
      assert.deepEqual(await state(), ["false", false], "a decision opens: header only, aria matches");
      await fold.click();
      await page.waitForTimeout(200);
      assert.deepEqual(await state(), ["true", true], "decision closed: the default comes back");
      await toggle.click();
      assert.deepEqual(await state(), ["false", false], "owner closes it");
      await fold.click();
      await toggle.click();
      assert.deepEqual(await state(), ["true", true], "owner opens it while a decision is open: it opens");
      await fold.click();
      await page.waitForTimeout(200);
      assert.deepEqual(await state(), ["false", false], "decision closed: the owner's closed choice returns");
    });
  });
});
