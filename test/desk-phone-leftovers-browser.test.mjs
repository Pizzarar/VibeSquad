// Browser regression tests for idea-3604 (PhoneCockpit retry focus, button border/label, Worker not found)
// and idea-3603 (Decide counts wording with 3 shown, 2 deferred, 4 proposals).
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
        { id: "alpha", name: "Alpha", state: "pinned" },
        { id: "beta", name: "Beta", state: "pinned" },
        { id: "gamma", name: "Gamma", state: "pinned" },
      ],
    },
  ],
};

const AGENTS = [
  { ...base, id: "rn-overlord", title: "Overlord", status: "idle", labels: lab("hub", "lead") },
  { ...base, id: "rn-alpha-lead", title: "Alpha Lead", status: "idle", labels: lab("alpha", "lead") },
];

function initScript(theme = "dark") {
  return `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":${JSON.stringify(theme)}}));
    window.EventSource = class {
      constructor() {
        setTimeout(() => {
          this.onopen && this.onopen();
          this.onmessage({ data: JSON.stringify({ kind: "connected" }) });
          this.onmessage({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(AGENTS)} }) });
        }, 0);
      }
      close() {}
    };`;
}

function makeRoutes({ teamsHandler, decisions = [], proposals = [] }) {
  return [
    ["**/api/auth/status", (r) => r.fulfill({ json: { localAccess: "owner", role: "owner", hostLabel: "Fixture PC" } })],
    ["**/api/teams", teamsHandler],
    ["**/api/profiles", (r) => r.fulfill({ json: { profiles: [] } })],
    ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
    ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
    ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
    ["**/__vibesquad/scheduler/status*", (r) => r.fulfill({ json: { ok: true, projects: {} } })],
    [/\/__vibesquad\/leave(?:\?|$)/, (r) => r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: false }] } })],
    [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
    ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: decisions } })],
    ["**/__vibesquad/proposals/find*", (r) => {
      const sp = new URL(r.request().url()).searchParams;
      if (sp.get("pending") === "1") {
        return r.fulfill({ json: { ok: true, items: proposals } });
      }
      const id = sp.get("proposalId");
      const found = proposals.find((p) => p.proposal.id === id);
      return found ? r.fulfill({ json: { ok: true, ...found } }) : r.fulfill({ status: 404, json: { ok: false, error: "not found" } });
    }],
    ["**/__vibesquad/waivers*", (r) => r.fulfill({ json: { ok: true, items: [] } })],
    [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
    ["**/__vibesquad/storybook*", (r) => r.fulfill({ json: { ok: false, missing: true } })],
    ["**/__vibesquad/usage*", (r) => r.fulfill({ json: { ok: true } })],
    ["**/runner/agents/*/timeline*", (r) => r.fulfill({ json: { entries: [], hasOlder: false } })],
  ];
}

test("idea-3604a: pressing Enter on Retry keeps focus off BODY during/after retry and lands on labelled target on success", { skip, timeout: 60_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let mode = "fail";
    let teamsHits = 0;
    let releaseRetry = null;
    const { page } = await openPage({
      routeHandlers: makeRoutes({
        teamsHandler: async (r) => {
          teamsHits++;
          if (mode === "hold-fail" || mode === "hold-ok") {
            await new Promise((res) => { releaseRetry = res; });
            if (mode === "hold-ok") return r.fulfill({ json: TEAMS_REGISTRY });
            return r.fulfill({ status: 500, json: { error: "still down" } });
          }
          if (mode === "ok") return r.fulfill({ json: TEAMS_REGISTRY });
          return r.fulfill({ status: 500, json: { error: "boom" } });
        },
      }),
      url: `${baseUrl}/?team=vibesquad`,
      contextOptions: { viewport: { width: 390, height: 844 } },
      initScript: initScript("dark"),
    });

    // Switch to Needs tab so the error strip (.phone-teams-error) is shown.
    await page.getByRole("tab", { name: /Needs you/i }).click();
    const strip = page.getByTestId("phone-teams-error");
    await strip.waitFor({ timeout: 10_000 });
    const retryBtn = strip.getByRole("button", { name: "Retry projects" });
    await retryBtn.focus();
    const hitsBefore = teamsHits;

    // 1. Enter while request hangs -> focus stays on button (not BODY), second Enter ignored.
    mode = "hold-fail";
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector('[data-testid="phone-teams-error"] button')?.getAttribute("aria-disabled") === "true", null, { timeout: 5_000 });
    const activeWhileBusy = await page.evaluate(() => ({
      tag: document.activeElement?.tagName,
      inStrip: Boolean(document.activeElement?.closest('[data-testid="phone-teams-error"]')),
      ariaDisabled: document.activeElement?.getAttribute("aria-disabled"),
    }));
    assert.equal(activeWhileBusy.tag, "BUTTON", `focus dropped to ${activeWhileBusy.tag}`);
    assert.equal(activeWhileBusy.inStrip, true, "focus must remain on Retry projects while running");
    assert.equal(activeWhileBusy.ariaDisabled, "true");

    await page.keyboard.press("Enter");
    await page.waitForTimeout(150);
    assert.equal(teamsHits, hitsBefore + 1, "second Enter while running must be ignored");

    // 2. Retry fails again -> focus remains on Retry projects.
    releaseRetry();
    await page.waitForFunction(() => !document.querySelector('[data-testid="phone-teams-error"] button')?.hasAttribute("aria-disabled"), null, { timeout: 5_000 });
    assert.equal(await page.evaluate(() => document.activeElement?.closest('[data-testid="phone-teams-error"]') !== null), true, "focus stays on Retry projects after failure");

    // 3. Retry succeeds and button disappears -> focus lands on a labelled element, not BODY.
    mode = "hold-ok";
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector('[data-testid="phone-teams-error"] button')?.getAttribute("aria-disabled") === "true", null, { timeout: 5_000 });
    releaseRetry();
    await strip.waitFor({ state: "detached", timeout: 10_000 });
    await page.waitForTimeout(100);
    const landed = await page.evaluate(() => {
      const el = document.activeElement;
      const label = el?.getAttribute("aria-label") || el?.textContent?.trim() || "";
      return { tag: el?.tagName, label };
    });
    assert.notEqual(landed.tag, "BODY", "focus must not drop to BODY when Retry succeeds");
    assert.ok(landed.label.length > 0, `focus target must be labelled (got ${JSON.stringify(landed)})`);
    await page.close();
  });
});

test("idea-3604b: .phone-teams-error button says 'Retry projects' with visible border in light and dark at 390 and 320", { skip, timeout: 60_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    for (const theme of ["dark", "light"]) {
      for (const width of [390, 320]) {
        const { page } = await openPage({
          routeHandlers: makeRoutes({ teamsHandler: (r) => r.fulfill({ status: 500, json: { error: "boom" } }) }),
          url: `${baseUrl}/?team=vibesquad`,
          contextOptions: { viewport: { width, height: 844 } },
          initScript: initScript(theme),
        });
        await page.getByRole("tab", { name: /Needs you/i }).click();
        const btn = page.getByTestId("phone-teams-error").locator(".btn");
        await btn.waitFor({ timeout: 10_000 });
        const info = await btn.evaluate((el) => {
          const cs = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return {
            text: el.textContent?.trim() ?? "",
            borderTopWidth: parseFloat(cs.borderTopWidth),
            borderTopStyle: cs.borderTopStyle,
            borderTopColor: cs.borderTopColor,
            height: r.height,
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
          };
        });
        assert.equal(info.text, "Retry projects", `${theme} ${width}: button label`);
        assert.ok(info.borderTopWidth >= 1, `${theme} ${width}: borderTopWidth=${info.borderTopWidth}`);
        assert.equal(info.borderTopStyle, "solid", `${theme} ${width}: borderTopStyle=${info.borderTopStyle}`);
        assert.notEqual(info.borderTopColor, "rgba(0, 0, 0, 0)", `${theme} ${width}: borderTopColor must be visible`);
        assert.notEqual(info.borderTopColor, "transparent", `${theme} ${width}: borderTopColor must be visible`);
        assert.ok(info.height >= 44, `${theme} ${width}: height=${info.height}`);
        assert.ok(info.scrollWidth <= info.innerWidth + 1, `${theme} ${width}: horizontal overflow ${info.scrollWidth} > ${info.innerWidth}`);
        await page.close();
      }
    }
  });
});

test("idea-3604c/idea-3612: missing linked worker in known project opens Overlord chat with finished note and no raw worker id", { skip, timeout: 60_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: makeRoutes({ teamsHandler: (r) => r.fulfill({ json: TEAMS_REGISTRY }) }),
      url: `${baseUrl}/?team=vibesquad&agent=rn-ghost`,
      contextOptions: { viewport: { width: 390, height: 844 } },
      initScript: initScript("dark"),
    });
    const note = page.getByTestId("phone-worker-finished-note");
    await note.waitFor({ timeout: 10_000 });
    assert.match(await note.innerText(), /That worker has finished\. Showing Overlord\./);
    assert.match(await page.getByTestId("phone-squad-pill").innerText(), /VibeSquad/);
    assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "overlord");
    assert.equal(await page.locator("#shell-v2-phone-tab-chat").getAttribute("aria-selected"), "true");
    assert.equal(await page.getByTestId("phone-worker-head").count(), 0);
    assert.equal(await page.getByText("That worker isn't running anymore.").count(), 0);
    const bodyText = await page.locator("body").innerText();
    assert.ok(!bodyText.includes("rn-ghost"), `raw worker id leaked in view: ${bodyText}`);
    await page.close();
  });
});

test("idea-3603: Decide counts wording names shown, deferred, and proposals summing to 9", { skip, timeout: 60_000 }, async (t) => {
  const ask = (id, mins) => ({
    id,
    squad: "vibesquad",
    lane: "alpha",
    kind: "answer",
    ask: `Question ${id}?`,
    ts: NOW - mins * 60_000,
  });
  const decisions = [
    // 2 yesno (non-creative, always prominent) + 1 creative shown = 3 shown, 2 creative deferred
    { ...ask("d-1", 50), kind: "yesno", lean: "Option A", alts: ["Option B"] },
    { ...ask("d-2", 40), kind: "yesno", lean: "Option B", alts: ["Option A"] },
    ask("d-3", 30),
    ask("d-4", 20),
    ask("d-5", 10),
  ];
  const proposals = [1, 2, 3, 4].map((n) => ({
    laneId: "alpha",
    authorizationState: "none",
    proposal: {
      id: `prop-0000000${n}`,
      title: `Proposal ${n}`,
      summary: `Summary ${n}`,
      status: "open",
      revision: 1,
      promise: { kind: "deliver", direction: `Ship ${n}`, spendingLimit: { maxUnits: 1 } },
    },
  }));
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: makeRoutes({ teamsHandler: (r) => r.fulfill({ json: TEAMS_REGISTRY }), decisions, proposals }),
      url: `${baseUrl}/?view=decisions`,
      contextOptions: { viewport: { width: 1280, height: 900 } },
      initScript: initScript("dark"),
    });
    await page.getByTestId("one-decide-count").waitFor({ timeout: 10_000 });
    await page.waitForFunction(() => document.querySelector('[data-testid="one-decide-count"]')?.textContent?.includes("9 items"), null, { timeout: 10_000 });

    const heading = (await page.getByTestId("one-decide-count").innerText()).trim();
    const meta = (await page.locator('[data-testid="boring-decision-feed"] .boring-decision-section-meta').first().innerText()).trim();
    const squadCount = (await page.getByTestId("boring-decision-squad-vibesquad").locator(".boring-decision-squad-count").innerText()).trim();

    assert.equal(heading, "9 items need you (5 asks, 4 proposals)");
    assert.match(meta, /9 items: 3 shown, 2 deferred, 4 proposals/, `feed meta must name all parts summing to 9 (got: ${meta})`);
    assert.match(squadCount, /3 decisions here \(9 total: 2 deferred, 4 proposals\)/, `project line must name deferred and proposals (got: ${squadCount})`);
    await page.close();
  });
});

test("m3: Decide feed line uses singular '1 ask' for one and keeps 'in view' when filtered", { skip, timeout: 60_000 }, async (t) => {
  const oneProposal = [{
    laneId: "alpha",
    authorizationState: "none",
    proposal: {
      id: "prop-00000011",
      title: "Single proposal",
      summary: "Summary",
      status: "open",
      revision: 1,
      promise: { kind: "deliver", direction: "Ship one", spendingLimit: { maxUnits: 1 } },
    },
  }];
  const twoTeamRegistry = {
    folders: [],
    teams: [
      ...TEAMS_REGISTRY.teams,
      {
        id: "other",
        name: "Other",
        color: "#3b82f6",
        paths: [],
        lanes: [
          { id: "hub", name: "Hub", hub: true, state: "pinned" },
          { id: "work", name: "Work", state: "pinned" },
        ],
      },
    ],
  };
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page: p1 } = await openPage({
      routeHandlers: makeRoutes({ teamsHandler: (r) => r.fulfill({ json: TEAMS_REGISTRY }), decisions: [], proposals: oneProposal }),
      url: `${baseUrl}/?view=decisions`,
      contextOptions: { viewport: { width: 1280, height: 900 } },
      initScript: initScript("dark"),
    });
    await p1.getByTestId("one-decide-count").waitFor({ timeout: 10_000 });
    await p1.waitForFunction(() => document.querySelector('[data-testid="one-decide-count"]')?.textContent?.includes("1 proposal"), null, { timeout: 10_000 });
    const meta1 = (await p1.locator('[data-testid="boring-decision-feed"] .boring-decision-section-meta').first().innerText()).trim();
    assert.match(meta1, /1 item: 0 shown, 1 proposal/, `single item must use singular "1 item" (got: ${meta1})`);
    await p1.close();

    const twoDecisions = [
      { id: "d-v", squad: "vibesquad", lane: "alpha", kind: "yesno", ask: "VS?", lean: "Yes", alts: ["No"], ts: NOW - 20_000 },
      { id: "d-o", squad: "other", lane: "work", kind: "yesno", ask: "Other?", lean: "Yes", alts: ["No"], ts: NOW - 10_000 },
    ];
    const { page: p2 } = await openPage({
      routeHandlers: [
        ...makeRoutes({ teamsHandler: (r) => r.fulfill({ json: twoTeamRegistry }), decisions: twoDecisions, proposals: [] })
          .filter(([pat]) => pat !== "**/__vibesquad/proposals/find*"),
        ["**/__vibesquad/proposals/find*", (r) => {
          const sp = new URL(r.request().url()).searchParams;
          if (sp.get("pending") === "1") {
            return r.fulfill({ json: { ok: true, items: sp.get("teamId") === "vibesquad" ? oneProposal : [] } });
          }
          const found = sp.get("teamId") === "vibesquad" ? oneProposal.find((p) => p.proposal.id === sp.get("proposalId")) : undefined;
          return found ? r.fulfill({ json: { ok: true, ...found } }) : r.fulfill({ status: 404, json: { ok: false, error: "not found" } });
        }],
      ],
      url: `${baseUrl}/?view=decisions`,
      contextOptions: { viewport: { width: 1280, height: 900 } },
      initScript: initScript("dark"),
    });
    await p2.getByTestId("one-decide-count").waitFor({ timeout: 10_000 });
    await p2.waitForFunction(() => document.querySelector('[data-testid="one-decide-count"]')?.textContent?.includes("3 items"), null, { timeout: 10_000 });
    await p2.getByTestId("boring-decision-pill-other").click();
    await p2.waitForFunction(() => document.querySelector('[data-testid="boring-decision-feed"] .boring-decision-section-meta')?.textContent?.includes("in view"), null, { timeout: 10_000 });
    const filteredMeta = (await p2.locator('[data-testid="boring-decision-feed"] .boring-decision-section-meta').first().innerText()).trim();
    assert.match(filteredMeta, /2 in view of 3 total: 1 shown, 1 proposal/, `filtered list must keep 'in view' (got: ${filteredMeta})`);
    await p2.close();
  });
});

test("m1: Chat tab .phone-empty Retry button says 'Retry projects' with visible border in light and dark at 390 and 320", { skip, timeout: 60_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    for (const theme of ["dark", "light"]) {
      for (const width of [390, 320]) {
        const { page } = await openPage({
          routeHandlers: makeRoutes({ teamsHandler: (r) => r.fulfill({ status: 500, json: { error: "boom" } }) }),
          url: `${baseUrl}/?team=vibesquad`,
          contextOptions: { viewport: { width, height: 844 } },
          initScript: initScript(theme),
        });
        const chatTab = page.getByRole("tablist", { name: "Cockpit", exact: true }).getByRole("tab", { name: "Chat", exact: true });
        await chatTab.waitFor({ timeout: 10_000 });
        await chatTab.click();
        const btn = page.getByTestId("phone-empty").locator(".btn");
        await btn.waitFor({ timeout: 10_000 });
        const info = await btn.evaluate((el) => {
          const cs = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return {
            text: el.textContent?.trim() ?? "",
            borderTopWidth: parseFloat(cs.borderTopWidth),
            borderTopStyle: cs.borderTopStyle,
            borderTopColor: cs.borderTopColor,
            height: r.height,
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
          };
        });
        assert.equal(info.text, "Retry projects", `${theme} ${width}: Chat tab retry label`);
        assert.ok(info.borderTopWidth >= 1, `${theme} ${width}: borderTopWidth=${info.borderTopWidth}`);
        assert.equal(info.borderTopStyle, "solid", `${theme} ${width}: borderTopStyle=${info.borderTopStyle}`);
        assert.notEqual(info.borderTopColor, "rgba(0, 0, 0, 0)", `${theme} ${width}: borderTopColor must be visible`);
        assert.notEqual(info.borderTopColor, "transparent", `${theme} ${width}: borderTopColor must be visible`);
        assert.ok(info.height >= 44, `${theme} ${width}: height=${info.height}`);
        assert.ok(info.scrollWidth <= info.innerWidth + 1, `${theme} ${width}: horizontal overflow ${info.scrollWidth} > ${info.innerWidth}`);
        await page.close();
      }
    }
  });
});

test("C1: real hooks do not crash when /health turns read-only (a) after 2.5s idle or (b) mid-Undo countdown", { skip, timeout: 60_000 }, async (t) => {
  const proposal = {
    laneId: "alpha",
    authorizationState: "none",
    proposal: {
      id: "prop-c1000001",
      title: "Real hook read-only guard",
      summary: "Details stay visible after /health answers read-only.",
      status: "open",
      revision: 1,
      targetSha: "a".repeat(40),
      promise: { kind: "deliver", direction: "Keep card readable and send nothing.", spendingLimit: { maxUnits: 2 } },
    },
  };
  const makeC1Routes = (healthHandler, authorizeCalls) => [
    ...makeRoutes({ teamsHandler: (r) => r.fulfill({ json: TEAMS_REGISTRY }), proposals: [proposal] })
      .filter(([pat]) => pat !== "**/__vibesquad/health"),
    ["**/__vibesquad/health", healthHandler],
    ["**/__vibesquad/proposals/authorize", async (r) => {
      authorizeCalls.push(r.postData());
      return r.fulfill({ json: { ok: true } });
    }],
  ];

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    // (a) /health answers read-only after 2.5s with proposal card already open.
    const authCallsA = [];
    const errorsA = [];
    const { page: pA } = await openPage({
      routeHandlers: makeC1Routes(async (r) => {
        await new Promise((res) => setTimeout(res, 2500));
        return r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "read-only" } });
      }, authCallsA),
      url: `${baseUrl}/?view=decisions`,
      contextOptions: { viewport: { width: 1280, height: 900 } },
      initScript: initScript("dark"),
    });
    pA.on("pageerror", (e) => errorsA.push(String(e)));
    const cardA = pA.getByTestId("proposal-apply-card");
    await cardA.waitFor({ timeout: 10_000 });
    await pA.waitForTimeout(3200);
    const bodyA = await pA.locator("body").innerText();
    assert.doesNotMatch(bodyA, /hit an error while drawing the screen/i, "scenario (a) must not crash React");
    assert.deepEqual(errorsA, [], `scenario (a) pageerrors: ${errorsA.join("; ")}`);
    assert.match(await cardA.innerText(), /Real hook read-only guard/);
    assert.match(await cardA.innerText(), /Keep card readable and send nothing\./);
    assert.equal(await cardA.getByTestId("proposal-apply-btn").count(), 0, "no Apply after read-only");
    assert.equal(await cardA.getByTestId("proposal-apply-revoke").count(), 0, "no Revoke after read-only");
    assert.doesNotMatch(await cardA.innerText(), /Read-only turned on\. Nothing was approved\./, "idle card must not claim a pending apply was cancelled");
    assert.deepEqual(authCallsA, []);
    await pA.close();

    // (b) device turns read-only during the 8s Undo countdown.
    const authCallsB = [];
    const errorsB = [];
    const releaseHealthB = Promise.withResolvers();
    const { page: pB } = await openPage({
      routeHandlers: makeC1Routes(async (r) => {
        await releaseHealthB.promise;
        return r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "read-only" } });
      }, authCallsB),
      url: `${baseUrl}/?view=decisions`,
      contextOptions: { viewport: { width: 1280, height: 900 } },
      initScript: initScript("dark"),
    });
    pB.on("pageerror", (e) => errorsB.push(String(e)));
    const cardB = pB.getByTestId("proposal-apply-card");
    await cardB.getByTestId("proposal-apply-btn").click();
    await cardB.getByTestId("proposal-apply-wait").waitFor({ timeout: 5_000 });

    // Flip to read-only mid-countdown via the real /health response.
    releaseHealthB.resolve();
    await pB.waitForTimeout(400);
    const bodyB = await pB.locator("body").innerText();
    assert.doesNotMatch(bodyB, /hit an error while drawing the screen/i, "scenario (b) must not crash React");
    assert.deepEqual(errorsB, [], `scenario (b) pageerrors: ${errorsB.join("; ")}`);
    assert.match(await cardB.innerText(), /Real hook read-only guard/);
    assert.match(await cardB.innerText(), /Keep card readable and send nothing\./);
    assert.equal(await cardB.getByTestId("proposal-apply-btn").count(), 0, "no Apply after read-only");
    assert.equal(await cardB.getByTestId("proposal-apply-revoke").count(), 0, "no Revoke after read-only");
    assert.equal(await cardB.getByTestId("proposal-apply-undo").count(), 0, "no Undo after read-only");
    assert.match(await cardB.innerText(), /Read-only turned on\. Nothing was approved\./, "cancelled countdown must explain nothing was approved");

    // Wait past the original 8s countdown to confirm nothing is sent.
    await pB.waitForTimeout(8200);
    assert.deepEqual(authCallsB, [], "must not send authorize after read-only cancels countdown");
    await pB.close();
  });
});
