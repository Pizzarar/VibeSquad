import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// idea-3140 (Desk180): the Promise track column is gone from every v2 layout; its list is Timeline's Coming, and the workspace and chat
// take its width. Guards: no column anywhere, an old saved track width leaves no gap, the workspace takes the freed width at 1440/1920,
// no horizontal overflow at 1024/1440/1920, Approve and Open on Coming rows (every POST stubbed) without crowding the row, and a card
// picked on the Timeline still becomes the cockpit's selected card (the Hold card target the column used to set).
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const NOW = Date.now();
const base = { provider: "claude", cwd: "/workspace/project" };
const lab = (lane, role, extra = {}) => ({ team: "vibesquad", lane, role, ...extra });
const AGENTS = [
  { ...base, id: "rn-overlord", title: "Overlord", status: "idle", labels: lab("hub", "lead") },
  { ...base, id: "rn-desklead", title: "Desk lead", status: "idle", labels: lab("desk", "lead") },
  { ...base, id: "rn-run1", title: "Desk1 · quiet-fold-rule", status: "running", labels: lab("desk", "worker", { job: "quiet-fold-rule" }) },
  { ...base, id: "rn-run2", title: "Desk2 · tile-sizing", status: "running", labels: lab("desk", "worker", { job: "tile-sizing" }) },
];
const teams = [{ id: "vibesquad", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "desk", name: "Desk Redesign" }, { id: "art", name: "Art direction" }] }];
const WORK = [
  { workId: "w-quiet", project: "vibesquad", lane: "desk", state: "active", nextAction: "quiet-fold-rule", dispatch: { attempts: [{ agentId: "rn-run1" }] } },
  { workId: "w-tile", project: "vibesquad", lane: "desk", state: "active", nextAction: "tile-sizing", dispatch: { attempts: [{ agentId: "rn-run2" }] } },
  { workId: "w-palette", project: "vibesquad", lane: "art", state: "queued", nextAction: "Palette swap" },
];
const LANE_NEXT = { "vibesquad/desk": [{ id: "unit-a", goal: "Coming tile list with a fairly long goal so the name has to share the row", status: "todo" }] };

async function runVisit({ baseUrl, openPage }, { width = 1440, height = 900, theme = "dark", url = "/?team=vibesquad&focus=1&agent=station%3Atimeline", init = "", proposal = null, lanes = [] }, body) {
  const writes = [];
  const unexpected = [];
  const item = proposal && { laneId: "desk", authorizationState: "none", proposal: {
    id: proposal, title: "Phone layout for the Timeline", status: "open", revision: 1,
    promise: { kind: "deliver", direction: "Lay the Timeline out for phones", spendingLimit: { maxUsd: 3.5 } },
  } };
  const status = { projects: { vibesquad: { waveNumber: 1 } }, work: WORK, laneNext: LANE_NEXT, promises: [] };
  const { context, page } = await openPage({
    defaultTimeout: 8000,
    contextOptions: { viewport: { width, height }, colorScheme: theme },
    initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.theme","${theme}");localStorage.setItem("vs.timeline.promiseView.v2","features");${init}
      window.EventSource = class { constructor(){ setTimeout(()=>{this.onopen&&this.onopen(); this.onmessage({data:JSON.stringify({kind:"connected"})}); this.onmessage({data:JSON.stringify({kind:"roster",agents:${JSON.stringify(AGENTS)}})});},50);} close(){} addEventListener(){} };`,
    routeHandlers: [
      // Catch-all first (Playwright tries the last registered route first): any write the test did not stub is recorded and refused.
      ["**/__vibesquad/**", r => {
        if (r.request().method() !== "GET") { unexpected.push(`${r.request().method()} ${new URL(r.request().url()).pathname}`); return r.fulfill({ status: 403, json: { ok: false } }); }
        return r.fallback();
      }],
      ["**/api/teams", r => r.fulfill({ json: { teams: teams.map(team => ({ ...team, lanes: [...team.lanes, ...lanes] })), folders: [] } })],
      // Wireframe sync: no saved screen, and a save gets 503 (the editor keeps the draft locally as "Saved here only").
      [/\/__vibesquad\/wireframes(?:\/|\?|$)/, r => r.request().method() === "GET"
        ? r.fulfill({ status: 404, json: { ok: false, error: "SCREEN_NOT_FOUND" } })
        : r.fulfill({ status: 503, json: { ok: false, error: "OFFLINE" } })],
      [/\/__vibesquad\/log(?:\?|$)/, r => r.fulfill({ json: [] })],
      // App-wide startup push-events sync (notifications.tsx), not this feature: stubbed, never reaches a server.
      ["**/__vibesquad/settings", r => r.request().method() === "POST" ? r.fulfill({ json: { ok: true } }) : r.fallback()],
      ["**/__vibesquad/first-run/status", r => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
      ["**/__vibesquad/health", r => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
      ["**/__vibesquad/runner/status", r => r.fulfill({ json: { enabled: true } })],
      ["**/__vibesquad/scheduler/status", r => r.fulfill({ json: status })],
      [/\/__vibesquad\/leave(?:\?|$)/, r => r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: true }] } })],
      [/\/__vibesquad\/return(?:\?|$)/, r => r.fulfill({ json: { projects: [] } })],
      [/\/__vibesquad\/inbox(?:\?|$)/, r => r.fulfill({ json: { ok: true, cards: [] } })],
      ["**/__vibesquad/decisions", r => r.fulfill({ json: { items: [] } })],
      [/\/runner\/agents\/[^/]+\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
      [/\/__vibesquad\/proposals(?:\/|\?|$)/, r => {
        const u = new URL(r.request().url());
        if (r.request().method() === "POST" && u.pathname.endsWith("/proposals/authorize") && item) {
          writes.push(r.request().postDataJSON());
          if (writes.length === 1) { item.proposal.revision = 2; return r.fulfill({ status: 409, json: { ok: false, error: "Revision changed" } }); }
          item.authorizationState = "authorized";
          return r.fulfill({ json: { ok: true } });
        }
        if (r.request().method() !== "GET") return r.fallback();
        if (u.pathname.endsWith("/proposals/stages")) return r.fulfill({ json: { ok: true, stages: {} } });
        const open = item && item.authorizationState !== "authorized" ? [item] : [];
        if (u.pathname.endsWith("/proposals/find") && !u.searchParams.has("pending") && u.searchParams.get("proposalId")) return r.fulfill({ json: item ? { ok: true, ...item } : { ok: false } });
        if (u.pathname.endsWith("/proposals/find")) return r.fulfill({ json: { ok: true, items: open } });
        return r.fulfill({ json: { ok: true, items: [], proposals: [] } });
      }],
    ],
    url: baseUrl + url,
  });
  try {
    await body(page, { writes, unexpected });
    assert.deepEqual(unexpected, [], "no write the test did not stub");
  } finally {
    await context.close().catch(() => {});
  }
}

// withBrowserSession starts workTimeoutMs after slot acquisition so queue waits never consume the test budget (idea-4522 / idea-4939 / idea-4959 / idea-5001).
async function visit(t, { workTimeoutMs, ...opts }, body) {
  await withBrowserSession({ signal: t.signal, workTimeoutMs, chromium: pw.chromium, exe, serve: serveDist }, session => runVisit(session, opts, body));
}

const gridLayout = page => page.getByTestId("shell-v2-cockpit-grid").evaluate(grid => {
  const box = node => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width }; };
  const s = getComputedStyle(grid);
  return {
    template: s.gridTemplateColumns,
    grid: grid.clientWidth,
    content: grid.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight),
    children: [...grid.children].map(node => ({ name: node.className, ...box(node) })),
    overflow: grid.scrollWidth > grid.clientWidth + 1,
    page: document.documentElement.scrollWidth > innerWidth,
  };
});

test("no Promise track column in any v2 layout (Home, Build, a station, Timeline), and no horizontal overflow at 1024/1440/1920", { skip }, async t => {
  await visit(t, { workTimeoutMs: 120_000, url: "/?team=vibesquad&focus=1" }, async page => {
    const noTrack = async where => {
      assert.equal(await page.getByTestId("shell-v2-track").count(), 0, `${where}: no track`);
      assert.equal(await page.locator(".shell-v2-track, .shell-v2-track-splitter").count(), 0, `${where}: no track markup`);
      assert.equal(await page.getByRole("separator", { name: "Track width" }).count(), 0, `${where}: no track splitter`);
      assert.equal(await page.getByRole("complementary", { name: "Promise track" }).count(), 0, `${where}: no track landmark`);
    };
    await page.getByTestId("shell-v2-build-timeline").waitFor();
    await noTrack("Build");
    for (const station of ["usage", "timeline"]) {
      await page.locator(`#station-tab-${station}`).click();
      await page.getByTestId("shell-v2-station-panel").waitFor();
      await noTrack(station);
      for (const width of [1024, 1440, 1920]) {
        await page.setViewportSize({ width, height: 900 });
        await page.waitForTimeout(150);
        const l = await gridLayout(page);
        assert.equal(l.overflow, false, `${station} ${width}: grid overflow (${l.template})`);
        assert.equal(l.page, false, `${station} ${width}: page overflow`);
        const names = l.children.map(c => c.name);
        if (width < 1090) {
          // <1090px: rail and workspace only; chat stacks below (no 24% track column).
          assert.equal(l.template.trim().split(/\s+/).length, 2, `${station} ${width}: two columns (${l.template})`);
        } else {
          assert.deepEqual(names, ["shell-v2-rail-slot", "shell-v2-cockpit-center", "shell-v2-splitter shell-v2-chat-splitter", "shell-v2-right-stack"], `${station} ${width}`);
          const [, center, , chat] = l.children;
          // The splitter's box is 24px (12px track, margin-inline -6px over both gaps), so the column sizes come from the template.
          const [railCol, , splitCol] = l.template.trim().split(/\s+/).map(parseFloat);
          // The workspace takes everything but rail, splitter and chat: the old track's width (plus its splitter and gaps) went to it.
          const rest = l.content - railCol - splitCol - chat.width - 3 * 6;
          assert.ok(Math.abs(center.width - rest) <= 2, `${station} ${width}: center ${center.width} vs rest ${rest}`);
          // Before 12-22 a station also held a 218..304px track (16% of the grid), its 12px splitter and two more 6px gaps.
          const oldTrack = Math.min(304, Math.max(218, Math.round(l.content * 0.16)));
          t.diagnostic(`${station} ${width}: center ${Math.round(center.width)}px, chat ${Math.round(chat.width)}px (was a ${oldTrack}px track + 24px)`);
          assert.ok(center.width > 0.5 * l.content,
            `${station} ${width}: center ${center.width} is the widest column`);
          // Chat about a quarter of the cockpit, never wider than the workspace.
          assert.ok(chat.width <= center.width, `${station} ${width}: chat ${chat.width} <= center ${center.width}`);
          assert.ok(Math.abs(chat.width - Math.max(260, Math.round(l.grid * 0.25))) <= 2, `${station} ${width}: chat ${chat.width} is 25% of the ${l.grid}px grid`);
          for (let i = 1; i < l.children.length; i++) assert.ok(l.children[i].left - l.children[i - 1].right <= 7, `${station} ${width}: no gap before ${l.children[i].name}`);
        }
      }
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    await page.goto(new URL("/?", page.url()).href);
    // v2 Home: the workspace holds the station, so boring-home-view is in the DOM at 0x0; the header is what shows.
    await page.getByTestId("boring-home-view").waitFor({ state: "attached" });
    await noTrack("Home");
    for (const width of [1024, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(150);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Home ${width}: page overflow`);
    }
  });
});

test("an old saved vs.desk.cols.track width loads with no gap: same columns as a fresh device", { skip }, async t => {
  const { fresh, old } = await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async session => {
    const read = async init => {
      let out;
      await runVisit(session, { width: 1920, height: 1080, url: "/?team=vibesquad&focus=1&agent=station%3Ausage", init }, async page => {
        await page.getByTestId("shell-v2-station-panel").waitFor();
        await page.waitForTimeout(300);
        out = await gridLayout(page);
      });
      return out;
    };
    const fresh = await read("");
    const old = await read('localStorage.setItem("vs.desk.cols.track","304");localStorage.setItem("vs.desk.cols.track.v2","304");');
    return { fresh, old };
  });
  assert.equal(old.template, fresh.template);
  assert.deepEqual(old.children, fresh.children);
  for (let i = 1; i < old.children.length; i++) assert.ok(old.children[i].left - old.children[i - 1].right <= 7, `gap before ${old.children[i].name}`);
});

test("Coming row Approve opens the Approve Promise dialog: undo, the revision guard and a double click each send at most one POST (stubbed)", { skip }, async t => {
  await visit(t, { workTimeoutMs: 120_000, proposal: "prop-91" }, async (page, { writes }) => {
    const fx = page.getByTestId("feature-timeline");
    await fx.waitFor();
    await fx.getByTestId("fx-tile-coming").click();
    const row = fx.getByTestId("fx-coming-row").filter({ hasText: "Phone layout for the Timeline" });
    await row.waitFor();
    const approve = row.getByTestId("fx-coming-approve");
    assert.equal(await approve.innerText(), "Approve");
    // Approve and Open don't crowd the row at 1440: one line, inside the row, clear of the name, at least 24px targets.
    for (const r of await fx.getByTestId("fx-coming-row").all()) {
      const geo = await r.evaluate(li => {
        const box = n => n.getBoundingClientRect();
        const name = li.querySelector(".fx-cname");
        return { row: box(li), name: box(name), buttons: [...li.querySelectorAll(".fx-cact button")].map(box), nameFits: name.scrollWidth <= name.clientWidth + 1 };
      });
      assert.ok(geo.row.height <= 48, `row is one line (${geo.row.height}px)`);
      assert.ok(geo.name.width >= 160, `name keeps room (${geo.name.width}px)`);
      for (const b of geo.buttons) {
        assert.ok(b.left >= geo.row.left && b.right <= geo.row.right + 0.5, "button inside the row");
        assert.ok(b.left >= geo.name.right - 0.5, "button clear of the name");
        assert.ok(b.height >= 24 && b.width >= 24, `target ${b.width}x${b.height}`);
      }
    }
    const contrast = await approve.evaluate(button => {
      const ch = c => { const v = (c.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number); return c.startsWith("color(srgb") ? v.map(x => x * 255) : v; };
      const lum = c => ch(c).map(v => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
      const s = getComputedStyle(button); const a = lum(s.color), b = lum(s.backgroundColor);
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    });
    assert.ok(contrast >= 4.5, `Approve text contrast ${contrast}`);
    await approve.click();
    const dialog = page.getByRole("dialog", { name: "Approve Promise" });
    const apply = dialog.getByTestId("proposal-apply-btn");
    await apply.waitFor();
    assert.equal(writes.length, 0);
    await page.clock.install();
    await apply.click();
    await dialog.getByTestId("proposal-apply-undo").click();
    await page.clock.runFor(8100);
    assert.equal(writes.length, 0, "undo sends nothing");
    await apply.click();
    await page.clock.runFor(8100);
    await dialog.getByText("Revision changed", { exact: true }).waitFor();
    assert.equal(writes.length, 1);
    assert.equal(writes[0].proposalId, "prop-91");
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await row.getByTestId("fx-coming-approve").click();
    const retry = dialog.getByRole("button", { name: /Apply · prop-91 r2/ });
    await retry.evaluate(button => { button.click(); button.click(); });
    await page.clock.runFor(8100);
    await dialog.getByRole("status").filter({ hasText: "Authorized r2 ✓" }).waitFor();
    assert.equal(writes.length, 2, "a double click sends one POST");
    assert.equal(writes[1].revision, 2);
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
  });
});

test("Coming row Open opens the lane lead's chat; a row whose lane has no live lead has no Open", { skip }, async t => {
  await visit(t, { workTimeoutMs: 90_000 }, async page => {
    const fx = page.getByTestId("feature-timeline");
    await fx.waitFor();
    await fx.getByTestId("fx-tile-coming").click();
    const row = fx.getByTestId("fx-coming-row").filter({ hasText: "Coming tile list" });
    await row.waitFor();
    assert.equal(await row.getByTestId("fx-coming-approve").count(), 0, "a lane unit is not a proposal: no Approve");
    await row.getByTestId("fx-coming-open").click();
    await page.waitForFunction(() => new URLSearchParams(location.search).get("agent") === "rn-desklead");
  });
});

test("a card picked on the Timeline becomes the cockpit's selected card (Hold card targets it), the route the track column was", { skip }, async t => {
  await visit(t, { workTimeoutMs: 90_000, init: 'localStorage.setItem("vs.timeline.view.v2","waves");localStorage.setItem("vs.timeline.promiseView.v2","waves");' }, async page => {
    const holdCard = page.getByTestId("shell-v2-hold-card");
    await holdCard.waitFor({ state: "attached" });
    const card = page.locator('[data-timeline-card="work:w-palette"]').first();
    await card.waitFor();
    await card.click();
    await page.waitForFunction(() => /Palette swap/.test(document.querySelector('[data-testid="shell-v2-hold-card"]')?.getAttribute("aria-label") ?? ""));
    assert.equal(await holdCard.isDisabled(), false);
    const other = page.locator('[data-timeline-card="work:w-quiet"]').first();
    await other.click();
    await page.waitForFunction(() => /quiet-fold-rule/.test(document.querySelector('[data-testid="shell-v2-hold-card"]')?.getAttribute("aria-label") ?? ""));
  });
});

test("picking a Features row backed by scheduled work makes it the Hold card target; the Card button shows its name", { skip }, async t => {
  await visit(t, { workTimeoutMs: 90_000 }, async page => {
    const fx = page.getByTestId("feature-timeline");
    await fx.waitFor();
    await fx.locator('.fx-row[data-feature="work:w-tile"]').waitFor();
    // Hold card lives in the cockpit's Navigate menu. The cockpit picks a card by itself; find which, then pick the other one.
    const menu = page.locator(".shell-v2-cockpit-menu > summary");
    const name = page.getByTestId("shell-v2-hold-card-name");
    await menu.click();
    await name.waitFor();
    const before = await name.innerText();
    const target = /tile-sizing/.test(before) ? { key: "work:w-quiet", label: /quiet-fold-rule/ } : { key: "work:w-tile", label: /tile-sizing/ };
    assert.doesNotMatch(before, target.label, `before the pick the card is not ${target.key} (${before})`);
    await menu.click();
    await fx.locator(`.fx-row[data-feature="${target.key}"] .fx-name`).click();
    await menu.click();
    await page.waitForFunction(re => new RegExp(re).test(document.querySelector('[data-testid="shell-v2-hold-card-name"]')?.textContent ?? ""), target.label.source);
    const holdCard = page.getByTestId("shell-v2-hold-card");
    assert.equal(await holdCard.isDisabled(), false);
    assert.match(await holdCard.getAttribute("aria-label"), target.label);
  });
});

test("after a Features pick, Navigate → Home shows the picked card and Open lane opens its lane", { skip }, async t => {
  await visit(t, { workTimeoutMs: 90_000 }, async page => {
    const fx = page.getByTestId("feature-timeline");
    await fx.waitFor();
    const menu = page.locator(".shell-v2-cockpit-menu > summary");
    await menu.click();
    await page.getByTestId("shell-v2-hold-card-name").waitFor();
    const auto = await page.getByTestId("shell-v2-hold-card-name").innerText();
    const target = /tile-sizing/.test(auto) ? { key: "work:w-quiet", label: "quiet-fold-rule" } : { key: "work:w-tile", label: "tile-sizing" };
    await menu.click();
    await fx.locator(`.fx-row[data-feature="${target.key}"] .fx-name`).click();
    await menu.click();
    await page.waitForFunction(l => (document.querySelector('[data-testid="shell-v2-hold-card-name"]')?.textContent ?? "").includes(l), target.label);
    await page.locator(".shell-v2-cockpit-menu").getByRole("button", { name: "Home", exact: true }).click();
    await page.waitForFunction(() => new URLSearchParams(location.search).get("view") === "home");
    // Home keeps the picked card: the header names it and Open lane opens its lane.
    await page.waitForFunction(l => (document.querySelector('[data-testid="shell-v2-selection"]')?.textContent ?? "").startsWith(`Card: ${l}`), target.label);
    assert.match(await page.getByTestId("shell-v2-selection").innerText(), /Desk Redesign/);
    await page.getByTestId("shell-v2-open-card-lane").click();
    await page.waitForFunction(() => new URLSearchParams(location.search).get("agent") === "rn-desklead");
  });
});

// UX review FAIL (idea-3140): with a station open, Navigate → Project overview changed the breadcrumb but the station panel
// stayed on top and covered the overview, so the Done (N) fold (where finished lanes live since the Promise track went) was
// unreachable. The station now hides but stays mounted; Back to Cockpit or its station button brings it back.
const DONE_LANE = { id: "old-done", name: "Finished lane", state: "done" };
const openOverview = async page => {
  await page.locator(".shell-v2-cockpit-menu > summary").click();
  await page.locator(".shell-v2-cockpit-menu > div").getByRole("button", { name: "Project overview", exact: true }).click();
};
// Really visible: a non-zero box and the topmost element at its centre is the toggle (or inside it), not a station on top.
const onTop = locator => locator.evaluate(node => {
  const r = node.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return { width: r.width, height: r.height, top: !!hit && node.contains(hit), hit: hit ? `${hit.tagName}.${hit.className}` : null };
});
const assertOnTop = async (locator, what) => {
  const box = await onTop(locator);
  assert.ok(box.width > 0 && box.height > 0, `${what}: non-zero size (${box.width}x${box.height})`);
  assert.ok(box.top, `${what}: on top at its centre (hit ${box.hit})`);
};

test("from Timeline, Navigate → Project overview shows the overview with the Done fold on top; Back to Cockpit brings Timeline back", { skip }, async t => {
  await visit(t, { workTimeoutMs: 90_000, lanes: [DONE_LANE] }, async page => {
    await page.getByTestId("shell-v2-cockpit-grid").waitFor();
    const fx = page.getByTestId("feature-timeline");
    await fx.waitFor();
    const panel = page.getByTestId("shell-v2-station-panel");
    const rail = page.getByTestId("shell-v2-right-stack");
    await page.evaluate(() => {
      window.__bug3567 = {
        panel: document.querySelector('[data-testid="shell-v2-station-panel"]'),
        rail: document.querySelector('[data-testid="shell-v2-right-stack"]'),
      };
    });
    await openOverview(page);
    const toggle = page.getByTestId("boring-done-lanes-toggle");
    await toggle.waitFor();
    assert.match(await toggle.innerText(), /Done \(1\)/);
    await assertOnTop(toggle, "Done fold");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "overview: no horizontal overflow");
    // Hidden, not unmounted: the exact same station panel and right rail DOM nodes stay mounted, and the station button is not pressed.
    assert.equal(await panel.count(), 1, "station kept mounted");
    assert.equal(await panel.getAttribute("hidden"), "");
    assert.equal(await rail.count(), 1, "right rail kept mounted");
    assert.deepEqual(await page.evaluate(() => ({
      samePanel: document.querySelector('[data-testid="shell-v2-station-panel"]') === window.__bug3567.panel,
      sameRail: document.querySelector('[data-testid="shell-v2-right-stack"]') === window.__bug3567.rail,
    })), { samePanel: true, sameRail: true }, "same panel and rail DOM nodes while overview shows");
    assert.equal(await page.locator("#station-tab-timeline").getAttribute("aria-pressed"), "false");
    await toggle.click();
    await page.getByTestId("boring-done-lanes-list").getByTestId(`boring-lane-row-${DONE_LANE.id}`).waitFor();
    await page.getByRole("button", { name: "Back to Cockpit", exact: true }).click();
    await fx.waitFor();
    await assertOnTop(fx, "Timeline after Back to Cockpit");
    assert.deepEqual(await page.evaluate(() => ({
      samePanel: document.querySelector('[data-testid="shell-v2-station-panel"]') === window.__bug3567.panel,
      sameRail: document.querySelector('[data-testid="shell-v2-right-stack"]') === window.__bug3567.rail,
    })), { samePanel: true, sameRail: true }, "same panel and rail DOM nodes after Back to Cockpit");
  });
});

test("from the overview, pressing a station button shows that station over the overview", { skip }, async t => {
  await visit(t, { workTimeoutMs: 90_000, lanes: [DONE_LANE] }, async page => {
    await page.getByTestId("feature-timeline").waitFor();
    await openOverview(page);
    await page.getByTestId("boring-done-lanes-toggle").waitFor();
    await page.locator("#station-tab-timeline").click();
    const fx = page.getByTestId("feature-timeline");
    await fx.waitFor();
    await assertOnTop(fx, "Timeline from its button");
    assert.equal(await page.locator("#station-tab-timeline").getAttribute("aria-pressed"), "true");
    assert.equal(await page.getByTestId("boring-done-lanes-toggle").isVisible(), false, "the station covers the overview again");
    // Another station's button works the same way.
    await page.locator("#station-tab-usage").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-station-panel"]')?.getAttribute("aria-labelledby") === "station-tab-usage");
    assert.equal(await page.getByTestId("shell-v2-station-panel").isVisible(), true);
  });
});

test("an unsaved Wireframe draft survives Project overview and back (Back to Cockpit, and the station button)", { skip }, async t => {
  await visit(t, { workTimeoutMs: 90_000, url: "/?team=vibesquad&focus=1&agent=station%3Awireframe", lanes: [DONE_LANE] }, async page => {
    // Wireframe R2 opens on the "Pick a screen" mock picker when no screen is specified; switch to Boxes to draft.
    await page.getByTestId("wf-view-boxes").click();
    const station = page.getByTestId("wireframe-station");
    await station.waitFor();
    const boxes = station.locator(".wf-box");
    assert.equal(await boxes.count(), 0);
    await station.locator(".wf-stamp").first().click();
    await station.locator(".wf-stamp").nth(1).click();
    assert.equal(await boxes.count(), 2, "two boxes drafted");
    // The server save is refused (503): the draft is local only, never synced.
    await page.waitForFunction(() => /here only|Not saved/.test(document.querySelector('[data-testid="wf-sync"]')?.textContent ?? ""));
    await openOverview(page);
    await assertOnTop(page.getByTestId("boring-done-lanes-toggle"), "Done fold over Wireframe");
    assert.equal(await station.count(), 1, "Wireframe kept mounted while the overview shows");
    assert.equal(await station.isVisible(), false);
    await page.getByRole("button", { name: "Back to Cockpit", exact: true }).click();
    await station.waitFor();
    assert.equal(await boxes.count(), 2, "draft back after Back to Cockpit");
    await openOverview(page);
    await page.getByTestId("boring-done-lanes-toggle").waitFor();
    await page.locator("#station-tab-wireframe").click();
    await station.waitFor();
    await assertOnTop(station, "Wireframe from its button");
    assert.equal(await boxes.count(), 2, "draft back after the station button");
  });
});
