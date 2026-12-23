// idea-3574 (c), (e), and idea-3545 (4): Phone deep-link loading state,
// browser Back/Forward returning to worker/Buddy/Overlord chats with Back to Decide,
// and 44px phone header buttons without overflow at 390 and 320 wide.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const NOW = Date.now();
const base = { provider: "claude", cwd: "/workspace/project" };
const lab = (lane, role, extra = {}) => ({ team: "vibesquad", lane, role, ...extra });

const TEAMS_REGISTRY = {
  folders: [],
  teams: [
    {
      id: "vibesquad",
      name: "VibeSquad",
      color: "#b07cf5",
      paths: [],
      lanes: [
        { id: "hub", name: "Hub", hub: true, state: "pinned" },
        { id: "desk", name: "Desk Redesign", state: "pinned" },
        { id: "art", name: "Art direction", state: "pinned" },
      ],
    },
  ],
};

const AGENTS = [
  { ...base, id: "rn-overlord", title: "Overlord", status: "idle", labels: lab("hub", "lead") },
  { ...base, id: "rn-desk-buddy", title: "Desk Buddy", status: "idle", labels: lab("desk", "brainstorm") },
  { ...base, id: "rn-desk-lead", title: "Desk Lead", status: "idle", labels: lab("desk", "lead") },
  {
    ...base,
    id: "rn-w1",
    title: "Desk1 · Worker one",
    status: "idle",
    pendingPermissions: [{ requestId: "p1", toolName: "Bash", input: { command: "ls" } }],
    attention: { tone: "permission", reason: "Needs approval" },
    labels: lab("desk", "worker", { feature: "Worker one" }),
  },
];

const DECISIONS = [
  { id: "d-1", squad: "vibesquad", lane: "desk", ask: "Ship the probe build?", decides: "Controls probe shipping.", kind: "yesno", lean: "B: Hold", alts: ["A: Ship now", "B: Hold"], ts: NOW },
  { id: "d-2", squad: "vibesquad", lane: "art", ask: "Extra ask?", kind: "yesno", lean: "Yes", alts: ["No"], ts: NOW },
];

function initScript(agents = AGENTS) {
  return `localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));
    window.EventSource = class {
      constructor() {
        setTimeout(() => {
          this.onopen && this.onopen();
          this.onmessage({ data: JSON.stringify({ kind: "connected" }) });
          this.onmessage({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(agents)} }) });
        }, 0);
      }
      close() {}
    };`;
}

function baseRoutes(teamsHandler) {
  return [
    ["**/api/teams", teamsHandler],
    ["**/api/auth/status", (r) => r.fulfill({ json: { localAccess: "owner", role: "owner" } })],
    [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
    ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
    ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
    ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
    ["**/__vibesquad/scheduler/status*", (r) => r.fulfill({ json: { projects: { vibesquad: { waveNumber: 2 } }, work: [], laneNext: {}, promises: [] } })],
    [/\/__vibesquad\/leave(?:\?|$)/, (r) => r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: false }] } })],
    [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
    ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: DECISIONS } })],
    [/\/__vibesquad\/proposals(?:\/pending)?(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, items: [], proposals: [] } })],
    [/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({ json: { entries: [], hasOlder: false } })],
  ];
}

test("idea-3574 (c): phone worker link while /api/teams is pending shows neutral loading state", { skip, timeout: 60_000 }, async (t) => {
  const holdTeams = Promise.withResolvers();
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: baseRoutes(async (r) => {
        await holdTeams.promise;
        return r.fulfill({ json: TEAMS_REGISTRY });
      }),
      url: `${baseUrl}/?team=vibesquad&agent=rn-w1`,
      contextOptions: { viewport: { width: 390, height: 844 } },
      initScript: initScript(AGENTS),
    });

    await page.getByTestId("phone-cockpit").waitFor({ timeout: 10_000 });
    await page.waitForTimeout(800);

    const loading = await page.evaluate(() => {
      const dot = document.querySelector('[data-testid="phone-health-dot"]');
      const workerHead = document.querySelector('[data-testid="phone-worker-head"]');
      const squadPill = document.querySelector('[data-testid="phone-squad-pill"]');
      const empty = document.querySelector('[data-testid="phone-empty"]');
      return {
        dotExists: !!dot,
        dotIsOk: dot ? dot.classList.contains("ok") : false,
        workerHeadText: workerHead?.textContent?.trim() ?? "",
        squadPillText: squadPill?.textContent?.trim() ?? "",
        emptyText: empty?.textContent?.trim() ?? "",
        bodyText: document.body.innerText,
      };
    });

    assert.equal(loading.dotIsOk, false, `must not show green live dot while teams are loading (got dotExists=${loading.dotExists}, dotIsOk=${loading.dotIsOk})`);
    assert.ok(!loading.workerHeadText.includes("rn-w1"), `must not show raw id rn-w1 as title while loading (got ${JSON.stringify(loading.workerHeadText)})`);
    assert.ok(!loading.bodyText.includes("That worker isn't running anymore."), `must not claim worker is gone while loading (got ${JSON.stringify(loading.emptyText)})`);
    assert.match(loading.emptyText, /Loading…/, `should show neutral loading message (got ${JSON.stringify(loading.emptyText)})`);

    holdTeams.resolve();
    await page.getByTestId("phone-worker-head").waitFor({ timeout: 10_000 });
    await page.locator(".drawer-shell").waitFor({ timeout: 10_000 });
    assert.match(await page.getByTestId("phone-worker-head").innerText(), /Desk1 · Worker one/);
    assert.equal(await page.getByTestId("phone-health-dot").evaluate((el) => el.classList.contains("ok")), true, "live dot appears once teams load");
  });
});

test("idea-3574 (c): once teams load, a missing worker shows gone message; when /api/teams fails, never claim gone", { skip, timeout: 60_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    // Loaded & genuinely missing worker -> present gone message.
    const { page: p1 } = await openPage({
      routeHandlers: baseRoutes((r) => r.fulfill({ json: TEAMS_REGISTRY })),
      url: `${baseUrl}/?team=vibesquad&agent=rn-ghost`,
      contextOptions: { viewport: { width: 390, height: 844 } },
      initScript: initScript(AGENTS),
    });
    const empty1 = p1.getByTestId("phone-empty");
    await empty1.waitFor({ timeout: 10_000 });
    assert.match(await empty1.innerText(), /That worker isn't running anymore\./);
    await p1.close();

    // Failed /api/teams -> must NOT claim worker is gone.
    const { page: p2 } = await openPage({
      routeHandlers: baseRoutes((r) => r.fulfill({ status: 500, json: { error: "boom" } })),
      url: `${baseUrl}/?team=vibesquad&agent=rn-w1`,
      contextOptions: { viewport: { width: 390, height: 844 } },
      initScript: initScript(AGENTS),
    });
    await p2.getByTestId("phone-cockpit").waitFor({ timeout: 10_000 });
    await p2.waitForTimeout(800);
    const failed = await p2.evaluate(() => ({
      dotIsOk: !!document.querySelector('[data-testid="phone-health-dot"]')?.classList.contains("ok"),
      workerHeadText: document.querySelector('[data-testid="phone-worker-head"]')?.textContent?.trim() ?? "",
      bodyText: document.body.innerText,
    }));
    assert.equal(failed.dotIsOk, false, "no live dot when /api/teams fails");
    assert.ok(!failed.workerHeadText.includes("rn-w1"), `no raw id when /api/teams fails (got ${JSON.stringify(failed.workerHeadText)})`);
    assert.ok(!failed.bodyText.includes("That worker isn't running anymore."), "must not claim worker is gone when /api/teams fails");
    await p2.close();
  });
});

test("idea-3574 (e): phone Forward returns to worker chat with Back to Decide; Back/Forward/Back and Buddy/Overlord work", { skip, timeout: 60_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: baseRoutes((r) => r.fulfill({ json: TEAMS_REGISTRY })),
      url: `${baseUrl}/?team=vibesquad`,
      contextOptions: { viewport: { width: 390, height: 844 } },
      initScript: initScript(AGENTS),
    });

    await page.getByTestId("phone-cockpit").waitFor({ timeout: 10_000 });
    await page.getByRole("tab", { name: /Needs you/i }).click();
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });

    // Open waiting worker from Decide.
    const row = page.getByTestId("decide-waiting-in-chat-rn-w1");
    await row.waitFor({ timeout: 10_000 });
    await row.getByRole("button", { name: /Open chat/ }).click();
    await page.getByTestId("phone-worker-head").waitFor({ timeout: 10_000 });
    assert.equal(await page.getByTestId("phone-back-decide").innerText(), "← Back to Decide");
    assert.match(page.url(), /agent=rn-w1/);

    // Back -> Decide.
    await page.goBack();
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    assert.match(page.url(), /view=decisions/);

    // Forward -> worker chat WITH Back to Decide.
    await page.goForward();
    await page.waitForTimeout(600);
    const afterFwd1 = await page.evaluate(() => ({
      url: location.href,
      deskVisible: (() => {
        const d = document.querySelector('[data-testid="boring-decision-desk"]');
        return d ? d.getBoundingClientRect().height > 0 && !d.closest("[hidden]") : false;
      })(),
      workerHead: document.querySelector('[data-testid="phone-worker-head"]')?.textContent?.trim() ?? null,
      backText: document.querySelector('[data-testid="phone-back-decide"]')?.textContent?.trim() ?? null,
    }));
    assert.match(afterFwd1.url, /agent=rn-w1/, `Forward must keep agent=rn-w1 (got ${afterFwd1.url})`);
    assert.equal(afterFwd1.deskVisible, false, "Forward must leave Decide");
    assert.equal(afterFwd1.backText, "← Back to Decide", `Forward must restore Back to Decide (got ${JSON.stringify(afterFwd1.backText)})`);
    assert.match(afterFwd1.workerHead ?? "", /Desk1 · Worker one/);

    // Back again -> Decide.
    await page.goBack();
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    assert.match(page.url(), /view=decisions/);

    // Forward again -> worker chat with Back to Decide.
    await page.goForward();
    await page.waitForTimeout(600);
    assert.match(page.url(), /agent=rn-w1/);
    assert.equal(await page.getByTestId("phone-back-decide").innerText(), "← Back to Decide");

    // Back again -> Decide, then test Back/Forward to a Buddy and Overlord chat entry.
    await page.goBack();
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });

    // Forward to a Buddy chat (?team=vibesquad&agent=rn-desk-buddy)
    await page.evaluate(() => {
      history.pushState(null, "", "/?team=vibesquad&agent=rn-desk-buddy");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await page.getByTestId("phone-worker-head").waitFor({ timeout: 10_000 });
    assert.match(await page.getByTestId("phone-worker-head").innerText(), /Desk Buddy/);
    await page.goBack();
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    await page.goForward();
    await page.waitForTimeout(400);
    assert.match(page.url(), /agent=rn-desk-buddy/, `Forward to Buddy must keep agent=rn-desk-buddy (got ${page.url()})`);
    assert.match(await page.getByTestId("phone-worker-head").innerText(), /Desk Buddy/);

    // Forward to an Overlord chat (?team=vibesquad&agent=rn-overlord)
    await page.goBack();
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    await page.evaluate(() => {
      history.pushState(null, "", "/?team=vibesquad&agent=rn-overlord");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await page.getByTestId("phone-worker-head").waitFor({ timeout: 10_000 });
    assert.match(await page.getByTestId("phone-worker-head").innerText(), /Overlord/);
    await page.goBack();
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    await page.goForward();
    await page.waitForTimeout(400);
    assert.match(page.url(), /agent=rn-overlord/, `Forward to Overlord must keep agent=rn-overlord (got ${page.url()})`);
    assert.match(await page.getByTestId("phone-worker-head").innerText(), /Overlord/);
    await page.close();
  });
});

for (const width of [390, 320]) {
  test(`idea-3545 (4): phone header buttons are >=44px tall with no overflow at ${width}px wide`, { skip, timeout: 60_000 }, async (t) => {
    await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        routeHandlers: baseRoutes((r) => r.fulfill({ json: TEAMS_REGISTRY })),
        url: `${baseUrl}/?team=vibesquad&agent=rn-w1`,
        contextOptions: { viewport: { width, height: 844 } },
        initScript: initScript(AGENTS),
      });
      await page.getByTestId("phone-worker-head").waitFor({ timeout: 10_000 });
      await page.waitForTimeout(300);

      const m = await page.evaluate(() => {
        const pill = document.querySelector('[data-testid="phone-squad-pill"]');
        const back = document.querySelector('[data-testid="phone-back-decide"]');
        const bar = document.querySelector(".phone-bar");
        const head = document.querySelector('[data-testid="phone-worker-head"]');
        return {
          vw: innerWidth,
          docSw: document.documentElement.scrollWidth,
          barSw: bar?.scrollWidth ?? 0,
          barCw: bar?.clientWidth ?? 0,
          headSw: head?.scrollWidth ?? 0,
          headCw: head?.clientWidth ?? 0,
          pillH: pill ? pill.getBoundingClientRect().height : 0,
          backH: back ? back.getBoundingClientRect().height : 0,
        };
      });

      assert.ok(m.pillH >= 44, `phone-squad-pill height ${m.pillH}px < 44px at ${width}px`);
      assert.ok(m.backH >= 44, `phone-back-decide height ${m.backH}px < 44px at ${width}px`);
      assert.ok(m.docSw <= m.vw, `document overflow at ${width}px: ${m.docSw} > ${m.vw}`);
      assert.ok(m.barSw <= m.barCw + 1, `phone-bar overflow at ${width}px: ${m.barSw} > ${m.barCw}`);
      assert.ok(m.headSw <= m.headCw + 1, `phone-worker-head overflow at ${width}px: ${m.headSw} > ${m.headCw}`);

      // Also verify the longer "← Back to Decide" label at the same width.
      await page.getByRole("tab", { name: /Needs you/i }).click();
      await page.getByTestId("decide-waiting-in-chat-rn-w1").getByRole("button", { name: /Open chat/ }).click();
      await page.getByTestId("phone-worker-head").waitFor({ timeout: 10_000 });
      const m2 = await page.evaluate(() => {
        const back = document.querySelector('[data-testid="phone-back-decide"]');
        const head = document.querySelector('[data-testid="phone-worker-head"]');
        return {
          text: back?.textContent?.trim() ?? "",
          backH: back ? back.getBoundingClientRect().height : 0,
          headSw: head?.scrollWidth ?? 0,
          headCw: head?.clientWidth ?? 0,
          docSw: document.documentElement.scrollWidth,
          vw: innerWidth,
        };
      });
      assert.equal(m2.text, "← Back to Decide");
      assert.ok(m2.backH >= 44, `Back to Decide height ${m2.backH}px < 44px at ${width}px`);
      assert.ok(m2.docSw <= m2.vw, `document overflow with Back to Decide at ${width}px: ${m2.docSw} > ${m2.vw}`);
      assert.ok(m2.headSw <= m2.headCw + 1, `phone-worker-head overflow with Back to Decide at ${width}px: ${m2.headSw} > ${m2.headCw}`);
    });
  });
}
