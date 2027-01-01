import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { DECISION_REF_PREFIX, deliveryLogSummary } from "../server/decisions.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const REGISTRY = {
  folders: [{ name: "Sleep", asleep: true }],
  teams: [
    {
      id: "alpha",
      name: "Alpha",
      color: "#8b5cf6",
      paths: [],
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "main", name: "Main", code: "mn" },
        { id: "review", name: "Review" },
      ],
    },
    {
      id: "beta",
      name: "Beta",
      color: "#3b82f6",
      paths: [],
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "build", name: "Build" },
      ],
    },
    {
      id: "sleepy",
      name: "Sleepy",
      color: "#556677",
      folder: "Sleep",
      paths: [],
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "nap", name: "Nap" },
      ],
    },
  ],
};

const ask = (id, squad, extra = {}) => ({
  id,
  squad,
  lane: "main",
  ask: `Ask ${id}?`,
  kind: "yesno",
  decides: `What ${id} decides`,
  lean: `Yes for ${id}`,
  alts: [`Yes for ${id}`, `No for ${id}`],
  ts: Date.now() - 60_000,
  ...extra,
});

const worker = (id, team, lane, reason, extra = {}) => ({
  id,
  title: `${lane} · ${reason.slice(0, 12)}`,
  status: "idle",
  provider: "codex",
  cwd: `/workspace/${team}`,
  updatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  labels: { team, lane, role: "worker", "needs-you": "pick", "needs-you-reason": reason },
  ...extra,
});

const lead = (team) => ({
  id: `lead-${team}`,
  title: `${team} Lead`,
  status: "idle",
  provider: "codex",
  cwd: `/workspace/${team}`,
  labels: { team, lane: "hub", role: "lead" },
});

async function openMockPage(t, { items = [], agents = [], work = [], proposals = [], log = [], offers = {}, path = "/?riff=1&calm=1&team=alpha&view=decisions", width = 1440, height = 900, theme = "dark", extraRoutes = [] }, body) {
  const state = { items: [...items], log: [...log], posts: [], permissions: [] };
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + path,
      contextOptions: { viewport: { width, height } },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"${theme}"}));localStorage.setItem("vs.firstRunDone","1");
        window.EventSource = class { constructor(){ setTimeout(()=>{ this.onopen?.(); this.onmessage?.({data: JSON.stringify({kind:"roster",agents:${JSON.stringify(agents)}})}); },0);} close(){} };`,
      routeHandlers: [
        ["**/api/teams", (r) => r.fulfill({ json: REGISTRY })],
        ["**/api/auth/status", (r) => r.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, (r) => {
          const team = new URL(r.request().url()).searchParams.get("team");
          return r.fulfill({ json: state.log.filter((e) => !e._team || e._team === team).map(({ _team, ...rest }) => rest) });
        }],
        [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/scheduler/status*", (r) => r.fulfill({ json: { ok: true, projects: { alpha: { currentWave: 1, kickoffCount: 0, held: false }, beta: { currentWave: 1, kickoffCount: 0, held: false } }, work } })],
        ["**/__vibesquad/proposals/find*", (r) => {
          const u = new URL(r.request().url());
          if (u.searchParams.get("pending") === "1") {
            const teamId = u.searchParams.get("teamId");
            return r.fulfill({ json: { ok: true, items: proposals.filter((p) => p.teamId === teamId).map((p) => p.item), complete: true } });
          }
          const pid = u.searchParams.get("proposalId");
          const match = proposals.find((p) => p.item.proposal.id === pid);
          if (match) return r.fulfill({ json: { ok: true, ...match.item } });
          return r.fulfill({ status: 404, json: { ok: false } });
        }],
        ["**/__vibesquad/decisions/answer*", async (r) => {
          const bodyText = r.request().postData() || "{}";
          state.posts.push(bodyText);
          const b = JSON.parse(bodyText);
          const answers = Array.isArray(b.answers) ? b.answers : [];
          for (const a of answers) {
            const item = state.items.find((i) => i.id === a.id);
            state.items = state.items.filter((i) => i.id !== a.id);
            if (item) {
              const normAns = typeof a.choice === "string" && a.choice.startsWith("alt:")
                ? { ...a, choice: "alt", altIndex: Number(a.choice.slice(4)) }
                : a;
              state.log.push({
                _team: item.squad,
                ts: new Date().toISOString(),
                agent: "you",
                lane: item.lane,
                type: "you",
                text: deliveryLogSummary(item, normAns, { deliveredTo: `lead-${item.squad}`, via: "asker" }),
                refs: [`${DECISION_REF_PREFIX}${item.id}`],
              });
            }
          }
          await r.fulfill({ json: { ok: true, results: answers.map((a) => ({ id: a.id, status: "delivered" })) } });
        }],
        ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: state.items } })],
        [/\/runner\/agents\/[^/]+\/permissions\/[^/]+$/, async (r) => {
          state.permissions.push({ url: r.request().url(), body: r.request().postData() });
          await r.fulfill({ json: { ok: true } });
        }],
        ...Object.entries(offers).map(([id, text]) => [new RegExp(`/runner/agents/${id}/timeline\\?`), (r) => r.fulfill({ json: { entries: [{ item: { type: "assistant_message", text }, timestamp: new Date(Date.now() - 60_000).toISOString(), seqStart: 1 }], hasOlder: false } })]),
        [/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({ json: { entries: [], hasOlder: false } })],
        [/\/runner\/agents\/[^/]+\/input$/, (r) => r.fulfill({ json: { ok: true } })],
        ...extraRoutes,
      ],
    });
    await body(page, state);
  });
}

async function waitForHeadingSettled(page) {
  await page.waitForFunction(() => {
    const text = document.querySelector('[data-testid="one-decide-count"]')?.textContent?.trim() ?? "";
    return /^\d+ (?:ask|asks|proposal|proposals|item|items) needs? you$/.test(text);
  }, null, { timeout: 10_000 });
}

test("F1: phone Open chat opens the worker chat with permission prompt, deep link works, Back returns to Decide", { skip, timeout: 120_000 }, async (t) => {
  const permWorker = worker("rn-beta", "beta", "build", "approve branch push", {
    title: "Build · branch",
    pendingPermissions: [
      {
        requestId: "req-1",
        toolName: "Bash",
        description: "git push origin feature",
        input: { command: "git push origin feature" },
        timestamp: new Date(Date.now() - 30_000).toISOString(),
      },
    ],
  });
  const agents = [lead("beta"), permWorker];

  await openMockPage(t, { items: [ask("b1", "beta")], agents, width: 390, height: 844, path: "/?riff=1&calm=1&team=beta" }, async (page) => {
    await page.locator("#shell-v2-phone-tab-needs").click();
    await page.getByTestId("decide-waiting-in-chat-rn-beta").waitFor({ timeout: 10_000 });
    await page.getByTestId("decide-waiting-in-chat-rn-beta").getByRole("button", { name: /Open chat/ }).click();

    await page.getByTestId("phone-worker-head").waitFor({ timeout: 10_000 });
    assert.match(await page.getByTestId("phone-worker-head").innerText(), /Build · branch/);
    await page.waitForFunction(() => {
      const p = new URLSearchParams(location.search);
      return p.get("team") === "beta" && p.get("agent") === "rn-beta";
    }, { timeout: 5_000 });
    await page.locator(".perm-card").waitFor({ timeout: 10_000 });

    await page.getByTestId("phone-back-decide").click();
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    await page.waitForFunction(() => !new URLSearchParams(location.search).get("agent"), { timeout: 5_000 });

    // Reopen and verify browser Back returns to Decide too.
    await page.getByTestId("decide-waiting-in-chat-rn-beta").getByRole("button", { name: /Open chat/ }).click();
    await page.getByTestId("phone-worker-head").waitFor({ timeout: 10_000 });
    await page.goBack();
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
  });

  // Cold deep link ?team=beta&agent=rn-beta opens that worker's chat directly.
  await openMockPage(t, { items: [ask("b1", "beta")], agents, width: 390, height: 844, path: "/?riff=1&calm=1&team=beta&agent=rn-beta" }, async (page) => {
    await page.getByTestId("phone-worker-head").waitFor({ timeout: 10_000 });
    assert.match(await page.getByTestId("phone-worker-head").innerText(), /Build · branch/);
    await page.locator(".perm-card").waitFor({ timeout: 10_000 });
  });
});

test("F2: answered ask appears under Done recently as ask → choice, plain owner messages excluded, no nested closed fold", { skip, timeout: 120_000 }, async (t) => {
  const initialLog = [
    { _team: "alpha", ts: new Date(Date.now() - 120_000).toISOString(), agent: "you", lane: "main", type: "you", text: "Just a normal owner message" },
    { _team: "alpha", ts: new Date(Date.now() - 110_000).toISOString(), agent: "you", lane: "main", type: "you", text: "Idea note", refs: ["idea-42"] },
  ];
  await openMockPage(t, { items: [ask("a1", "alpha")], agents: [lead("alpha")], log: initialLog }, async (page) => {
    await page.getByTestId("boring-decision-alt-a1-0").click();
    await page.getByTestId("boring-decision-send-btn").click();
    await page.waitForTimeout(6000);

    await page.locator('[data-testid="decide-more-fold"] > summary').click();
    const done = page.getByTestId("boring-recent-done");
    await done.waitFor({ timeout: 5_000 });
    assert.equal(await page.getByTestId("boring-recent-done-toggle").count(), 0, "Done recently must not sit inside a second closed fold");
    await done.getByText('You answered: Ask a1? → option 1 "Yes for a1"').waitFor({ timeout: 10_000 });
    assert.equal(await done.getByText("Just a normal owner message").count(), 0, "ordinary owner message excluded");
    assert.equal(await done.getByText("Idea note").count(), 0, "non-decision ref message excluded");
    assert.match(await page.getByTestId("boring-recent-done-head").innerText(), /Done recently · 1/);
  });
});

test("idea-3575 m2: phone More fold includes Done recently list", { skip, timeout: 120_000 }, async (t) => {
  const initialLog = [
    { _team: "alpha", ts: new Date(Date.now() - 60_000).toISOString(), agent: "lead", lane: "main", type: "done", text: "Shipped phone Done recently check" },
  ];
  await openMockPage(t, { items: [], agents: [lead("alpha")], log: initialLog, width: 390, height: 844, path: "/?riff=1&calm=1&team=alpha" }, async (page) => {
    await page.locator("#shell-v2-phone-tab-needs").click();
    await page.locator('[data-testid="decide-more-fold"] > summary').click();
    const done = page.getByTestId("boring-recent-done");
    await done.waitFor({ timeout: 5_000 });
    assert.match(await page.getByTestId("boring-recent-done-head").innerText(), /Done recently · 1/);
    await done.getByText("Shipped phone Done recently check").waitFor({ timeout: 5_000 });
  });
});

test("F3: clicking asleep pill removes not-shown banner, explains awake heading count, and scrolls revealed group into view", { skip, timeout: 120_000 }, async (t) => {
  const items = [
    ...Array.from({ length: 6 }, (_, i) => ask(`a${i}`, "alpha", { ask: `Alpha ask ${i}?` })),
    ask("s1", "sleepy", { ask: "Asleep ask s1?" }),
  ];
  await openMockPage(t, { items, agents: [lead("alpha")] }, async (page) => {
    await page.getByTestId("decide-asleep-scope").waitFor({ timeout: 5_000 });
    await waitForHeadingSettled(page);
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "6 asks need you");

    await page.getByTestId("boring-decision-pill-sleepy").click();
    await page.getByTestId("boring-decision-squad-sleepy").waitFor({ timeout: 5_000 });
    assert.equal(await page.getByTestId("decide-asleep-scope").count(), 0, "not-shown banner removed after clicking asleep pill");
    const shownNote = page.getByTestId("decide-asleep-shown-note");
    await shownNote.waitFor({ timeout: 5_000 });
    assert.match(await shownNote.innerText(), /heading counts awake projects only/i);
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "6 asks need you", "heading keeps counting awake projects");

    const inView = await page.getByTestId("boring-decision-squad-sleepy").evaluate((el) => {
      const r = el.getBoundingClientRect();
      return r.top < window.innerHeight && r.bottom > 0;
    });
    assert.equal(inView, true, "revealed asleep group is scrolled into view");

    await page.getByTestId("decide-hide-asleep").click();
    await page.getByTestId("decide-asleep-scope").waitFor({ timeout: 5_000 });
    assert.equal(await page.getByTestId("boring-decision-squad-sleepy").count(), 0, "Hide asleep hides the asleep group again");
  });
});

test("F4: Waiting in chat and Blocked work cap at 5 rows with Show N more, and Build jump expands hidden row", { skip, timeout: 120_000 }, async (t) => {
  const now = Date.now();
  const agents = [
    lead("alpha"),
    ...Array.from({ length: 8 }, (_, i) => worker(`rn-w${i}`, "alpha", "main", `Worker wait ${i}`, {
      title: `Main · wait ${i}`,
      updatedAt: new Date(now - (10 - i) * 60_000).toISOString(),
    })),
  ];
  const work = Array.from({ length: 8 }, (_, i) => ({
    workId: `w-blk-${i}`,
    project: "alpha",
    lane: "main",
    wave: 1,
    state: "blocked",
    nextAction: `Blocked item ${i}`,
    promiseRef: `proposal:pb-${i}`,
  }));

  await openMockPage(t, { items: [ask("a1", "alpha")], agents, work, path: "/?riff=1&calm=1&team=alpha&view=decisions" }, async (page) => {
    await page.getByTestId("decide-waiting-in-chat").waitFor({ timeout: 10_000 });
    assert.equal(await page.getByTestId("decide-waiting-in-chat-count").innerText(), "8");
    assert.equal(await page.locator('[data-row-type="waiting-in-chat"]').count(), 5);
    assert.match(await page.getByTestId("decide-waiting-in-chat-more").innerText(), /Show 3 more/);

    assert.equal(await page.getByTestId("decide-blocked-work-count").innerText(), "8");
    assert.equal(await page.locator('[data-row-type="blocked"]').count(), 5);
    assert.match(await page.getByTestId("decide-blocked-work-more").innerText(), /Show 3 more/);

    await page.getByTestId("decide-waiting-in-chat-more").click();
    assert.equal(await page.locator('[data-row-type="waiting-in-chat"]').count(), 8);
    await page.getByTestId("decide-blocked-work-more").click();
    assert.equal(await page.locator('[data-row-type="blocked"]').count(), 8);
  });

  // Build jump to hidden Waiting row (#7 -> newest in alpha while 7 older sit in beta) auto-expands the list.
  const jumpWaitAgents = [
    lead("alpha"),
    ...Array.from({ length: 7 }, (_, i) => worker(`rn-w${i}`, "beta", "build", `Worker wait ${i}`, {
      title: `Build · wait ${i}`,
      updatedAt: new Date(now - (10 - i) * 60_000).toISOString(),
    })),
    worker("rn-w7", "alpha", "main", "Worker wait 7", {
      title: "Main · wait 7",
      updatedAt: new Date(now - 60_000).toISOString(),
    }),
  ];
  await openMockPage(t, { items: [ask("a1", "alpha")], agents: jumpWaitAgents, work: [], path: "/?riff=1&calm=1&team=alpha" }, async (page) => {
    const workerTile = page.getByTestId("shell-v2-build-node-gated").filter({ hasText: "Worker wait 7" }).locator("button");
    await workerTile.waitFor({ timeout: 10_000 });
    await workerTile.click();
    const row = page.getByTestId("decide-waiting-in-chat-rn-w7");
    await row.waitFor({ timeout: 10_000 });
    assert.equal(await row.getAttribute("data-targeted"), "true", "hidden waiting row is expanded and targeted");
  });

  // Build jump to hidden Blocked row (#7 in alpha after 7 blocked items in beta) auto-expands the list.
  const jumpBlockedWork = [
    ...Array.from({ length: 7 }, (_, i) => ({
      workId: `w-blk-${i}`,
      project: "beta",
      lane: "build",
      wave: 1,
      state: "blocked",
      nextAction: `Blocked item ${i}`,
      promiseRef: `proposal:pb-${i}`,
    })),
    {
      workId: "w-blk-7",
      project: "alpha",
      lane: "main",
      wave: 1,
      state: "blocked",
      nextAction: "Blocked item 7",
      promiseRef: "proposal:pb-7",
    },
  ];
  await openMockPage(t, { items: [ask("a1", "alpha")], agents: [lead("alpha")], work: jumpBlockedWork, path: "/?riff=1&calm=1&team=alpha" }, async (page) => {
    const blkTile = page.getByTestId("shell-v2-build-node-gated").filter({ hasText: "Blocked item 7" }).locator("button");
    await blkTile.waitFor({ timeout: 10_000 });
    await blkTile.click();
    const row = page.getByTestId("decide-blocked-blocked:w-blk-7");
    await row.waitFor({ timeout: 10_000 });
    assert.equal(await row.getAttribute("data-targeted"), "true", "hidden blocked row is expanded and targeted");
  });
});

test("F5: group header wording matches pill scope when chat/proposal/offscreen asks exist", { skip, timeout: 120_000 }, async (t) => {
  const prop = {
    teamId: "alpha",
    item: {
      laneId: "main",
      authorizationState: "none",
      proposal: { id: "prop-f5", title: "Prop F5", summary: "Summary", status: "open", revision: 1, promise: { kind: "deliver", direction: "Ship", spendingLimit: { maxUnits: 1, maxUsd: 5, maxTokens: 1e4 } } },
    },
  };
  await openMockPage(t, { items: [ask("a1", "alpha"), ask("b1", "beta")], agents: [lead("alpha")], proposals: [prop] }, async (page) => {
    await page.getByTestId("boring-proposals-waiting").waitFor({ timeout: 10_000 });
    await page.waitForFunction(() => document.querySelector('[data-testid="boring-decision-pill-alpha"] .boring-decision-pill-count')?.textContent === "2", { timeout: 10_000 });
    const alphaLabel = await page.getByTestId("boring-decision-squad-alpha").locator(".boring-decision-squad-count").innerText();
    assert.equal(alphaLabel, "1 decision here (2 total: 1 proposal)");
    const betaLabel = await page.getByTestId("boring-decision-squad-beta").locator(".boring-decision-squad-count").innerText();
    assert.equal(betaLabel, "1 decision");
  });
});

test("F6: heading count uses calm token colour when 0 and attention amber when > 0", { skip, timeout: 120_000 }, async (t) => {
  await openMockPage(t, { items: [], agents: [lead("alpha")] }, async (page) => {
    const countEl = page.getByTestId("one-decide-count");
    await countEl.waitFor({ timeout: 5_000 });
    await waitForHeadingSettled(page);
    assert.equal(await countEl.innerText(), "0 asks need you");
    const colors = await countEl.evaluate((el) => {
      const cs = getComputedStyle(el);
      const probe = document.createElement("span");
      probe.style.color = "var(--text-3)";
      el.appendChild(probe);
      const calm = getComputedStyle(probe).color;
      probe.style.color = "var(--st-attn)";
      const attn = getComputedStyle(probe).color;
      probe.remove();
      return { actual: cs.color, calm, attn, isZero: el.classList.contains("is-zero") };
    });
    assert.equal(colors.isZero, true);
    assert.equal(colors.actual, colors.calm);
    assert.notEqual(colors.actual, colors.attn);
  });
});

test("F7: clicking Open chat on a Waiting row moves focus into the opened chat", { skip, timeout: 120_000 }, async (t) => {
  const agents = [lead("alpha"), worker("rn-pick", "alpha", "review", "pick option A or B", { title: "Review · drawer" })];
  await openMockPage(t, { items: [ask("a1", "alpha")], agents }, async (page) => {
    await page.getByTestId("decide-waiting-in-chat-rn-pick").getByRole("button", { name: /Open chat/ }).click();
    await page.getByTestId("boring-chat-column").waitFor({ timeout: 10_000 });
    await page.waitForFunction(() => {
      const col = document.querySelector('[data-testid="boring-chat-column"]');
      return Boolean(col && document.activeElement && document.activeElement !== document.body && col.contains(document.activeElement));
    }, { timeout: 5_000 });
  });
});

test("F8: Waiting in chat rows display age from needs-you-at, permission timestamp, or attentionTimestamp, and omit when unknown", { skip, timeout: 120_000 }, async (t) => {
  const now = Date.now();
  const agents = [
    lead("alpha"),
    worker("rn-label-age", "alpha", "main", "Pick label", {
      title: "Main · label",
      updatedAt: undefined,
      labels: { team: "alpha", lane: "main", role: "worker", "needs-you": "pick", "needs-you-reason": "Pick label", "needs-you-at": new Date(now - 7 * 60_000).toISOString() },
    }),
    worker("rn-att-age", "alpha", "main", "Pick att", {
      title: "Main · att",
      updatedAt: undefined,
      attentionTimestamp: new Date(now - 3 * 60_000).toISOString(),
    }),
    worker("rn-no-age", "alpha", "main", "No timestamp", {
      title: "Main · noage",
      updatedAt: undefined,
    }),
  ];
  await openMockPage(t, { items: [ask("a1", "alpha")], agents }, async (page) => {
    await page.getByTestId("decide-waiting-in-chat").waitFor({ timeout: 10_000 });
    assert.match(await page.getByTestId("decide-waiting-in-chat-rn-label-age").locator(".boring-decision-age").innerText(), /^[67]m$/);
    assert.match(await page.getByTestId("decide-waiting-in-chat-rn-att-age").locator(".boring-decision-age").innerText(), /^[23]m$/);
    assert.equal(await page.getByTestId("decide-waiting-in-chat-rn-no-age").locator(".boring-decision-age").count(), 0);
  });
});

test("F9: jumping from a Build tile to Decide clears the stale Card: header and Open lane button", { skip, timeout: 120_000 }, async (t) => {
  const work = [
    { workId: "w-alpha", project: "alpha", lane: "main", wave: 1, state: "blocked", nextAction: "Alpha blocked item", promiseRef: "proposal:p1" },
  ];
  await openMockPage(t, { items: [ask("a1", "alpha")], agents: [lead("alpha")], work, path: "/?riff=1&calm=1&team=alpha" }, async (page) => {
    const tile = page.getByTestId("shell-v2-build-node-gated").filter({ hasText: "Alpha blocked item" }).locator("button");
    await tile.waitFor({ timeout: 10_000 });
    await tile.click();
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    assert.doesNotMatch(await page.getByTestId("shell-v2-selection").innerText(), /^Card:/);
    assert.equal(await page.getByTestId("shell-v2-open-card-lane").count(), 0);
  });
});
