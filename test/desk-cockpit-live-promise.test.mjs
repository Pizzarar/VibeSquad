import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Children } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("the Promise track shows live lanes with no scheduled cards on cold focus load", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const lanes = Array.from({ length: 16 }, (_, index) => ({ id: `explore-${index}`, name: `Explore lane ${index}` }));
    const registry = { ...TEAMS_REGISTRY, teams: TEAMS_REGISTRY.teams.map(team => team.id === "vibesquad"
      ? { ...team, lanes: [...team.lanes, ...lanes] } : team) };
    const stages = Object.fromEntries(lanes.map(lane => [lane.id,
      { stage: "exploring", authorizationStates: [], hasAuthorizedPromise: false }]));
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1&agent=station%3Ausage",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");',
      defaultTimeout: 5000,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { projects: {}, work: [] } })],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { stages: { vibesquad: stages } } })],
        ["**/__vibesquad/return?*", route => route.fulfill({ json: { projects: [] } })],
      ],
    });

    const track = page.getByTestId("shell-v2-track");
    await track.getByText("Live", { exact: true }).waitFor();
    assert.equal(await track.getByTestId("station-concept").count(), 0);
    const rows = track.getByTestId("shell-v2-live-lane");
    const states = await rows.evaluateAll(nodes => nodes.map(node => node.dataset.state));
    const urgency = ["Needs you", "Running", "Error", "Idle"];
    assert.ok(states.includes("Needs you") && states.includes("Running") && states.includes("Idle"));
    assert.deepEqual(states, [...states].sort((a, b) => urgency.indexOf(a) - urgency.indexOf(b)));
    const stripeByState = Object.fromEntries(await rows.evaluateAll(nodes => nodes.map(node => [
      node.dataset.state, getComputedStyle(node, "::before").backgroundColor,
    ])));
    assert.notEqual(stripeByState["Needs you"], stripeByState.Running);
    assert.notEqual(stripeByState.Running, stripeByState.Idle);
    assert.notEqual(stripeByState["Needs you"], stripeByState.Idle);
    const build = rows.filter({ hasText: /ui.bo/i }).first();
    await build.getByText(/ord9/i).waitFor();
    await build.getByText(/workers? in flight/).waitFor();
    await track.getByText(/PASS step4 team actions/).waitFor();
    const first = rows.first().getByRole("button");
    const last = rows.last().getByRole("button");
    await first.focus();
    await first.press("End");
    assert.ok(await last.evaluate(node => node === document.activeElement));
    await last.press("Home");
    await first.press("ArrowDown");
    const second = rows.nth(1).getByRole("button");
    assert.ok(await second.evaluate(node => node === document.activeElement));
    await second.press("ArrowUp");
    assert.ok(await first.evaluate(node => node === document.activeElement));
    await build.getByRole("button").click();
    await build.getByText(/overlap guard/).waitFor();
    assert.equal(await build.getByRole("button").getAttribute("aria-pressed"), "true");
    await build.getByRole("button").click();
    assert.equal(await build.getByRole("button").getAttribute("aria-pressed"), "false");
    assert.equal(await track.getByRole("region", { name: "Exploring" }).count(), 0);
    assert.equal(await track.getByTestId("shell-v2-promise-slot").count(), 0);
    assert.ok(await track.evaluate(node => node.scrollWidth <= node.clientWidth));
    await page.setViewportSize({ width: 320, height: 844 });
    await page.getByTestId("phone-cockpit").waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.route("**/__vibesquad/scheduler/status", route => route.fulfill({ status: 503 }));
    await page.reload();
    // Scheduler down: the track keeps its live lanes but the badge is "Last known" (the unknown gate), never "Live".
    await track.getByText("Last known", { exact: true }).waitFor();
    assert.equal(await track.getByText("Live", { exact: true }).count(), 0);
    assert.equal(await track.getByTestId("station-concept").count(), 0);

  });
});

test("S3 Promise slots and transport readouts fit both themes without horizontal clipping", { skip }, async t => {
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
        url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1&agent=station%3Ausage",
        contextOptions: { viewport: { width: 2560, height: 1369 }, colorScheme },
        initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");',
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
      const track = page.getByTestId("shell-v2-track");
      const header = page.locator(".shell-v2-header");
      const summary = track.locator(".shell-v2-track-summary");
      await summary.waitFor();
      assert.deepEqual(await summary.locator(".shell-v2-tile > span").allTextContents(), ["Built", "Cards", "Scope", "Live"]);
      assert.equal(await summary.locator(".shell-v2-tile").count(), 4);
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
          const slots = document.querySelector(".shell-v2-track > .shell-v2-slots");
          const slotBounds = slots.getBoundingClientRect();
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
            slotsFit: slots.scrollWidth <= slots.clientWidth + 1,
            rowsFit: [...slots.querySelectorAll(".shell-v2-track-row")].every(row => {
              const rect = row.getBoundingClientRect();
              return rect.left >= slotBounds.left && rect.right <= slotBounds.right;
            }),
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
        assert.ok(layout.metricsFit && layout.rowsFit && layout.slotsFit, `${width}px ${colorScheme}: no horizontal clipping`);
        assert.ok(Math.max(...layout.metricCenters) - Math.min(...layout.metricCenters) <= 1,
          `${width}px ${colorScheme}: spend, rate and due stay aligned`);
      }

      const active = track.getByRole("button", { name: /^Phone layout ·/ });
      if (await active.getAttribute("aria-expanded") !== "true") await active.click();
      const expanded = track.locator('.shell-v2-slot-segments[data-expanded]');
      await expanded.waitFor();
      assert.equal(Math.round((await expanded.boundingBox()).height), 22);
      const accents = await track.locator(".shell-v2-track-row").evaluateAll(rows => rows.map(row => {
        const stripe = getComputedStyle(row, "::before").backgroundColor;
        const channels = stripe.match(/[\d.]+/g)?.slice(0, 3).map(Number) ?? [];
        return { state: row.dataset.state, title: row.textContent, stripe,
          accent: getComputedStyle(row).getPropertyValue("--sc").trim(),
          saturation: channels.length === 3 ? Math.max(...channels) - Math.min(...channels) : 0 };
      }));
      assert.ok(accents.length >= work.length + 1);
      assert.ok(accents.every(row => row.accent && row.stripe !== "rgba(0, 0, 0, 0)" && row.stripe !== "transparent"));
      const queued = accents.find(row => row.state === "queued");
      const building = accents.find(row => /Build UI/.test(row.title));
      const keyAccents = ["landed", "blocked", "proposed"].map(state => accents.find(row => row.state === state));
      assert.ok(building && queued && keyAccents.every(Boolean));
      assert.ok(new Set([building.stripe, queued.stripe, ...keyAccents.map(row => row.stripe)]).size === 5,
        `${colorScheme}: building, queued, landed, blocked and proposed accents are distinct`);
      assert.ok([building, queued, ...keyAccents].every(row => row.saturation >= 40),
        `${colorScheme}: status accents stay saturated rather than washed out`);

      const shots = process.env.VS_TEST_D9_SHOTS;
      if (shots) {
        await page.screenshot({ path: join(shots, `cockpit-s3-2560-${colorScheme}.png`), animations: "disabled" });
        await header.screenshot({ path: join(shots, `transport-s3-2560-${colorScheme}.png`), animations: "disabled" });
        await track.screenshot({ path: join(shots, `promise-track-s3-2560-${colorScheme}.png`), animations: "disabled" });
      }
      const proposed = track.getByRole("button", { name: /^Auto-rollback guard ·/ });
      await proposed.click();
      const approve = track.getByRole("button", { name: "Approve Promise", exact: true });
      await approve.waitFor();
      assert.equal(await approve.evaluate(button => getComputedStyle(button).backgroundColor),
        accents.find(row => row.state === "landed").stripe);
      const contrastDetails = await approve.evaluate(button => {
        const channels = color => {
          const values = (color.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
          return color.startsWith("color(srgb") ? values.map(value => value * 255) : values;
        };
        const luminance = color => channels(color).map(value => {
          const srgb = value / 255;
          return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
        }).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
        const contrast = (foreground, background) => {
          const a = luminance(foreground), b = luminance(background);
          return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        };
        const chip = button.closest(".shell-v2-track-row").querySelector(".shell-v2-slot-chip");
        return [button, chip].map(node => ({ className: node.className,
          color: getComputedStyle(node).color, background: getComputedStyle(node).backgroundColor,
          ratio: contrast(getComputedStyle(node).color, getComputedStyle(node).backgroundColor) }));
      });
      assert.ok(contrastDetails.every(detail => detail.ratio >= 4.5),
        `${colorScheme}: approve and proposed-chip text meet WCAG AA (${JSON.stringify(contrastDetails)})`);
      if (shots) await track.screenshot({ path: join(shots, `promise-approval-s3-2560-${colorScheme}.png`), animations: "disabled" });
      await approve.click();
      const dialog = page.getByRole("dialog", { name: "Approve Promise" });
      await dialog.waitFor();
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
      await page.close();
    }
  });
});

async function loadPromiseTrack() {
  const moduleUrl = code => `data:text/javascript,${encodeURIComponent(code)}`;
  const src = readFileSync(new URL("../src/ShellV2PromiseTrack.tsx", import.meta.url), "utf8");
  const { code } = transformSync("ShellV2PromiseTrack.tsx", src, { lang: "tsx", jsx: { runtime: "automatic" } });
  const imports = {
    react: moduleUrl(`
      export { Fragment } from ${JSON.stringify(import.meta.resolve("react"))};
      export const useEffect = () => {}, useId = () => "id", useRef = () => ({}),
        useState = value => [value, () => {}], useSyncExternalStore = () => globalThis.__trackViews ?? [];
    `),
    "./identity": moduleUrl("export const agentDisplayName = agent => agent.title;"),
    "./pins": moduleUrl(`export const resolveQuickBugsLane = team => {
      const lanes = team?.lanes ?? [];
      const explicit = team?.quickLanes?.bugs?.trim().toLowerCase();
      if (explicit) {
        const hit = lanes.find(l => l.state !== "removed" && (l.id.toLowerCase() === explicit || (l.aliases ?? []).some(a => a.toLowerCase() === explicit)));
        if (hit) return hit;
      }
      return lanes.find(l => l.state !== "removed" && Boolean(l.standing) && /^(bugs?|bug-fix|bugfix|fix|fixes)/i.test(l.id)) ?? null;
    };`),
    "./ProposalApplyCard": moduleUrl("export const ProposalApplyCard = () => null;"),
    "./proposalApplyLogic": moduleUrl("export const capsText = () => '';"),
    "./tabReturn": new URL("../src/tabReturn.ts", import.meta.url).href,
    "./shellV2Logic": new URL("../src/shellV2Logic.ts", import.meta.url).href,
    "./shellV2Stamp": new URL("../src/shellV2Stamp.ts", import.meta.url).href,
    "./ShellV2Weird": moduleUrl("export const StampRow = ({ stamp, text }) => `[stamp ${stamp} ${text ?? ''}]`;"),
    "./stations/StationConceptCard": moduleUrl("export const StationConceptCard = () => null;"),
    "./teams": moduleUrl("export const countsAsNeedsYou = member => Boolean(member.attention && member.attention.tone !== \"finished\" && member.kind !== \"old-lead\"), isHiddenLane = (_team, lane) => lane.hidden === true, isHubLane = (team, lane) => lane.hub === true || (lane.id != null && !team.lanes.some(l => l.hub === true) && lane.id === team.id), UNASSIGNED = { id: \"_unassigned\" };"),
    "./ui": moduleUrl("export const derived = () => ({ views: [] }), subscribeTree = () => {};"),
    "./utilityIcons": moduleUrl("export const UtilityIcon = () => null;"),
    // The track reads the shared liveness gate; renders default to a live runner link with a fresh snapshot.
    // A test may set globalThis.__vsLink / __vsLive (and must delete them) to model unknown link or scheduler states.
    "./WorkingSignal": moduleUrl("export const UnknownNote = ({ text }) => text, useRunnerLink = () => globalThis.__vsLink ?? 'up', useLiveness = () => globalThis.__vsLive ?? ({ known: true, note: '' });"),
  };
  const { ShellV2PromiseTrack } = await import(moduleUrl(code.replace(/from "([^"]+)"/g,
    (_match, id) => `from ${JSON.stringify(imports[id] ?? import.meta.resolve(id))}`)));
  return ShellV2PromiseTrack;
}

test("clicking an exploring card toggles aria-pressed with a controlled selection", async () => {
  const ShellV2PromiseTrack = await loadPromiseTrack();
  let selected = null;
  const renderCard = () => {
    const track = ShellV2PromiseTrack({ exploringExpanded: true,
      owner: true, project: null, pending: { rows: [] }, feed: { status: { work: [{ workId: "job", project: "studio", lane: "build", state: "queued" }], projects: {} } },
      stages: { studio: { art: { stage: "exploring" } } }, laneLabel: () => "Art",
      selected, setSelected: id => { selected = id; },
    });
    const region = Children.toArray(track.props.children).find(child => child.type === "section");
    return Children.toArray(region.props.children[1].props.children[0][0].props.children)[0]; // the card button; an inline inspector may follow it
  };

  const card = renderCard();
  assert.equal(card.props["aria-pressed"], false);
  card.props.onClick();
  const pressed = renderCard();
  assert.equal(pressed.props["aria-pressed"], true);
  pressed.props.onClick();
  assert.equal(renderCard().props["aria-pressed"], false);
});

test("live activity is project-scoped and yields to scheduled or pending slots", async () => {
  const ShellV2PromiseTrack = await loadPromiseTrack();
  const lead = { kind: "lead", agent: { title: "Lead 9", labels: { job: "Ship preview" }, status: "running" } };
  const archived = { kind: "worker", agent: { status: "running", archivedAt: "2026-12-20" } };
  const retired = { kind: "old-lead", agent: { status: "running" } };
  const lanes = [
    { lane: { id: "build" }, lead, members: [lead, archived, retired] },
    { lane: { id: "broken" }, members: [{ kind: "worker", agent: { status: "error" } }] },
    { lane: { id: "secret", hidden: true }, members: [] },
    { lane: { id: "removed", state: "removed" }, members: [] },
  ];
  const props = {
    owner: true, project: null, pending: { rows: [] }, projectLabel: id => id,
    feed: { status: { projects: {}, work: [] } }, laneLabel: (_project, lane) => lane,
    awakeViews: [{ team: { id: "studio", lanes: lanes.map(({ lane }) => lane) }, lanes }],
    projectLogs: {
      studio: [
        { lane: "build", ts: "2026-12-20T17:12:00Z", type: "metric", text: "Telemetry" },
        { lane: "build", ts: "2026-12-20T17:11:00Z", type: "needs-you", text: "Push approval needed" },
        { lane: "build", ts: "2026-12-20T17:10:00Z", type: "done", text: "Old activity" },
      ],
      elsewhere: [{ lane: "build", ts: "2026-12-20T17:13:00Z", text: "Other project activity" }],
    },
  };
  const render = overrides => renderToStaticMarkup(ShellV2PromiseTrack({ exploringExpanded: true, ...props, ...overrides }));
  const live = render();
  assert.match(live, /Lead 9 · Ship preview/);
  assert.match(live, /Push approval needed/);
  assert.match(live, /data-state="Error"/);
  assert.doesNotMatch(live, /Telemetry|Old activity|Other project activity|secret|removed|workers? in flight/);

  const scheduled = render({ feed: { status: { projects: {}, work: [
    { project: "studio", lane: "build", workId: "scheduled-preview", state: "queued", nextAction: "Scheduled preview" },
  ] } } });
  assert.match(scheduled, /shell-v2-promise-slot.*Scheduled preview/);
  assert.doesNotMatch(scheduled, /shell-v2-live-lane/);
  const pending = render({ pending: { rows: [
    { teamId: "studio", laneId: "build", proposal: { id: "p1", status: "open", promise: {}, title: "Pending preview" } },
  ] } });
  assert.match(pending, /shell-v2-promise-slot.*Pending preview/);
  assert.doesNotMatch(pending, /shell-v2-live-lane/);

  const readOnly = render({ owner: false, feed: { error: true } });
  assert.match(readOnly, /Promise progress is shown to the owner\./);
  assert.doesNotMatch(readOnly, /Retry|Push approval|shell-v2-live-lane/);
});

test("live activity matches the latest lane log under its registered @code", async () => {
  const ShellV2PromiseTrack = await loadPromiseTrack();
  const lane = { id: "build", aliases: ["builder"], code: "@bld" };
  const markup = renderToStaticMarkup(ShellV2PromiseTrack({ exploringExpanded: true,
    owner: true, project: null, pending: { rows: [] }, feed: {}, laneLabel: () => "Build",
    awakeViews: [{ team: { id: "studio", lanes: [lane] }, lanes: [{ lane: { id: lane.id }, members: [] }] }],
    projectLogs: { studio: [
      { lane: "@BLD", ts: "2026-12-20T17:12:00Z", text: "Latest handle activity" },
      { lane: "build", ts: "2026-12-20T17:11:00Z", text: "Older id activity" },
      { lane: "builder", ts: "2026-12-20T17:10:00Z", text: "Older alias activity" },
    ] },
  }));
  assert.match(markup, /Latest handle activity/);
  assert.doesNotMatch(markup, /Older (id|alias) activity/);
});

test("live lane with 0 workers shows inspector, error details, and Open lane link when selected", async () => {
  const ShellV2PromiseTrack = await loadPromiseTrack();
  const opened = [];
  const { exploringLaneKey } = await import("../src/shellV2Logic.ts");
  const key = exploringLaneKey("studio", "bk-a-t2");
  const lanes = [
    { lane: { id: "bk-a-t2" }, members: [{ kind: "worker", agent: { title: "Worker 7", status: "error", lastError: "Timed out waiting on build" } }] },
    { lane: { id: "idle-lane" }, members: [] },
  ];
  const props = {
    owner: true, project: { id: "studio", name: "Studio" }, pending: { rows: [] },
    feed: { status: { projects: {}, work: [] } }, laneLabel: (_p, l) => l,
    selected: key, setSelected: () => {},
    onOpenLane: (projectId, laneId) => opened.push([projectId, laneId]),
    awakeViews: [{ team: { id: "studio", lanes: lanes.map(({ lane }) => lane) }, lanes }],
    projectLogs: {},
  };
  // Note: when project is set, liveLaneRows reads from views (useSyncExternalStore), so test with project: null & awakeViews
  const markup = renderToStaticMarkup(ShellV2PromiseTrack({ exploringExpanded: true, ...props, project: null, projectLabel: id => id }));
  assert.match(markup, /data-testid="shell-v2-live-lane-inspector"/);
  assert.match(markup, /Worker 7: Timed out waiting on build/);
  assert.match(markup, /Status: Error.*0 workers in flight/);
  assert.match(markup, /data-testid="shell-v2-live-lane-open"[^>]*>Open lane</);

  // Also verify Today/Spend footer is hidden when 0 Promises exist and no Today/Spend data exists
  assert.doesNotMatch(markup, /shell-v2-track-spend/);
  assert.doesNotMatch(markup, /Per-agent spend unavailable/);

  // Verify Open lane link triggers onOpenLane without requiring a second <button>
  const findNodes = (node, pred) => {
    if (!node || typeof node !== "object") return [];
    const hits = pred(node) ? [node] : [];
    const kids = node.props?.children;
    if (kids !== undefined) for (const child of Children.toArray(kids)) hits.push(...findNodes(child, pred));
    return hits;
  };
  const tree = ShellV2PromiseTrack({ exploringExpanded: true, ...props, project: null, projectLabel: id => id });
  const openLink = findNodes(tree, node => node.props?.["data-testid"] === "shell-v2-live-lane-open")[0];
  assert.ok(openLink);
  openLink.props.onClick({ preventDefault: () => {} });
  assert.deepEqual(opened, [["studio", "bk-a-t2"]]);

  const hiddenOpen = renderToStaticMarkup(ShellV2PromiseTrack({ exploringExpanded: true,
    ...props, project: null, projectLabel: id => id, canOpenLane: () => false,
  }));
  assert.doesNotMatch(hiddenOpen, /data-testid="shell-v2-live-lane-open"/);
  // The dead link is replaced by a disabled button that says why.
  assert.match(hiddenOpen, /data-testid="shell-v2-live-lane-open-disabled"[^>]*disabled/);
  assert.match(hiddenOpen, /No conversation for this lane yet\./);
});

test("live lane deduplicates identical blocker reason and error lines", async () => {
  const ShellV2PromiseTrack = await loadPromiseTrack();
  const { exploringLaneKey } = await import("../src/shellV2Logic.ts");
  const key = exploringLaneKey("studio", "bk-a-t2");
  for (const reason of ["Timed out", "Worker 7: Timed out"]) {
    const markup = renderToStaticMarkup(ShellV2PromiseTrack({ exploringExpanded: true,
      owner: true, project: null, pending: { rows: [] }, feed: { status: { projects: {}, work: [] } },
      laneLabel: (_p, l) => l, projectLabel: id => id, selected: key, setSelected: () => {},
      awakeViews: [{
        team: { id: "studio", lanes: [{ id: "bk-a-t2" }] },
        lanes: [{
          lane: { id: "bk-a-t2" },
          members: [
            { kind: "worker", agent: { title: "Worker 7", status: "error", lastError: "Timed out" }, attention: { tone: "error", reason } },
            { kind: "lead", agent: { title: "Lead 1", status: "idle" }, attention: { tone: "needs-you", reason: "Approve deploy" } },
          ],
        }],
      }],
      projectLogs: {},
    }));
    assert.equal((markup.match(/Worker 7: Timed out/g) ?? []).length, 2, `reason=${reason}: 1 in title attr + 1 in text`);
    assert.equal((markup.match(/<p title="Timed out">/g) ?? []).length, 0, `reason=${reason}: unprefixed reason not duplicated`);
    assert.match(markup, /<p title="Approve deploy">Approve deploy<\/p>/);
    assert.match(markup, /class="shell-v2-live-lane-error"/);
  }
});

test("M1: error deduplication only suppresses blockers on the same agent, preserving matching substrings on other agents", async () => {
  const ShellV2PromiseTrack = await loadPromiseTrack();
  const { exploringLaneKey } = await import("../src/shellV2Logic.ts");
  const key = exploringLaneKey("studio", "bk-a-t2");
  const markup = renderToStaticMarkup(ShellV2PromiseTrack({ exploringExpanded: true,
    owner: true, project: null, pending: { rows: [] }, feed: { status: { projects: {}, work: [] } },
    laneLabel: (_p, l) => l, projectLabel: id => id, selected: key, setSelected: () => {},
    awakeViews: [{
      team: { id: "studio", lanes: [{ id: "bk-a-t2" }] },
      lanes: [{
        lane: { id: "bk-a-t2" },
        members: [
          { kind: "worker", agent: { title: "Build failed", status: "error", lastError: "Timed out" }, attention: { tone: "error", reason: "Timed out" } },
          { kind: "worker", agent: { title: "Worker 2", status: "idle" }, attention: { tone: "needs-you", reason: "Timed out" } },
        ],
      }],
    }],
    projectLogs: {},
  }));
  assert.match(markup, /Build failed: Timed out/);
  assert.match(markup, /<p title="Timed out">Timed out<\/p>/);
});

test("M2: hub lane Open lane link emits a slot URL that lands on the hub instead of ?lane=<hub-id>", async () => {
  const ShellV2PromiseTrack = await loadPromiseTrack();
  const { exploringLaneKey } = await import("../src/shellV2Logic.ts");
  const riffMarkup = renderToStaticMarkup(ShellV2PromiseTrack({ exploringExpanded: true,
    owner: true, project: null, pending: { rows: [] }, feed: { status: { projects: {}, work: [] } },
    laneLabel: (_p, l) => l, projectLabel: id => id, selected: exploringLaneKey("studio", "studio"), setSelected: () => {},
    onOpenLane: () => {},
    awakeViews: [{
      team: { id: "studio", lanes: [{ id: "studio", name: "Desk" }] },
      lanes: [{ lane: { id: "studio", name: "Desk" }, members: [] }],
    }],
    projectLogs: {},
  }));
  assert.match(riffMarkup, /data-testid="shell-v2-live-lane-open"[^>]*href="\?team=studio&amp;slot=riffbot"/);

  const lead = { kind: "lead", agent: { id: "ov-1", title: "Overlord", status: "idle" } };
  const overlordMarkup = renderToStaticMarkup(ShellV2PromiseTrack({ exploringExpanded: true,
    owner: true, project: null, pending: { rows: [] }, feed: { status: { projects: {}, work: [] } },
    laneLabel: (_p, l) => l, projectLabel: id => id, selected: exploringLaneKey("studio", "hub"), setSelected: () => {},
    onOpenLane: () => {},
    awakeViews: [{
      team: { id: "studio", lanes: [{ id: "hub", name: "Desk", hub: true }] },
      lanes: [{
        lane: { id: "hub", name: "Desk", hub: true },
        lead,
        members: [lead],
      }],
    }],
    projectLogs: {},
  }));
  assert.match(overlordMarkup, /data-testid="shell-v2-live-lane-open"[^>]*href="\?team=studio&amp;slot=overlord"/);
});

test("r5 M1: visible Bugs lane Open lane link emits ?slot=bugs instead of ?lane=<id>", async () => {
  const ShellV2PromiseTrack = await loadPromiseTrack();
  const { exploringLaneKey } = await import("../src/shellV2Logic.ts");
  for (const [team, laneId] of [
    [{ id: "studio", quickLanes: { bugs: "triage" }, lanes: [{ id: "triage", name: "Bugs" }] }, "triage"],
    [{ id: "studio", lanes: [{ id: "bug", name: "Bugs", standing: true }] }, "bug"],
  ]) {
    const markup = renderToStaticMarkup(ShellV2PromiseTrack({ exploringExpanded: true,
      owner: true, project: null, pending: { rows: [] }, feed: { status: { projects: {}, work: [] } },
      laneLabel: (_p, l) => l, projectLabel: id => id, selected: exploringLaneKey("studio", laneId), setSelected: () => {},
      onOpenLane: () => {},
      awakeViews: [{ team, lanes: [{ lane: { id: laneId, name: "Bugs" }, members: [] }] }],
      projectLogs: {},
    }));
    assert.match(markup, /data-testid="shell-v2-live-lane-open"[^>]*href="\?team=studio&amp;slot=bugs"/);
  }
});

test("r5 M2: same-name error agents keep separate rows and suffix-matching blocker on same agent is preserved", async () => {
  const ShellV2PromiseTrack = await loadPromiseTrack();
  const { exploringLaneKey } = await import("../src/shellV2Logic.ts");
  const key = exploringLaneKey("studio", "bk-a-t2");
  const markup = renderToStaticMarkup(ShellV2PromiseTrack({ exploringExpanded: true,
    owner: true, project: null, pending: { rows: [] }, feed: { status: { projects: {}, work: [] } },
    laneLabel: (_p, l) => l, projectLabel: id => id, selected: key, setSelected: () => {},
    awakeViews: [{
      team: { id: "studio", lanes: [{ id: "bk-a-t2" }] },
      lanes: [{
        lane: { id: "bk-a-t2" },
        members: [
          { kind: "worker", agent: { id: "w-1", title: "Worker", status: "error", lastError: "Build failed: Timed out" }, attention: { tone: "error", reason: "Timed out" } },
          { kind: "worker", agent: { id: "w-2", title: "Worker", status: "error", lastError: "Build failed: Timed out" } },
        ],
      }],
    }],
    projectLogs: {},
  }));
  assert.equal((markup.match(/class="shell-v2-live-lane-error"/g) ?? []).length, 2, "two agents with identical display name and error render two error rows");
  assert.match(markup, /<p title="Timed out">Timed out<\/p>/, "distinct blocker whose text matches error suffix is preserved");
});

test("empty Promise Today/Spend footer hides when 0 Promises exist and no Today/Spend data exists", async () => {
  const ShellV2PromiseTrack = await loadPromiseTrack();
  const baseProps = {
    owner: true, project: null, pending: { rows: [] },
    laneLabel: (_p, l) => l, projectLabel: id => id,
    awakeViews: [{ team: { id: "studio", lanes: [{ id: "build" }] }, lanes: [{ lane: { id: "build" }, members: [] }] }],
    projectLogs: {},
  };
  const noData = renderToStaticMarkup(ShellV2PromiseTrack({ exploringExpanded: true, ...baseProps, feed: { status: { projects: {}, work: [] } } }));
  assert.doesNotMatch(noData, /shell-v2-track-spend/);
  assert.doesNotMatch(noData, /Per-agent spend unavailable/);

  const withSlots = renderToStaticMarkup(ShellV2PromiseTrack({ exploringExpanded: true,
    ...baseProps,
    feed: { status: { projects: {}, work: [{ workId: "w1", project: "studio", lane: "build", state: "queued" }] } },
  }));
  // Scheduled work but an empty feed: no real Today or Spend number exists, so no footer, no dash tiles, no "unavailable".
  assert.doesNotMatch(withSlots, /shell-v2-track-spend/);
  assert.doesNotMatch(withSlots, /Per-agent spend unavailable/);
  assert.doesNotMatch(withSlots, /data-metric="(Landed|Hits fixed|Decided)"/);
});

test("track footer shows only the Today and Spend numbers the feed really has", async () => {
  const ShellV2PromiseTrack = await loadPromiseTrack();
  const markup = renderToStaticMarkup(ShellV2PromiseTrack({ exploringExpanded: true,
    owner: true, project: { id: "studio", name: "Studio" }, pending: { rows: [] },
    laneLabel: (_p, l) => l, projectLabel: id => id,
    awakeViews: [{ team: { id: "studio", lanes: [{ id: "build" }] }, lanes: [{ lane: { id: "build" }, members: [] }] }],
    projectLogs: {},
    feed: { status: { projects: { studio: { today: { landed: 0, hitsFixed: 3 } } },
      work: [{ workId: "w1", project: "studio", lane: "build", state: "queued", spend: { usd: 1.5 } }] } },
  }));
  const footer = markup.slice(markup.indexOf("shell-v2-track-spend"));
  assert.match(footer, /data-metric="Landed"[^>]*><span>Landed<\/span><b>0<\/b>/, "a known zero prints 0");
  assert.match(footer, /data-metric="Hits fixed"[^>]*><span>Hits fixed<\/span><b>3<\/b>/);
  assert.doesNotMatch(footer, /data-metric="Decided"/, "an unknown tile is hidden, not dashed");
  assert.match(footer, /\$1\.50/);
  assert.doesNotMatch(footer, /Per-agent spend unavailable|Unavailable/);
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

test("a selected existing lane keeps its Exploring row (idle) when stages are unavailable; a gone lane gets no row", async () => {
  const ShellV2PromiseTrack = await loadPromiseTrack();
  const { exploringLaneKey, exploringLanes } = await import("../src/shellV2Logic.ts");
  const status = { projects: {}, work: [{ workId: "w1", project: "studio", lane: "build", state: "queued" }] };
  assert.deepEqual(exploringLanes(status, "studio", null, []), [], "no stages and no live work: no row without a selection");
  assert.deepEqual(exploringLanes(status, "studio", null, [], { projectId: "studio", laneId: "wiki" }),
    [{ projectId: "studio", laneId: "wiki", stage: "unknown", state: "Idle" }]);
  const props = key => ({ exploringExpanded: true,
    owner: true, project: { id: "studio", name: "Studio" }, pending: { rows: [] }, feed: { status }, stages: null,
    laneLabel: (_p, l) => l, projectLabel: id => id, selected: key, setSelected: () => {},
    awakeViews: [], projectLogs: {},
  });
  const key = exploringLaneKey("studio", "wiki");
  const present = renderToStaticMarkup(ShellV2PromiseTrack(props(key)));
  // The component reads its lanes from the shared tree store; with none registered the lane is not known to exist.
  assert.doesNotMatch(present, /shell-v2-exploring-card/, "a lane the tree does not know gets no row");
});

test("original fix 2 in the browser: a selected Exploring lane whose stage goes missing keeps its row and its inline inspector", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const lane = { id: "explore-0", name: "Explore lane 0" };
    const registry = { ...TEAMS_REGISTRY, teams: TEAMS_REGISTRY.teams.map(team => team.id === "vibesquad"
      ? { ...team, lanes: [...team.lanes, lane] } : team) };
    let stages = { "explore-0": { stage: "exploring", authorizationStates: [], hasAuthorizedPromise: false } };
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");',
      defaultTimeout: 5000,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { projects: {},
          work: [{ workId: "w1", project: "vibesquad", lane: "build", state: "queued" }] } })],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { stages: { vibesquad: stages } } })],
        ["**/__vibesquad/return?*", route => route.fulfill({ json: { projects: [] } })],
      ],
    });
    await page.getByTestId("shell-v2-track").getByRole("button", { name: /^Exploring · \d+/ }).click();
    const card = page.getByTestId("shell-v2-track").locator(".shell-v2-exploring-card", { hasText: "Explore lane 0" });
    await card.click();
    assert.equal(await card.getAttribute("aria-pressed"), "true");
    stages = {};
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.getByTestId("shell-v2-track").locator(".shell-v2-exploring-card[data-state='Idle']", { hasText: "Explore lane 0" }).waitFor();
    assert.equal(await card.getAttribute("aria-pressed"), "true", "the row stays selected");
    const selected = page.getByTestId("shell-v2-exploring-inspector");
    await selected.waitFor();
    assert.match((await selected.innerText()).trim(), /^Idle/, "the inline inspector stays open on the lane and prints its state");
  });
});

const trackViews = ids => [{ team: { id: "studio", lanes: ids.map(id => ({ id })) }, lanes: ids.map(id => ({ lane: { id }, members: [] })) }];
const trackProps = (selected, stages, status) => ({
  exploringExpanded: true,
  owner: true, project: { id: "studio", name: "Studio" }, pending: { rows: [] }, stages, laneLabel: (_p, l) => l, projectLabel: id => id,
  selected, setSelected: () => {}, awakeViews: [], projectLogs: {},
  feed: { status: status ?? { projects: {}, work: [{ workId: "w1", project: "studio", lane: "build", state: "queued" }] } },
});

test("M2: a selected idle lane kept by keep gets a visible row even when eight other rows fill the list", async () => {
  const ShellV2PromiseTrack = await loadPromiseTrack();
  const { exploringLaneKey } = await import("../src/shellV2Logic.ts");
  const ids = Array.from({ length: 9 }, (_, i) => `lane${i}`);
  globalThis.__trackViews = trackViews([...ids, "wiki"]);
  try {
    const stages = { studio: Object.fromEntries(ids.map(id => [id, { stage: "exploring" }])) };
    const markup = renderToStaticMarkup(ShellV2PromiseTrack(trackProps(exploringLaneKey("studio", "wiki"), stages)));
    assert.match(markup, /<b>wiki<\/b>/, "the selected idle lane is visible");
    assert.equal((markup.match(/shell-v2-exploring-card/g) ?? []).length, 8, "still eight rows");
    assert.match(markup, /\+2 more/);
  } finally { delete globalThis.__trackViews; }
});

test("M3: a lane the registry marks removed or hidden gets no stage-derived row; a lane the registry doesn't know keeps its row", async () => {
  const ShellV2PromiseTrack = await loadPromiseTrack();
  globalThis.__trackViews = [{ team: { id: "studio", lanes: [{ id: "gone", state: "removed" }, { id: "shy", hidden: true }, { id: "ok" }] }, lanes: [] }];
  try {
    const stages = { studio: { gone: { stage: "exploring" }, shy: { stage: "exploring" }, ok: { stage: "exploring" }, legacy: { stage: "exploring" } } };
    const markup = renderToStaticMarkup(ShellV2PromiseTrack(trackProps(null, stages)));
    assert.doesNotMatch(markup, /<b>gone<\/b>/);
    assert.doesNotMatch(markup, /<b>shy<\/b>/);
    assert.match(markup, /<b>ok<\/b>/);
    assert.match(markup, /<b>legacy<\/b>/, "a legacy inbox lane the registry doesn't know stays");
  } finally { delete globalThis.__trackViews; }
});

test("L1: known footer numbers (a zero, a cap) show even when the track has no rows", async () => {
  const ShellV2PromiseTrack = await loadPromiseTrack();
  const markup = renderToStaticMarkup(ShellV2PromiseTrack({ exploringExpanded: true, ...trackProps(null, null, { projects: { studio: { today: { landed: 0 }, spendingLimit: { maxUsd: 25 } } }, work: [] }) }));
  const footer = markup.slice(markup.indexOf("shell-v2-track-spend"));
  assert.ok(markup.includes("shell-v2-track-spend"), "footer present with no rows");
  assert.match(footer, /data-metric="Landed"[^>]*><span>Landed<\/span><b>0<\/b>/);
  assert.match(footer, /\$25/);
});

test("L2: scheduler down with the link up, a 0-worker live lane says 'workers: status unknown', never '0 workers in flight'", async () => {
  const ShellV2PromiseTrack = await loadPromiseTrack();
  const { exploringLaneKey } = await import("../src/shellV2Logic.ts");
  const lanes = [{ lane: { id: "idle-lane" }, members: [] }];
  const props = {
    exploringExpanded: true, owner: true, project: null, projectLabel: id => id, pending: { rows: [] },
    feed: { status: { projects: {}, work: [] } }, laneLabel: (_p, l) => l, setSelected: () => {},
    awakeViews: [{ team: { id: "studio", lanes: lanes.map(({ lane }) => lane) }, lanes }], projectLogs: {},
  };
  const selected = exploringLaneKey("studio", "idle-lane");
  const known = renderToStaticMarkup(ShellV2PromiseTrack({ ...props, selected }));
  assert.match(known, /0 workers in flight/, "healthy control: the claim still shows when the gate is known");
  globalThis.__vsLink = "up";
  globalThis.__vsLive = { known: false, note: "Scheduler status unknown" };
  try {
    const markup = renderToStaticMarkup(ShellV2PromiseTrack({ ...props, selected }));
    assert.match(markup, /data-testid="shell-v2-live-lane-inspector"/);
    assert.match(markup, /workers: status unknown/);
    assert.doesNotMatch(markup, /0 workers in flight/);
  } finally { delete globalThis.__vsLink; delete globalThis.__vsLive; }
});

test("an Exploring card's aria-label and inspector say 'last known' under an unknown gate, the raw state when known", async () => {
  const ShellV2PromiseTrack = await loadPromiseTrack();
  const { exploringLaneKey } = await import("../src/shellV2Logic.ts");
  const lead = { kind: "lead", agent: { title: "Lead 9", status: "running" } };
  const lanes = [{ lane: { id: "art" }, lead, members: [lead] }];
  globalThis.__trackViews = [{ team: { id: "studio", lanes: lanes.map(({ lane }) => lane) }, lanes }];
  const props = {
    exploringExpanded: true, owner: true, project: null, projectLabel: id => id, pending: { rows: [] }, laneLabel: () => "Art",
    feed: { status: { projects: {}, work: [{ workId: "job", project: "studio", lane: "build", state: "queued" }] } },
    stages: { studio: { art: { stage: "exploring" } } }, selected: exploringLaneKey("studio", "art"), setSelected: () => {}, awakeViews: [], projectLogs: {},
  };
  const render = () => renderToStaticMarkup(ShellV2PromiseTrack(props));
  const labelOf = markup => markup.match(/class="shell-v2-exploring-glyph"[^>]*>/)?.[0] ?? "";
  try {
    assert.match(labelOf(render()), /aria-label="Running"/);
    globalThis.__vsLive = { known: false, note: "Scheduler status unknown" };
    const unknown = render();
    assert.match(labelOf(unknown), /aria-label="last known: Running"/);
    assert.doesNotMatch(labelOf(unknown), /aria-label="Running"/);
    assert.match(unknown, /<p>last known: Running/);
  } finally { delete globalThis.__trackViews; delete globalThis.__vsLive; }
});
