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
  return `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));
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

// withBrowserSession starts workTimeoutMs after slot acquisition so queue waits never consume the test budget (idea-4522 / idea-4939 / idea-4947).
test("idea-3574 (c): phone worker link while /api/teams is pending shows neutral loading state", { skip }, async (t) => {
  const holdTeams = Promise.withResolvers();
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    try {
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

      assert.equal(loading.dotExists, true, "health dot must remain visible while teams are loading");
      assert.equal(loading.dotIsOk, false, `must not show green live dot while teams are loading (got dotExists=${loading.dotExists}, dotIsOk=${loading.dotIsOk})`);
      assert.ok(!loading.workerHeadText.includes("rn-w1"), `must not show raw id rn-w1 as title while loading (got ${JSON.stringify(loading.workerHeadText)})`);
      assert.ok(!loading.bodyText.includes("That worker isn't running anymore."), `must not claim worker is gone while loading (got ${JSON.stringify(loading.emptyText)})`);
      assert.match(loading.emptyText, /Loading…/, `should show neutral loading message (got ${JSON.stringify(loading.emptyText)})`);

      holdTeams.resolve();
      await page.getByTestId("phone-worker-head").waitFor({ timeout: 10_000 });
      await page.locator(".drawer-shell").waitFor({ timeout: 10_000 });
      assert.match(await page.getByTestId("phone-worker-head").innerText(), /Desk1 · Worker one/);
      assert.equal(await page.getByTestId("phone-health-dot").evaluate((el) => el.classList.contains("ok")), true, "live dot appears once teams load");
    } finally {
      holdTeams.resolve();
    }
  });
});

test("idea-3574 (c)/idea-3612: once teams load, a missing worker in a known project opens Overlord with finished note; when /api/teams fails, never claim gone", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    // Loaded & genuinely missing worker in a known project -> Overlord chat with finished note (idea-3612), no raw id, stale agent param cleared.
    const { page: p1 } = await openPage({
      routeHandlers: baseRoutes((r) => r.fulfill({ json: TEAMS_REGISTRY })),
      url: `${baseUrl}/?team=vibesquad&agent=rn-ghost`,
      contextOptions: { viewport: { width: 390, height: 844 } },
      initScript: initScript(AGENTS),
    });
    const note1 = p1.getByTestId("phone-worker-finished-note");
    await note1.waitFor({ timeout: 10_000 });
    assert.equal(await note1.getAttribute("role"), "status");
    assert.match(await note1.innerText(), /That worker has finished\. Showing Overlord\./);
    assert.equal(await note1.getByRole("button", { name: "Dismiss" }).count(), 1, "finished note must be dismissible");
    assert.match(await p1.getByTestId("phone-squad-pill").innerText(), /VibeSquad/);
    assert.equal(await p1.getByTestId("phone-cockpit").getAttribute("data-surface"), "overlord");
    assert.equal(await p1.locator("#shell-v2-phone-tab-chat").getAttribute("aria-selected"), "true");
    assert.equal(await p1.locator(".drawer-shell").isVisible(), true, "Overlord chat must be visible as the landing screen");
    assert.equal(await p1.getByTestId("phone-worker-head").count(), 0);
    assert.equal(await p1.getByTestId("phone-empty").count(), 0);
    assert.equal(await p1.getByText("That worker isn't running anymore.").count(), 0);
    assert.ok(!(await p1.locator("body").innerText()).includes("rn-ghost"), "gone worker view must hide raw id");
    assert.equal(new URL(p1.url()).search, "?team=vibesquad", "gone worker redirect must clear stale agent param");
    await p1.close();

    // Failed /api/teams -> must NOT claim worker is gone or finished; shows error + Retry + visible non-green health dot.
    const { page: p2 } = await openPage({
      routeHandlers: baseRoutes((r) => r.fulfill({ status: 500, json: { error: "boom" } })),
      url: `${baseUrl}/?team=vibesquad&agent=rn-w1`,
      contextOptions: { viewport: { width: 390, height: 844 } },
      initScript: initScript(AGENTS),
    });
    await p2.getByTestId("phone-cockpit").waitFor({ timeout: 10_000 });
    await p2.waitForTimeout(800);
    const failed = await p2.evaluate(() => ({
      dotExists: !!document.querySelector('[data-testid="phone-health-dot"]'),
      dotIsOk: !!document.querySelector('[data-testid="phone-health-dot"]')?.classList.contains("ok"),
      pillText: document.querySelector('[data-testid="phone-squad-pill"]')?.textContent?.trim() ?? "",
      workerHeadText: document.querySelector('[data-testid="phone-worker-head"]')?.textContent?.trim() ?? "",
      finishedNoteExists: !!document.querySelector('[data-testid="phone-worker-finished-note"]'),
      bodyText: document.body.innerText,
    }));
    assert.equal(failed.dotExists, true, "health dot must remain visible when /api/teams fails");
    assert.equal(failed.dotIsOk, false, "no live dot when /api/teams fails");
    assert.equal(failed.pillText, "Can't reach projects", `header pill shows error (got ${JSON.stringify(failed.pillText)})`);
    assert.ok(!failed.workerHeadText.includes("rn-w1"), `no raw id when /api/teams fails (got ${JSON.stringify(failed.workerHeadText)})`);
    assert.equal(failed.finishedNoteExists, false, "must not show finished-worker note when /api/teams fails");
    assert.ok(!failed.bodyText.includes("That worker isn't running anymore."), "must not claim worker is gone when /api/teams fails");
    assert.ok(!failed.bodyText.includes("That worker has finished."), "must not claim worker has finished when /api/teams fails");
    assert.ok(failed.bodyText.includes("Couldn't load your projects. Check the connection, then Retry projects."), `must show teams error message (got ${JSON.stringify(failed.bodyText)})`);
    await p2.close();
  });
});

test("idea-3574 (e): phone Forward returns to worker chat with Back to Decide; Back/Forward/Back and Buddy/Overlord work", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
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
    await page.waitForTimeout(100);
    const focusAfterBack = await page.evaluate(() => {
      const el = document.activeElement;
      return { tag: el?.tagName ?? "", testId: el?.getAttribute("data-testid") ?? "", cls: el?.className ?? "", text: el?.textContent?.trim() ?? "" };
    });
    assert.notEqual(focusAfterBack.tag, "BODY", `Back to Decide must not leave focus on BODY (got ${JSON.stringify(focusAfterBack)})`);
    assert.notEqual(focusAfterBack.testId, "phone-cockpit", `Back to Decide must not focus bare phone-cockpit (got ${JSON.stringify(focusAfterBack)})`);
    assert.ok(!["INPUT", "TEXTAREA"].includes(focusAfterBack.tag), `Back to Decide must not open keyboard (got ${JSON.stringify(focusAfterBack)})`);
    assert.match(focusAfterBack.cls, /boring-one-decide-title/, `Back to Decide should focus Decide heading (got ${JSON.stringify(focusAfterBack)})`);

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
      focusTag: document.activeElement?.tagName ?? "",
      focusTestId: document.activeElement?.getAttribute("data-testid") ?? "",
    }));
    assert.match(afterFwd1.url, /agent=rn-w1/, `Forward must keep agent=rn-w1 (got ${afterFwd1.url})`);
    assert.equal(afterFwd1.deskVisible, false, "Forward must leave Decide");
    assert.equal(afterFwd1.backText, "← Back to Decide", `Forward must restore Back to Decide (got ${JSON.stringify(afterFwd1.backText)})`);
    assert.match(afterFwd1.workerHead ?? "", /Desk1 · Worker one/);
    assert.equal(afterFwd1.focusTestId, "phone-back-decide", `Forward to worker must focus Back button (got ${afterFwd1.focusTag}/${afterFwd1.focusTestId})`);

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
  test(`idea-3545 (4): phone header buttons are >=44px tall with no overflow at ${width}px wide`, { skip }, async (t) => {
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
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

test("M1: failed /api/teams shows Retry (>=44px) on worker link and plain /, recovers via Retry and auto-refresh, and keeps loaded content on later refresh failure", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    // 1. Worker link: fail first, tap Retry (44px+) after server recovers -> shows linked worker chat.
    let fail = true;
    let teamsHits = 0;
    const { page: p1 } = await openPage({
      routeHandlers: baseRoutes((r) => {
        teamsHits++;
        if (fail) return r.fulfill({ status: 500, json: { error: "boom" } });
        return r.fulfill({ json: TEAMS_REGISTRY });
      }),
      url: `${baseUrl}/?team=vibesquad&agent=rn-w1`,
      contextOptions: { viewport: { width: 390, height: 844 } },
      initScript: initScript(AGENTS),
    });
    const retryBtn1 = p1.getByTestId("phone-empty").getByRole("button", { name: "Retry" });
    await retryBtn1.waitFor({ timeout: 10_000 });
    const box1 = await retryBtn1.boundingBox();
    assert.ok(box1 && box1.height >= 44, `Retry button height ${box1?.height}px < 44px`);
    assert.match(await p1.getByTestId("phone-empty").innerText(), /Couldn't load your projects\. Check the connection, then Retry projects\./);
    assert.equal(await p1.getByTestId("phone-health-dot").isVisible(), true, "health dot visible on failure");
    assert.equal(await p1.getByTestId("phone-health-dot").evaluate((el) => el.classList.contains("ok")), false, "health dot not green on failure");

    const hitsBeforeRetry = teamsHits;
    fail = false;
    await retryBtn1.click();
    await p1.locator(".drawer-shell").waitFor({ timeout: 10_000 });
    assert.ok(teamsHits > hitsBeforeRetry, "clicking Retry must fetch /api/teams again");
    assert.match(await p1.getByTestId("phone-worker-head").innerText(), /Desk1 · Worker one/);
    assert.equal(await p1.getByTestId("phone-health-dot").evaluate((el) => el.classList.contains("ok")), true, "health dot turns green on recovery");

    // Later refresh failure keeps loaded content visible (never replaced with error).
    fail = true;
    await p1.evaluate(() => window.dispatchEvent(new Event("focus")));
    await p1.waitForTimeout(400);
    assert.equal(await p1.locator(".drawer-shell").isVisible(), true, "loaded worker chat must remain visible after refresh failure");
    assert.ok(!(await p1.locator("body").innerText()).includes("Couldn't load your projects."), "must not replace loaded content with error");
    await p1.close();

    // 2. Plain /: fail shows error + Retry (>=44px) + visible non-green health dot, and auto-refresh recovery clears error.
    let plainFail = true;
    const { page: p2 } = await openPage({
      routeHandlers: baseRoutes((r) => {
        if (plainFail) return r.fulfill({ status: 500, json: { error: "boom" } });
        return r.fulfill({ json: TEAMS_REGISTRY });
      }),
      url: `${baseUrl}/`,
      contextOptions: { viewport: { width: 390, height: 844 } },
      initScript: initScript(AGENTS),
    });
    const retryBtn2 = p2.getByTestId("phone-teams-error").getByRole("button", { name: "Retry" });
    await retryBtn2.waitFor({ timeout: 10_000 });
    const box2 = await retryBtn2.boundingBox();
    assert.ok(box2 && box2.height >= 44, `plain / Retry button height ${box2?.height}px < 44px`);
    assert.equal(await p2.getByTestId("phone-squad-pill").innerText(), "Can't reach projects");
    assert.equal(await p2.getByTestId("phone-health-dot").isVisible(), true, "health dot visible on plain / failure");
    assert.equal(await p2.getByTestId("phone-health-dot").evaluate((el) => el.classList.contains("ok")), false, "health dot not green on plain / failure");
    // App's own retry / focus refresh recovers without clicking Retry.
    plainFail = false;
    await p2.evaluate(() => window.dispatchEvent(new Event("focus")));
    await p2.waitForFunction(() => document.querySelector('[data-testid="phone-squad-pill"]')?.textContent?.includes("VibeSquad"), null, { timeout: 10_000 });
    assert.ok(!(await p2.locator("body").innerText()).includes("Couldn't load your projects."), "error clears once app refresh succeeds");
    assert.equal(await p2.getByTestId("phone-teams-error").count(), 0, "teams error strip clears once app refresh succeeds");
    assert.equal(await p2.getByRole("button", { name: "Retry projects" }).count(), 0, "Retry projects button clears once app refresh succeeds");
    assert.equal(await p2.getByTestId("phone-health-dot").evaluate((el) => el.classList.contains("ok")), true);
    await p2.close();
  });
});

test("m3: worker gone opened from Decide points to Back to Decide and shows Worker not found", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let agents = [...AGENTS];
    const { page } = await openPage({
      routeHandlers: baseRoutes((r) => r.fulfill({ json: TEAMS_REGISTRY })),
      url: `${baseUrl}/?team=vibesquad`,
      contextOptions: { viewport: { width: 390, height: 844 } },
      initScript: initScript(agents),
    });
    await page.getByRole("tab", { name: /Needs you/i }).click();
    const row = page.getByTestId("decide-waiting-in-chat-rn-w1");
    await row.waitFor({ timeout: 10_000 });
    await row.getByRole("button", { name: /Open chat/ }).click();
    await page.getByTestId("phone-worker-head").waitFor({ timeout: 10_000 });
    assert.equal(await page.getByTestId("phone-back-decide").innerText(), "← Back to Decide");

    // Push a missing agent while preserving phoneWorkerFromDecide state.
    await page.evaluate(() => {
      history.replaceState({ phoneWorkerFromDecide: true }, "", "/?team=vibesquad&agent=rn-ghost");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    const empty = page.getByTestId("phone-empty");
    await empty.waitFor({ timeout: 10_000 });
    assert.match(await empty.innerText(), /Tap Back to Decide to pick another\./);
    assert.match(await page.getByTestId("phone-worker-head").innerText(), /Worker not found/);
    assert.ok(!(await page.getByTestId("phone-worker-head").innerText()).includes("rn-ghost"));
    await page.close();
  });
});

test("m2: popstate does not steal focus from the composer while typing", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: baseRoutes((r) => r.fulfill({ json: TEAMS_REGISTRY })),
      url: `${baseUrl}/?team=vibesquad&agent=rn-w1`,
      contextOptions: { viewport: { width: 390, height: 844 } },
      initScript: initScript(AGENTS),
    });
    await page.locator(".drawer-shell").waitFor({ timeout: 10_000 });
    const textarea = page.locator("textarea").first();
    await textarea.waitFor({ timeout: 10_000 });
    await textarea.focus();
    await page.evaluate(() => {
      // Popstate firing with the same active agent while user types in composer.
      history.replaceState(null, "", "/?team=vibesquad&agent=rn-w1#stay");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await page.waitForTimeout(150);
    const activeTag = await page.evaluate(() => document.activeElement?.tagName ?? "");
    assert.equal(activeTag, "TEXTAREA", `popstate must not steal focus from composer (got ${activeTag})`);
    await page.close();
  });
});

// Two squads: the worker chat is in VibeSquad, Other is the one switched to.
const TWO_TEAMS = {
  folders: [],
  teams: [
    ...TEAMS_REGISTRY.teams,
    { id: "other", name: "Other", color: "#55aaff", paths: [], lanes: [{ id: "hub", name: "Hub", hub: true, state: "pinned" }] },
  ],
};
const TWO_TEAM_AGENTS = [...AGENTS, { ...base, id: "rn-other-lead", title: "Overlord", status: "idle", labels: { team: "other", lane: "hub", role: "lead" } }];
const openTwoTeams = (openPage, baseUrl, search) => openPage({
  routeHandlers: baseRoutes((r) => r.fulfill({ json: TWO_TEAMS })),
  url: baseUrl + search,
  contextOptions: { viewport: { width: 390, height: 844 } },
  initScript: initScript(TWO_TEAM_AGENTS),
});
const openWorkerFromDecide = async (page) => {
  await page.getByRole("tab", { name: /Needs you/i }).click();
  await page.getByTestId("decide-waiting-in-chat-rn-w1").getByRole("button", { name: /Open chat/ }).click();
  await page.getByTestId("phone-worker-head").waitFor({ timeout: 10_000 });
  await page.waitForTimeout(200);
};

test("phone: switching squad with a worker chat open goes to that squad and stays there", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openTwoTeams(openPage, baseUrl, "/?team=vibesquad");
    await openWorkerFromDecide(page);
    const before = await page.evaluate(() => history.length);
    const pill = page.getByTestId("phone-squad-pill");
    const pickSquad = async (name) => {
      await pill.click();
      await page.getByTestId("phone-squad-menu").getByRole("option", { name }).click();
      await page.waitForTimeout(400);
    };
    // The squad already on screen: the chat stays.
    await pickSquad(/VibeSquad/);
    assert.equal(await page.getByTestId("phone-worker-head").count(), 1);
    await pickSquad(/Other/);
    assert.match(await pill.innerText(), /Other/);
    assert.equal(await page.getByTestId("phone-worker-head").count(), 0);
    assert.equal(new URL(page.url()).search, "?team=other");
    assert.equal(await page.evaluate(() => history.length), before + 1, "one history entry for the switch");
    // Back returns to the worker chat and its squad.
    await page.goBack();
    await page.getByTestId("phone-worker-head").waitFor({ timeout: 10_000 });
    assert.match(await pill.innerText(), /VibeSquad/);
  });
});

test("phone: closing a worker chat takes its history entry with it, so the next Back is not dead", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openTwoTeams(openPage, baseUrl, "/?team=vibesquad");
    await page.getByTestId("phone-cockpit").waitFor({ timeout: 10_000 });
    await page.waitForTimeout(300);
    await openWorkerFromDecide(page);
    // Two taps in one go close it once.
    await page.getByTestId("phone-back-decide").evaluate((b) => { b.click(); b.click(); });
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    await page.waitForTimeout(300);
    assert.equal(await page.getByTestId("phone-worker-head").count(), 0);
    assert.equal(new URL(page.url()).searchParams.get("agent"), null);
    // The chat is one step ahead, not left behind as a duplicate of Decide.
    await page.goForward();
    await page.getByTestId("phone-worker-head").waitFor({ timeout: 10_000 });
    await page.getByTestId("phone-back-decide").click();
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    await page.close();

    // A cold link has nothing of ours behind it: closing stays on the page.
    const { page: cold } = await openTwoTeams(openPage, baseUrl, "/?team=vibesquad&agent=rn-w1");
    await cold.getByTestId("phone-worker-head").waitFor({ timeout: 10_000 });
    await cold.getByTestId("phone-back-decide").click();
    await cold.waitForTimeout(300);
    assert.equal(await cold.getByTestId("phone-worker-head").count(), 0);
    assert.equal(new URL(cold.url()).search, "?team=vibesquad");
  });
});

test("idea-3661: Phone Decide shows load-error heading instead of 0 asks and 320px pill never truncates", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    for (const skin of ["off", "final-mock"]) {
      const { page } = await openPage({
        routeHandlers: [
          ["**/api/teams", (r) => r.fulfill({ status: 500, json: { error: "boom" } })],
          ["**/api/decisions*", (r) => r.fulfill({ json: { decisions: [], items: [] } })],
          ["**/api/proposals*", (r) => r.fulfill({ json: { proposals: [] } })],
          ["**/api/scheduler/status*", (r) => r.fulfill({ json: { running: false, paused: false, lanes: {} } })],
          ["**/api/config*", (r) => r.fulfill({ json: { hostLabel: "Home PC", role: "owner", localReadOnly: false } })],
          ["**/api/agents*", (r) => r.fulfill({ json: { agents: [] } })],
        ],
        url: `${baseUrl}/?team=vibesquad&view=decisions`,
        contextOptions: { viewport: { width: 320, height: 844 } },
        initScript: `localStorage.setItem("vs.skin", ${JSON.stringify(skin)});localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));`,
      });
      await page.getByTestId("phone-cockpit").waitFor({ timeout: 10_000 });
      await page.getByTestId("one-decide-count").waitFor({ timeout: 10_000 });
      await page.waitForTimeout(300);
      const res = await page.evaluate(() => {
        const heading = document.querySelector('[data-testid="one-decide-count"]');
        const pill = document.querySelector('[data-testid="phone-squad-pill"]');
        const pillRect = pill?.getBoundingClientRect();
        return {
          headingText: heading?.textContent?.trim() ?? "",
          headingIsZero: Boolean(heading?.classList.contains("is-zero")),
          pillText: pill?.textContent?.trim() ?? "",
          pillScrollW: pill?.scrollWidth ?? 0,
          pillClientW: pill?.clientWidth ?? 0,
          pillHeight: pillRect?.height ?? 0,
          docScrollW: document.documentElement.scrollWidth,
          innerW: window.innerWidth,
        };
      });
      assert.equal(res.headingIsZero, false, `skin=${skin}: heading must not use is-zero style`);
      assert.doesNotMatch(res.headingText, /\b0\b/, `skin=${skin}: heading must not report 0 when projects failed to load (got ${JSON.stringify(res.headingText)})`);
      assert.match(res.headingText, /couldn't load/i, `skin=${skin}: heading should say couldn't load (got ${JSON.stringify(res.headingText)})`);
      assert.equal(res.pillText, "Can't reach projects", `skin=${skin}: pill text`);
      assert.ok(res.pillScrollW <= res.pillClientW + 1, `skin=${skin}: 320px pill truncated (${res.pillScrollW} > ${res.pillClientW})`);
      assert.ok(res.pillHeight >= 44, `skin=${skin}: 320px pill height ${res.pillHeight}px < 44px`);
      assert.ok(res.docScrollW <= res.innerW + 1, `skin=${skin}: 320px horizontal overflow (${res.docScrollW} > ${res.innerW})`);
      await page.close();
    }
  });
});
