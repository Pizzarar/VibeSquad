import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const ask = (id, squad = "vibesquad", extra = {}) => ({
  id,
  squad,
  lane: "desk",
  ask: `Ask ${id}`,
  kind: "yesno",
  decides: `What ${id} decides`,
  lean: `Lean option for ${id}`,
  alts: [`Lean option for ${id}`, `Alternative for ${id}`],
  ts: Date.now() - 60_000,
  ...extra,
});

const REGISTRY_WITH_ASLEEP = {
  ...TEAMS_REGISTRY,
  folders: [{ name: "Sleep", asleep: true }],
  teams: [
    ...TEAMS_REGISTRY.teams,
    { id: "sleepy", name: "Sleepy Project", color: "#556677", folder: "Sleep", paths: [], lanes: [] },
  ],
};

const ERRORED_AGENTS = [
  {
    id: "ag-err-1",
    name: "Broken Worker",
    title: "Broken Worker",
    status: "error",
    error: "Process crashed",
    cwd: "/tmp/vibesquad",
    updatedAt: new Date(Date.now() - 120_000).toISOString(),
    labels: { team: "vibesquad", lane: "desk", role: "worker" },
  },
];

async function visit(
  t,
  {
    items,
    width = 1440,
    height = 900,
    path = "/?demo=1&riff=1&calm=1&team=vibesquad",
    decisionsStatus = 200,
    proposalsStatus = 200,
    agents = [],
    theme = "dark",
    shell = "v2",
  },
  body,
) {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: REGISTRY_WITH_ASLEEP })],
        ["**/api/auth/status", route => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { localAccess: "owner" } })],
        ["**/__vibesquad/agents*", route => route.fulfill({ json: { agents } })],
        ["**/__vibesquad/proposals/find*", route => proposalsStatus === 200
          ? route.fulfill({ json: { ok: true, items: [] } })
          : route.fulfill({ status: proposalsStatus, json: { error: "Proposals unavailable" } })],
        ["**/__vibesquad/decisions", route => decisionsStatus === 200
          ? route.fulfill({ json: { items } })
          : route.fulfill({ status: decisionsStatus, json: { error: "Decisions feed unavailable" } })],
      ],
      url: baseUrl + path,
      contextOptions: { viewport: { width, height } },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", ${JSON.stringify(shell)}); localStorage.setItem("vs.theme", ${JSON.stringify(theme)});`,
    });
    if (width > 480 && shell === "v2") await page.getByTestId("shell-v2-frame").waitFor();
    await body(page);
  });
}

test("One Decide: openers land on same page, no Direction tab, ask once with lean+options visible, equal counts", { skip, timeout: 120_000 }, async t => {
  const items = [
    ask("a1"),
    ask("a2", "vibesquad", { kind: "offscreen", ask: "Offscreen ask a2", lean: undefined, alts: undefined }),
    ask("s1", "sleepy", { ask: "Asleep ask s1" }),
  ];
  await visit(t, { items, agents: ERRORED_AGENTS }, async page => {
    // No Direction queue tab in station strip
    assert.equal(await page.locator("#station-tab-direction").count(), 0, "no Direction queue tab");

    // Header Decide button and Rail Decide button both show count 2 (asleep s1 and errored agent not counted)
    const headerDecide = page.getByTestId("shell-v2-decide-open");
    const railDecide = page.getByTestId("shell-v2-rail-decide");
    await headerDecide.waitFor();
    await railDecide.waitFor();
    assert.match(await headerDecide.innerText(), /2/);
    assert.match(await railDecide.innerText(), /2/);

    // Click header Decide -> opens One Decide page (no dialog popup)
    await headerDecide.click();
    assert.equal(await page.getByTestId("shell-v2-decide-sheet").count(), 0, "no Decide popup dialog");
    await page.getByTestId("boring-decision-desk").waitFor();

    // Left Needs-you column is hidden while Decide is open
    assert.equal(await page.locator('[aria-labelledby="shell-v2-attention-title"]').count(), 0, "left Needs-you column hidden");

    // Top nav Decide count matches header/rail/page count (2)
    assert.match(await page.getByTestId("boring-decisions-nav-count").innerText(), /2/);
    assert.match(await page.getByTestId("one-decide-count").innerText(), /^2 asks need you$/);

    // Ask appears once, lean appears ONCE (marked as Lean), and options visible without a click
    assert.equal(await page.locator('[data-ask-id="a1"]').count(), 1);
    const cardA1 = page.locator('[data-ask-id="a1"]');
    assert.equal(await cardA1.getByText("Lean option for a1").count(), 1, "lean option shown once, not duplicated");
    assert.ok(await page.getByTestId("boring-decision-alt-a1-0").isVisible());
    assert.match(await page.getByTestId("boring-decision-alt-a1-0").innerText(), /Lean/i);
    assert.ok(await page.getByTestId("boring-decision-alt-a1-1").isVisible());

    // Asleep ask is on one line with Show them, uncounted
    const asleepLine = page.getByTestId("decide-asleep-scope");
    await asleepLine.waitFor();
    assert.match(await asleepLine.innerText(), /1 ask in asleep projects not shown/);

    // Draft survives leaving and returning
    const input = page.getByTestId("boring-decision-input-a1");
    await input.fill("keep this draft");
    await page.getByRole("button", { name: "Home", exact: true }).click();
    await page.getByTestId("boring-home-view").waitFor();
    // Ctrl+J returns to the same One Decide page
    await page.keyboard.press("Control+j");
    await page.getByTestId("boring-decision-desk").waitFor();
    assert.equal(await page.getByTestId("boring-decision-input-a1").inputValue(), "keep this draft");

    // Rail Decide opener also opens the same page
    await page.getByRole("button", { name: "Home", exact: true }).click();
    await page.getByTestId("boring-home-view").waitFor();
    await page.getByTestId("shell-v2-rail-decide").click();
    await page.getByTestId("boring-decision-desk").waitFor();

    // Top nav Decide opener also opens the same page
    await page.getByRole("button", { name: "Home", exact: true }).click();
    await page.getByTestId("boring-home-view").waitFor();
    await page.getByTestId("boring-decisions-nav").click();
    await page.getByTestId("boring-decision-desk").waitFor();
  });
});

test("One Decide: phone Needs you tab opens the same One Decide page", { skip, timeout: 120_000 }, async t => {
  await visit(t, { items: [ask("a1")], width: 390, height: 844 }, async page => {
    const needsTab = page.locator("#shell-v2-phone-tab-needs");
    await needsTab.waitFor();
    assert.match(await needsTab.innerText(), /1/);
    await needsTab.click();
    await page.getByTestId("boring-decision-desk").waitFor();
    assert.equal(await page.locator('[data-ask-id="a1"]').count(), 1);
  });
});

test("One Decide: phone drafts on ordinary ask and chat ask survive switching tab and back", { skip, timeout: 120_000 }, async t => {
  const overlordAgent = {
    id: "rn-overlord-phone",
    title: "Overlord",
    status: "idle",
    provider: "codex",
    cwd: "/workspace/vibesquad",
    labels: { team: "vibesquad", lane: "riffbot", role: "lead" },
  };
  const chatFence = "Need a call.\n\n```vs:decision\nsummary: Ship phone draft fix?\ndecides: Whether half-typed replies survive tab switches\ndo: Keep them\nalt: Drop them\n```\n";
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: REGISTRY_WITH_ASLEEP })],
        ["**/api/auth/status", route => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/proposals/find*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [ask("a1")] } })],
        [/\/runner\/agents\/rn-overlord-phone\/timeline\?/, route => route.fulfill({
          json: {
            entries: [{ timestamp: "2026-12-22T15:00:00.000Z", seqStart: 1, item: { type: "assistant_message", text: chatFence } }],
            hasOlder: false,
          },
        })],
      ],
      url: baseUrl + "/?riff=1&calm=1&team=vibesquad",
      contextOptions: { viewport: { width: 390, height: 844 } },
      initScript: `
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.firstRunDone", "1");
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify([overlordAgent])} }) });
            }, 0);
          }
          close() {}
        };
      `,
    });
    const needsTab = page.locator("#shell-v2-phone-tab-needs");
    const chatTab = page.locator("#shell-v2-phone-tab-chat");
    await needsTab.waitFor();
    await needsTab.click();
    await page.getByTestId("boring-decision-desk").waitFor();

    const ordinaryInput = page.getByTestId("boring-decision-input-a1");
    await ordinaryInput.waitFor();
    await ordinaryInput.fill("half-typed ordinary phone reply");

    const chatInput = page.locator('[data-testid^="decide-chat-input-"]').first();
    await chatInput.waitFor();
    await chatInput.fill("half-typed chat phone reply");

    // Switch to Chat tab (unmounts BoringDecisionDesk) and back to Needs tab
    await chatTab.click();
    await page.getByTestId("boring-decision-desk").waitFor({ state: "detached" });
    await needsTab.click();
    await page.getByTestId("boring-decision-desk").waitFor();

    assert.equal(await page.getByTestId("boring-decision-input-a1").inputValue(), "half-typed ordinary phone reply");
    await page.locator('[data-testid^="decide-chat-input-"]').first().waitFor();
    assert.equal(await page.locator('[data-testid^="decide-chat-input-"]').first().inputValue(), "half-typed chat phone reply");
  });
});

test("One Decide: real asks come before proposals waiting, and failed proposals show em-dash", { skip, timeout: 120_000 }, async t => {
  await visit(t, { items: [ask("a1")], proposalsStatus: 503 }, async page => {
    await page.getByTestId("shell-v2-decide-open").click();
    await page.getByTestId("boring-decision-desk").waitFor();
    await page.getByTestId("boring-proposals-waiting").waitFor();

    assert.equal(await page.getByTestId("boring-proposals-waiting-count").innerText(), "—");
    const order = await page.evaluate(() => {
      const feed = document.querySelector('[data-testid="boring-decision-feed"]');
      const props = document.querySelector('[data-testid="boring-proposals-waiting"]');
      if (!feed || !props) return "missing";
      return (feed.compareDocumentPosition(props) & Node.DOCUMENT_POSITION_FOLLOWING) ? "feed-first" : "proposals-first";
    });
    assert.equal(order, "feed-first", "real asks feed comes before proposals waiting");
  });
});

test("One Decide: unknown data shows em-dash and Status unknown, never 0 or All clear", { skip, timeout: 120_000 }, async t => {
  await visit(t, { items: [], decisionsStatus: 503, proposalsStatus: 503, path: "/?riff=1&calm=1&team=vibesquad" }, async page => {
    const headerDecide = page.getByTestId("shell-v2-decide-open");
    await headerDecide.waitFor();
    assert.match(await headerDecide.innerText(), /—/);
    await headerDecide.click();
    await page.getByTestId("boring-decision-desk").waitFor();
    assert.match(await page.getByTestId("one-decide-count").innerText(), /Status unknown/);
    assert.equal(await page.getByTestId("boring-proposals-waiting-count").innerText(), "—");
    assert.equal(await page.getByTestId("boring-decision-pill-vibesquad").locator(".boring-decision-pill-count").innerText(), "—");
    assert.equal(await page.getByText(/All clear|No open decisions/).count(), 0);
  });
});

test("One Decide: errored agents are not counted and fold into one quiet row at the bottom", { skip, timeout: 120_000 }, async t => {
  await visit(t, { items: [ask("a1")], path: "/?demo=1&riff=1&team=vibesquad" }, async page => {
    const headerDecide = page.getByTestId("shell-v2-decide-open");
    await headerDecide.waitFor();
    assert.match(await headerDecide.innerText(), /1/, "errored demo agent is not counted");
    await headerDecide.click();
    await page.getByTestId("boring-decision-desk").waitFor();
    const stoppedLine = page.getByTestId("decide-stopped-agents");
    await stoppedLine.waitFor();
    assert.match(await stoppedLine.innerText(), /agent.*stopped with an error/);
    assert.match(await stoppedLine.innerText(), /not counted/);
  });
});

test("One Decide: openDecideAt highlights present ask and shows gone notice for missing ask", { skip, timeout: 120_000 }, async t => {
  let feedItems = [ask("a1"), ask("a2")];
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: REGISTRY_WITH_ASLEEP })],
        ["**/api/auth/status", route => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { localAccess: "owner" } })],
        ["**/__vibesquad/proposals/find*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: feedItems } })],
      ],
      url: baseUrl + "/?demo=1&riff=1&calm=1",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "classic"); localStorage.setItem("vs.theme", "dark");`,
    });
    // Go to Home (Classic mode shows the Home Decide column with ask rows)
    await page.getByRole("button", { name: "Home", exact: true }).click();
    await page.getByTestId("boring-home-view").waitFor();
    await page.getByRole("button", { name: "Ask a1" }).click();
    await page.getByTestId("boring-decision-desk").waitFor();
    await page.locator('[data-ask-id="a1"][data-targeted="true"]').waitFor();

    // Go back to Home, remove a2 from backend feed, then click Ask a2 (calls openDecideAt("a2")) and refresh
    await page.getByRole("button", { name: "Home", exact: true }).click();
    await page.getByTestId("boring-home-view").waitFor();
    feedItems = [ask("a1")];
    await page.getByRole("button", { name: "Ask a2" }).click();
    await page.getByTestId("boring-decision-desk").waitFor();
    await page.getByTestId("boring-decision-refresh").click();
    await page.getByTestId("decide-ask-gone-notice").waitFor();
  });
});

test("One Decide: no answer buttons exist outside Decide, chat jump lands on the ask, and Decide Open chat does not mount ContextAnswerForm", { skip, timeout: 120_000 }, async t => {
  const overlord = {
    id: "rn-overlord",
    title: "Overlord",
    status: "idle",
    provider: "codex",
    cwd: "/workspace/project",
    labels: { team: "vibesquad", lane: "hub", role: "lead" },
  };
  const ts = "2026-12-22T20:00:00.000Z";
  const entries = [
    {
      item: {
        type: "assistant_message",
        text: "```vs:decision\nsummary: Ship the One Decide jump row?\ndecides: Whether chat asks jump to Decide\ndo: Ship jump row\nalt: Hold\n```",
      },
      timestamp: ts,
      seqStart: 1,
    },
  ];
  const answerItem = {
    ...ask("a-ctx", "vibesquad", {
      kind: "answer",
      ask: "What release note should go in the header?",
      lean: undefined,
      alts: undefined,
      asker: { id: overlord.id, title: "Overlord", live: true },
      sourceRef: `message:${overlord.id}/2026-12-22T19:55:00.000Z`,
    }),
  };
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.theme", "dark");
        localStorage.setItem("vs.firstRunDone", "1");
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: [${JSON.stringify(overlord)}] }) });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: { teams: [{ id: "vibesquad", name: "VibeSquad", color: "#8b5cf6", lanes: [{ id: "hub", name: "Hub", hub: true }] }], folders: [] } })],
        ["**/api/auth/status", route => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, route => route.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/proposals/find*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [answerItem] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, route => route.fulfill({ json: { entries, hasOlder: false } })],
      ],
      url: baseUrl + "/?team=vibesquad&calm=1",
    });

    await page.getByTestId("shell-v2-frame").waitFor();
    const chatCard = page.getByTestId("decision-card-inline");
    await chatCard.waitFor({ timeout: 10_000 });
    const askId = await chatCard.getAttribute("data-ask-id");
    assert.ok(askId, "chat jump row carries the ask id");
    assert.match(await chatCard.innerText(), /Ship the One Decide jump row\?/);

    // No answer buttons exist outside Decide.
    for (const tid of ["decision-do", "decision-more", "decision-alts", "decision-dismiss", "decision-reply", "decision-riff"]) {
      assert.equal(await page.getByTestId(tid).count(), 0, `no ${tid} button outside Decide`);
    }
    assert.equal(await page.getByRole("button", { name: /Answer in context/i }).count(), 0, "no Answer in context button outside Decide");

    // Clicking the jump control opens Decide and targets that exact chat ask.
    await page.getByTestId(`decision-jump-${askId}`).click();
    await page.getByTestId("boring-decision-desk").waitFor();
    await page.locator(`[data-ask-id="${askId}"][data-targeted="true"]`).waitFor({ timeout: 10_000 });
    assert.ok(await page.getByTestId(`decide-chat-lean-${askId}`).isVisible(), "Decide shows the chat ask's Lean button");

    // On Decide, answer-kind ask with a live asker shows "Open chat" (not "Answer in context") and never mounts ContextAnswerForm.
    assert.equal(await page.getByRole("button", { name: /Answer in context/i }).count(), 0, "no Answer in context button on Decide");
    const openChatBtn = page.getByTestId("boring-decision-open-chat-a-ctx");
    await openChatBtn.waitFor();
    assert.equal((await openChatBtn.innerText()).trim(), "Open chat");
    await openChatBtn.click();
    await page.waitForTimeout(200);
    assert.equal(await page.locator('form[aria-label="Answer in context"]').count(), 0, "Open chat does not mount ContextAnswerForm");
  });
});

test("One Decide over station tab: Decide button and chat jump show Decide, keep the tab, toggle back to station, reopen Decide, and leave cleanly to Home", { skip, timeout: 120_000 }, async t => {
  const overlord = {
    id: "rn-overlord-st",
    title: "Overlord",
    status: "idle",
    provider: "codex",
    cwd: "/workspace/project",
    labels: { team: "vibesquad", lane: "riffbot", role: "lead" },
  };
  const chatEntries = [
    {
      item: {
        type: "assistant_message",
        text: "```vs:decision\nsummary: Open Decide from chat over Usage?\ndecides: Whether chat jump brings Decide forward over a station tab\ndo: Show Decide\nalt: Stay hidden\n```",
      },
      timestamp: "2026-12-22T20:00:00.000Z",
      seqStart: 1,
    },
  ];
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.theme", "dark");
        localStorage.setItem("vs.firstRunDone", "1");
        if (!sessionStorage.getItem("seeded-st")) {
          sessionStorage.setItem("seeded-st", "1");
          localStorage.setItem("vs.panes.v1", JSON.stringify({ leftTabs: ["station:usage"], rightTabs: [], leftActiveId: "station:usage", rightActiveId: null, split: false, activePane: "left" }));
        }
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: [${JSON.stringify(overlord)}] }) });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: REGISTRY_WITH_ASLEEP })],
        ["**/api/auth/status", route => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, route => route.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/proposals/find*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [ask("a1")] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, route => route.fulfill({ json: { entries: chatEntries, hasOlder: false } })],
      ],
      url: baseUrl + "/?team=vibesquad&focus=1&agent=station%3Ausage",
    });

    const strip = page.getByTestId("shell-v2-station-strip");
    const usageTab = page.locator("#station-tab-usage");
    const usagePanel = page.getByTestId("shell-v2-station-panel").and(page.getByRole("region", { name: "Usage", exact: true }));
    const decideDesk = page.getByTestId("boring-decision-desk");

    await usagePanel.waitFor();
    assert.equal(await usagePanel.isVisible(), true, "station:usage panel starts visible");
    assert.equal(await usageTab.getAttribute("aria-pressed"), "true");

    // 1. Chat jump while station:usage is open brings Decide forward and targets the chat ask.
    const chatCard = page.getByTestId("decision-card-inline");
    await chatCard.waitFor({ timeout: 10_000 });
    const askId = await chatCard.getAttribute("data-ask-id");
    assert.ok(askId, "chat jump row carries ask id");
    await page.getByTestId(`decision-jump-${askId}`).click();
    await decideDesk.waitFor();
    assert.equal(await decideDesk.isVisible(), true, "Decide is visible after chat jump over station");
    assert.equal(await usagePanel.isVisible(), false, "station panel is hidden while Decide is shown");
    assert.equal(await usageTab.isVisible(), true, "Usage tab stays in the station strip");
    assert.equal(await usageTab.getAttribute("aria-pressed"), "false");
    const panesAfterJump = await page.evaluate(() => JSON.parse(localStorage.getItem("vs.panes.v1") || "{}"));
    assert.ok(panesAfterJump.leftTabs?.includes("station:usage"), "station:usage stays in saved leftTabs");
    assert.equal(panesAfterJump.leftActiveId, "station:usage", "station:usage stays active in saved panes");

    // 2. Clicking the station tab while on Decide shows that station again.
    await usageTab.click();
    await page.waitForFunction(() => {
      const p = document.querySelector('[data-testid="shell-v2-station-panel"]');
      return p && !p.hasAttribute("hidden");
    });
    assert.equal(await usagePanel.isVisible(), true, "clicking Usage tab while on Decide shows Usage");
    assert.equal(await decideDesk.isVisible(), false, "Decide is hidden while Usage station is shown");
    assert.equal(await usageTab.getAttribute("aria-pressed"), "true");

    // 3. Opening Decide again (header Decide button) while already in mode=decisions brings Decide back.
    await page.getByTestId("shell-v2-decide-open").click();
    await page.waitForFunction(() => {
      const p = document.querySelector('[data-testid="shell-v2-station-panel"]');
      return !p || p.hasAttribute("hidden");
    });
    assert.equal(await decideDesk.isVisible(), true, "clicking Decide again brings Decide back over station");
    assert.equal(await usagePanel.isVisible(), false, "station panel is hidden again");

    // 4. Leaving Decide for Home shows Home (the hidden station does not jump back over Home).
    await page.getByRole("button", { name: "Home", exact: true }).click();
    await page.getByTestId("boring-home-view").waitFor();
    assert.equal(await page.getByTestId("boring-home-view").isVisible(), true, "Home is visible after leaving Decide");
    assert.equal(await usagePanel.isVisible(), false, "station panel does not pop back over Home");
  });
});

test("One Decide over station tab: direct ?view=decisions shows Decide and reload keeps saved station tab", { skip, timeout: 120_000 }, async t => {
  const savedPanes = JSON.stringify({
    leftTabs: ["station:usage"],
    rightTabs: [],
    leftActiveId: "station:usage",
    rightActiveId: null,
    split: false,
    activePane: "left",
  });
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&calm=1&view=decisions",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.theme", "dark");
        if (!sessionStorage.getItem("seeded-panes")) {
          sessionStorage.setItem("seeded-panes", "1");
          localStorage.setItem("vs.panes.v1", ${JSON.stringify(savedPanes)});
        }
      `,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: REGISTRY_WITH_ASLEEP })],
        ["**/api/auth/status", route => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { localAccess: "owner" } })],
        ["**/__vibesquad/proposals/find*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [ask("a1")] } })],
      ],
    });
    const decideDesk = page.getByTestId("boring-decision-desk");
    const usagePanel = page.getByTestId("shell-v2-station-panel").and(page.getByRole("region", { name: "Usage", exact: true }));
    await decideDesk.waitFor();
    assert.equal(await decideDesk.isVisible(), true, "direct ?view=decisions shows Decide over saved station:usage");
    assert.equal(await usagePanel.isVisible(), false, "station panel is hidden on direct ?view=decisions");

    // Reload keeps the saved station tab in vs.panes.v1 and still shows Decide.
    await page.reload();
    await decideDesk.waitFor();
    assert.equal(await decideDesk.isVisible(), true, "Decide stays visible after reload");
    const panesAfterReload = await page.evaluate(() => JSON.parse(localStorage.getItem("vs.panes.v1") || "{}"));
    assert.deepEqual(panesAfterReload.leftTabs, ["station:usage"], "reload keeps station:usage in leftTabs");
    assert.equal(panesAfterReload.leftActiveId, "station:usage", "reload keeps station:usage as leftActiveId");
    assert.equal(await page.locator("#station-tab-usage").isVisible(), true, "Usage tab stays in the strip after reload");
  });
});

test("One Decide over wireframe tab: unsaved wireframe work survives opening Decide and returning", { skip, timeout: 120_000 }, async t => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&calm=1&team=vibesquad&agent=wireframe%3Asettings",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.theme", "dark");
        if (!sessionStorage.getItem("seeded-wf")) {
          sessionStorage.setItem("seeded-wf", "1");
          localStorage.setItem("vs.panes.v1", JSON.stringify({ leftTabs: ["wireframe:settings"], rightTabs: [], leftActiveId: "wireframe:settings", rightActiveId: null, split: false, activePane: "left" }));
        }
      `,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: REGISTRY_WITH_ASLEEP })],
        ["**/api/auth/status", route => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { localAccess: "owner" } })],
        ["**/__vibesquad/proposals/find*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [ask("a1")] } })],
        ["**/wireframe*", route => route.fulfill({ status: 503, json: { error: "offline" } })],
      ],
    });
    const wf = page.getByTestId("wireframe-station");
    const wfTab = page.locator("#station-tab-wireframe");
    const decideDesk = page.getByTestId("boring-decision-desk");
    await wf.waitFor();
    assert.equal(await wf.isVisible(), true, "wireframe station starts visible");

    // Add a box and edit its title without blurring (pure in-memory React/DOM state, unsaved to server).
    await wf.locator(".wf-stamp").first().click();
    const titleInput = wf.locator('input[aria-label="Box title"]');
    await titleInput.waitFor();
    await titleInput.fill("Unsaved draft title");
    assert.match(await wf.locator(".wf-view.on em").innerText(), /1 box/);

    // Open Decide via header Decide button.
    await page.getByTestId("shell-v2-decide-open").click();
    await decideDesk.waitFor();
    assert.equal(await decideDesk.isVisible(), true, "Decide is visible over wireframe");
    assert.equal(await wf.isVisible(), false, "wireframe panel is hidden while Decide is open");
    const panesOnDecide = await page.evaluate(() => JSON.parse(localStorage.getItem("vs.panes.v1") || "{}"));
    assert.ok(panesOnDecide.leftTabs?.includes("wireframe:settings"), "wireframe:settings stays in saved leftTabs");
    assert.equal(panesOnDecide.leftActiveId, "wireframe:settings", "wireframe:settings stays active in saved panes");

    // Return to Wireframe from the station strip while on Decide.
    await wfTab.click();
    await page.waitForFunction(() => {
      const p = document.querySelector('[data-testid="shell-v2-station-panel"]');
      return p && !p.hasAttribute("hidden");
    });
    assert.equal(await wf.isVisible(), true, "wireframe station is visible again");
    assert.match(await wf.locator(".wf-view.on em").innerText(), /1 box/, "added wireframe box survives");
    assert.equal(await titleInput.inputValue(), "Unsaved draft title", "unblurred in-memory title survives");
  });
});

test("One Decide: jump from worker chat and Buddy chat opens Decide on that exact ask with options and lean", { skip, timeout: 120_000 }, async t => {
  const overlord = {
    id: "rn-overlord-ab",
    title: "Overlord",
    status: "idle",
    provider: "codex",
    cwd: "/workspace/project",
    labels: { team: "vibesquad", lane: "hub", role: "lead" },
  };
  const buddy = {
    id: "rn-buddy-ab",
    title: "Buddy",
    status: "idle",
    provider: "codex",
    cwd: "/workspace/project",
    labels: { team: "vibesquad", lane: "desk", role: "brainstorm" },
  };
  const worker = {
    id: "rn-worker-ab",
    title: "Worker Bee",
    status: "idle",
    provider: "codex",
    cwd: "/workspace/project",
    labels: { team: "vibesquad", lane: "desk", role: "worker" },
  };
  const cases = [
    {
      label: "worker",
      agent: worker,
      summary: "Ship worker retry change?",
      decides: "Whether the worker retries transient timeouts",
      lean: "Retry once with backoff",
      alt: "Fail fast immediately",
      ts: "2026-12-22T20:10:00.000Z",
    },
    {
      label: "Buddy",
      agent: buddy,
      summary: "Keep Buddy brief format?",
      decides: "Whether Buddy keeps the compact brief layout",
      lean: "Keep compact layout",
      alt: "Expand inline notes",
      ts: "2026-12-22T20:20:00.000Z",
    },
  ];
  const registry = {
    teams: [{ id: "vibesquad", name: "VibeSquad", color: "#8b5cf6", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "desk", name: "Desk" }] }],
    folders: [],
  };

  for (const c of cases) {
    const entries = [
      {
        item: {
          type: "assistant_message",
          text: `\`\`\`vs:decision\nsummary: ${c.summary}\ndecides: ${c.decides}\ndo: ${c.lean}\nalt: ${c.alt}\n\`\`\``,
        },
        timestamp: c.ts,
        seqStart: 1,
      },
    ];
    await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        contextOptions: { viewport: { width: 1440, height: 900 } },
        initScript: `
          localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
          localStorage.setItem("vs.shell", "v2");
          localStorage.setItem("vs.theme", "dark");
          localStorage.setItem("vs.firstRunDone", "1");
          localStorage.setItem("vs.panes.v1", JSON.stringify({ leftTabs: [${JSON.stringify(c.agent.id)}], rightTabs: [], leftActiveId: ${JSON.stringify(c.agent.id)}, rightActiveId: null, split: false, activePane: "left" }));
          window.EventSource = class {
            constructor() {
              setTimeout(() => {
                this.onopen?.();
                this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify([overlord, buddy, worker])} }) });
              }, 0);
            }
            close() {}
          };
        `,
        routeHandlers: [
          ["**/api/teams", route => route.fulfill({ json: registry })],
          ["**/api/auth/status", route => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
          ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
          ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
          ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
          [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
          [/\/__vibesquad\/inbox(?:\?|$)/, route => route.fulfill({ json: { ok: true, cards: [] } })],
          ["**/__vibesquad/proposals/find*", route => route.fulfill({ json: { ok: true, items: [] } })],
          ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [] } })],
          [/\/runner\/agents\/[^/]+\/timeline\?/, route => route.fulfill({
            json: { entries: route.request().url().includes(c.agent.id) ? entries : [], hasOlder: false },
          })],
        ],
        url: `${baseUrl}/?team=vibesquad&calm=1&agent=${encodeURIComponent(c.agent.id)}`,
      });

      await page.getByTestId("shell-v2-frame").waitFor();
      const chatCard = page.getByTestId("decision-card-inline").filter({ hasText: c.summary });
      await chatCard.waitFor({ timeout: 10_000 });
      const askId = await chatCard.getAttribute("data-ask-id");
      assert.ok(askId, `${c.label} chat jump row carries ask id`);

      await chatCard.getByTestId(`decision-jump-${askId}`).click();
      await page.getByTestId("boring-decision-desk").waitFor();
      const targetCard = page.locator(`[data-ask-id="${askId}"][data-targeted="true"]`);
      await targetCard.waitFor({ timeout: 10_000 });
      assert.equal(await targetCard.isVisible(), true, `${c.label} ask is visible and highlighted`);
      assert.match(await targetCard.innerText(), new RegExp(c.decides));
      const leanBtn = page.getByTestId(`decide-chat-lean-${askId}`);
      assert.equal(await leanBtn.isVisible(), true, `${c.label} ask lean button visible`);
      assert.match(await leanBtn.innerText(), new RegExp(c.lean));
      const altBtn = page.getByTestId(`decide-chat-alt-${askId}-0`);
      assert.equal(await altBtn.isVisible(), true, `${c.label} ask alt option visible`);
      assert.match(await altBtn.innerText(), new RegExp(c.alt));
    });
  }
});

test("One Decide: jumping to an ask in an asleep project reveals and highlights it", { skip, timeout: 120_000 }, async t => {
  const sleepyWorker = {
    id: "rn-sleepy-worker",
    title: "Sleepy Worker",
    status: "idle",
    provider: "codex",
    cwd: "/workspace/sleepy",
    labels: { team: "sleepy", lane: "desk", role: "worker" },
  };
  const chatEntries = [
    {
      item: {
        type: "assistant_message",
        text: "```vs:decision\nsummary: Asleep ask s1\ndecides: Whether sleepy project ships s1\ndo: Ship s1\nalt: Hold s1\n```",
      },
      timestamp: "2026-12-22T20:30:00.000Z",
      seqStart: 1,
    },
  ];
  let mirroredId = "";
  const buildItems = () => [
    ask("a1", "vibesquad", { ask: "Awake ask a1" }),
    ask("s1", "sleepy", { ask: "Asleep ask s1", sourceIds: mirroredId ? [mirroredId] : undefined }),
  ];

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.theme", "dark");
        localStorage.setItem("vs.firstRunDone", "1");
        localStorage.setItem("vs.panes.v1", JSON.stringify({ leftTabs: ["rn-sleepy-worker"], rightTabs: [], leftActiveId: "rn-sleepy-worker", rightActiveId: null, split: false, activePane: "left" }));
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify([sleepyWorker])} }) });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: REGISTRY_WITH_ASLEEP })],
        ["**/api/auth/status", route => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, route => route.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/proposals/find*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: buildItems() } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, route => route.fulfill({
          json: { entries: route.request().url().includes("rn-sleepy-worker") ? chatEntries : [], hasOlder: false },
        })],
      ],
      url: baseUrl + "/?team=sleepy&calm=1&agent=rn-sleepy-worker",
    });
    await page.getByTestId("shell-v2-frame").waitFor();
    const chatCard = page.getByTestId("decision-card-inline").filter({ hasText: "Asleep ask s1" });
    await chatCard.waitFor({ timeout: 10_000 });
    mirroredId = await chatCard.getAttribute("data-ask-id");
    assert.ok(mirroredId, "sleepy worker chat card has ask id");

    await chatCard.getByTestId(`decision-jump-${mirroredId}`).click();
    await page.getByTestId("boring-decision-desk").waitFor();
    await page.getByTestId("boring-decision-refresh").click();
    const targetCard = page.locator('[data-ask-id="s1"][data-targeted="true"]');
    await targetCard.waitFor({ timeout: 10_000 });
    assert.equal(await targetCard.isVisible(), true, "asleep project ask is visible and highlighted");
    assert.match(await page.getByTestId("boring-decision-pill-sleepy").getAttribute("class") ?? "", /\bon\b/, "sleepy pill turned on");
    assert.equal(await page.getByTestId("decide-asleep-scope").count(), 0, "asleep scope banner cleared after reveal");
  });
});

test("One Decide: jumping to an ask excluded by project filter reveals and highlights it", { skip, timeout: 120_000 }, async t => {
  const vsWorker = {
    id: "rn-vs-worker",
    title: "VS Worker",
    status: "idle",
    provider: "codex",
    cwd: "/workspace/vibesquad",
    labels: { team: "vibesquad", lane: "desk", role: "worker" },
  };
  const chatEntries = [
    {
      item: {
        type: "assistant_message",
        text: "```vs:decision\nsummary: Filtered ask a1\ndecides: Whether filtered ask a1 reveals\ndo: Reveal a1\nalt: Leave hidden\n```",
      },
      timestamp: "2026-12-22T20:35:00.000Z",
      seqStart: 1,
    },
  ];
  let mirroredId = "";
  const buildItems = () => [
    ask("a1", "vibesquad", { ask: "Filtered ask a1", sourceIds: mirroredId ? [mirroredId] : undefined }),
    ask("o1", "other", { ask: "Other ask o1" }),
  ];
  const registryWithOther = {
    ...REGISTRY_WITH_ASLEEP,
    teams: [
      ...REGISTRY_WITH_ASLEEP.teams,
      { id: "other", name: "Other Project", color: "#22aa88", paths: [], lanes: [] },
    ],
  };
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registryWithOther })],
        ["**/api/auth/status", route => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, route => route.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/proposals/find*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: buildItems() } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, route => route.fulfill({
          json: { entries: route.request().url().includes("rn-vs-worker") ? chatEntries : [], hasOlder: false },
        })],
      ],
      url: baseUrl + "/?team=vibesquad&calm=1&agent=rn-vs-worker",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.theme", "dark");
        localStorage.setItem("vs.firstRunDone", "1");
        localStorage.setItem("vs.panes.v1", JSON.stringify({ leftTabs: ["rn-vs-worker"], rightTabs: [], leftActiveId: "rn-vs-worker", rightActiveId: null, split: false, activePane: "left" }));
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify([vsWorker])} }) });
            }, 0);
          }
          close() {}
        };
      `,
    });
    await page.getByTestId("shell-v2-frame").waitFor();
    const chatCard = page.getByTestId("decision-card-inline").filter({ hasText: "Filtered ask a1" });
    await chatCard.waitFor({ timeout: 10_000 });
    mirroredId = await chatCard.getAttribute("data-ask-id");
    assert.ok(mirroredId, "vs worker chat card has ask id");

    // Open Decide, refresh so a1 carries sourceIds=[mirroredId], then exclude vibesquad via filter pill.
    await page.getByTestId("boring-decisions-nav").click();
    await page.getByTestId("boring-decision-desk").waitFor();
    await page.getByTestId("boring-decision-refresh").click();
    await page.locator('[data-ask-id="a1"]').waitFor();
    await page.getByTestId("boring-decision-pill-vibesquad").click();
    await page.locator('[data-ask-id="a1"]').waitFor({ state: "detached" });

    // Return to the worker chat (filter override persists in localStorage) and jump back to a1.
    await page.goto(baseUrl + "/?team=vibesquad&calm=1&agent=rn-vs-worker");
    await page.getByTestId("shell-v2-frame").waitFor();
    await chatCard.waitFor({ timeout: 10_000 });
    await chatCard.getByTestId(`decision-jump-${mirroredId}`).click();
    await page.getByTestId("boring-decision-desk").waitFor();
    const targetCard = page.locator('[data-ask-id="a1"][data-targeted="true"]');
    await targetCard.waitFor({ timeout: 10_000 });
    assert.equal(await targetCard.isVisible(), true, "filtered-out ask is visible and highlighted");
    assert.match(await page.getByTestId("boring-decision-pill-vibesquad").getAttribute("class") ?? "", /\bon\b/, "vibesquad pill turned back on");
  });
});

test("One Decide: jumping to an ask in Deferred expands Deferred and highlights it", { skip, timeout: 120_000 }, async t => {
  const now = Date.now();
  const items = [
    ask("d1", "vibesquad", { kind: "answer", ask: "Older creative d1", lean: undefined, alts: undefined, ts: now - 120_000 }),
    ask("d2", "vibesquad", { kind: "answer", ask: "Deferred creative d2", lean: undefined, alts: undefined, ts: now - 60_000 }),
  ];
  await visit(t, { items, path: "/?demo=1&riff=1&calm=1", shell: "classic" }, async page => {
    await page.getByRole("button", { name: "Home", exact: true }).click();
    await page.getByTestId("boring-home-view").waitFor();
    await page.getByRole("button", { name: "Deferred creative d2" }).click();
    await page.getByTestId("boring-decision-desk").waitFor();
    const deferredFold = page.getByTestId("boring-decision-deferred");
    await deferredFold.waitFor();
    const targetCard = page.locator('[data-ask-id="d2"][data-targeted="true"]');
    await targetCard.waitFor({ timeout: 10_000 });
    assert.equal(await deferredFold.getAttribute("open"), "", "Deferred <details> must be open");
    assert.equal(await targetCard.isVisible(), true, "Deferred ask is visible and highlighted");
  });
});

test("One Decide: gone notice stays hidden while data is loading and appears once loaded data shows the ask missing", { skip, timeout: 120_000 }, async t => {
  const overlord = {
    id: "rn-overlord-load",
    title: "Overlord",
    status: "idle",
    provider: "codex",
    cwd: "/workspace/project",
    labels: { team: "vibesquad", lane: "hub", role: "lead" },
  };
  const registry = {
    teams: [{ id: "vibesquad", name: "VibeSquad", color: "#8b5cf6", lanes: [{ id: "hub", name: "Hub", hub: true }] }],
    folders: [],
  };
  let decisionsCalls = 0;
  let timelineRequested = false;
  let releaseTimeline;
  const timelineGate = new Promise(resolve => { releaseTimeline = resolve; });

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "classic");
        localStorage.setItem("vs.theme", "dark");
        localStorage.setItem("vs.firstRunDone", "1");
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify([overlord])} }) });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/api/auth/status", route => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, route => route.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/proposals/find*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", route => {
          decisionsCalls++;
          const items = decisionsCalls === 1 ? [ask("a-gone", "vibesquad", { ask: "Ask gone on refresh" })] : [];
          return route.fulfill({ json: { items } });
        }],
        [/\/runner\/agents\/rn-overlord-load\/timeline\?/, async route => {
          timelineRequested = true;
          await timelineGate;
          await route.fulfill({ json: { entries: [], hasOlder: false } });
        }],
      ],
      url: baseUrl + "/?riff=1&calm=1&team=vibesquad",
    });

    await page.getByRole("button", { name: "Home", exact: true }).click();
    await page.getByTestId("boring-home-view").waitFor();
    await page.getByRole("button", { name: "Ask gone on refresh" }).click();
    await page.getByTestId("boring-decision-desk").waitFor();
    await page.getByTestId("boring-decision-refresh").click();
    await page.waitForTimeout(500);

    assert.equal(timelineRequested, true, "delayed timeline response was actually requested and held");
    assert.equal(await page.getByTestId("decide-ask-gone-notice").count(), 0, "gone notice must not appear while chat timeline is still loading");

    releaseTimeline();
    await page.getByTestId("decide-ask-gone-notice").waitFor({ timeout: 10_000 });
    assert.equal(await page.getByTestId("decide-ask-gone-notice").isVisible(), true, "gone notice appears once loaded data shows the ask is missing");
  });
});

test("One Decide: unlogged Overlord and hub-fallback vs:decision offers appear on Decide opened directly with equal counts", { skip, timeout: 120_000 }, async t => {
  const hubOverlord = {
    id: "rn-hub-overlord-7",
    title: "Overlord",
    status: "idle",
    provider: "codex",
    cwd: "/workspace/vibesquad",
    labels: { team: "vibesquad", lane: "hub", role: "lead" },
  };
  const alphaOverlord = {
    id: "rn-alpha-overlord-7",
    title: "Overlord",
    status: "idle",
    provider: "codex",
    cwd: "/workspace/alpha",
    labels: { team: "alpha", lane: "hub", role: "lead" },
  };
  const registry = {
    teams: [
      { id: "vibesquad", name: "VibeSquad", color: "#8b5cf6", lanes: [{ id: "hub", name: "Hub", hub: true }] },
      { id: "alpha", name: "Alpha", color: "#22c55e", lanes: [{ id: "hub", name: "Hub", hub: true }] },
      // beta has no Overlord of its own, so its right-stack chat falls back to the hub Overlord.
      { id: "beta", name: "Beta", color: "#f59e0b", lanes: [{ id: "work", name: "Work" }] },
    ],
    folders: [],
  };
  const timelines = {
    [alphaOverlord.id]: [{
      item: {
        type: "assistant_message",
        text: "```vs:decision\nsummary: Alpha Overlord unlogged offer?\ndecides: Whether Alpha ships now\ndo: Ship Alpha\nalt: Hold Alpha\n```",
      },
      timestamp: "2026-12-22T20:10:00.000Z",
      seqStart: 1,
    }],
    [hubOverlord.id]: [{
      item: {
        type: "assistant_message",
        text: "```vs:decision\nsummary: Hub fallback offer for Beta?\ndecides: Whether Beta takes the hub plan\ndo: Use hub plan\nalt: Keep local plan\n```",
      },
      timestamp: "2026-12-22T20:20:00.000Z",
      seqStart: 1,
    }],
  };
  const parseNum = (text, re) => {
    const m = text.match(re);
    assert.ok(m, `expected number matching ${re} in ${JSON.stringify(text)}`);
    return Number(m[1]);
  };

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.theme", "dark");
        localStorage.setItem("vs.firstRunDone", "1");
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify([hubOverlord, alphaOverlord])} }) });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/api/auth/status", route => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, route => route.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/proposals/find*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [ask("d1", "beta", { ask: "Beta logged decision" })] } })],
        [/\/runner\/agents\/([^/]+)\/timeline\?/, route => {
          const match = new URL(route.request().url()).pathname.match(/\/runner\/agents\/([^/]+)\/timeline/);
          const id = match ? decodeURIComponent(match[1]) : "";
          return route.fulfill({ json: { entries: timelines[id] ?? [], hasOlder: false } });
        }],
      ],
      url: baseUrl + "/?riff=1&calm=1&team=beta&view=decisions",
    });

    await page.getByTestId("shell-v2-frame").waitFor();
    await page.getByTestId("boring-decision-desk").waitFor();
    const chatAsks = page.getByTestId("decide-chat-asks");
    await chatAsks.getByText("Alpha Overlord unlogged offer?").waitFor({ timeout: 10_000 });
    await chatAsks.getByText("Hub fallback offer for Beta?").waitFor({ timeout: 10_000 });
    await page.locator('[data-ask-id="d1"]').waitFor({ timeout: 10_000 });

    const headerText = await page.getByTestId("shell-v2-decide-open").innerText();
    const navText = await page.getByTestId("boring-decisions-nav-count").innerText();
    const railText = await page.getByTestId("shell-v2-rail-decide").innerText();
    const headingText = await page.getByTestId("one-decide-count").innerText();

    const headerCount = parseNum(headerText, /(\d+)/);
    const navCount = parseNum(navText, /(\d+)/);
    const railCount = parseNum(railText, /(\d+)/);
    const headingCount = parseNum(headingText, /^(\d+)\s+asks?\s+need/);

    // Count all visible cards plus any cards tucked inside Deferred.
    const asksShown = await page.evaluate(() => {
      const ids = new Set();
      document.querySelectorAll("[data-ask-id]").forEach((el) => {
        const id = el.getAttribute("data-ask-id");
        if (id) ids.add(id);
      });
      return ids.size;
    });

    assert.equal(await chatAsks.locator("[data-ask-id]").count(), 2, "both unlogged Overlord offers render as cards");
    assert.equal(asksShown, 3, "2 unlogged offers + 1 logged decision shown");
    assert.equal(headerCount, asksShown, `header badge (${headerText}) should equal asks shown (${asksShown})`);
    assert.equal(navCount, asksShown, `top nav badge (${navText}) should equal asks shown (${asksShown})`);
    assert.equal(railCount, asksShown, `rail badge (${railText}) should equal asks shown (${asksShown})`);
    assert.equal(headingCount, asksShown, `page heading (${headingText}) should equal asks shown (${asksShown})`);
  });
});

test("One Decide fix 1: cockpit Wireframe -> Decide hides panel with no tab pressed and restores unsaved work; Home -> Decide leaves Try unpressed (df03b2ba3)", { skip, timeout: 120_000 }, async t => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&calm=1&team=vibesquad",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.theme", "dark");`,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: REGISTRY_WITH_ASLEEP })],
        ["**/api/auth/status", route => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { localAccess: "owner" } })],
        ["**/__vibesquad/proposals/find*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [ask("k1")] } })],
        ["**/wireframe*", route => route.fulfill({ status: 503, json: { error: "offline" } })],
      ],
    });
    const wfTab = page.locator("#station-tab-wireframe");
    const tryTab = page.locator("#station-tab-try");
    const wf = page.getByTestId("wireframe-station");
    await wfTab.waitFor();
    assert.equal(await tryTab.getAttribute("aria-pressed"), "true", "with no station open, Try starts pressed");

    // Open Wireframe from cockpit strip and add unsaved work without blurring.
    // Wireframe R2 opens on the "Pick a screen" mock picker when no screen is specified; switch to Boxes to draft.
    await wfTab.click();
    await page.getByTestId("wf-view-boxes").click();
    await wf.waitFor();
    assert.equal(await wfTab.getAttribute("aria-pressed"), "true");
    await wf.locator(".wf-stamp").first().click();
    const titleInput = wf.locator('input[aria-label="Box title"]');
    await titleInput.waitFor();
    await titleInput.fill("Cockpit unsaved title");
    await page.waitForTimeout(100);

    // Open Decide over Wireframe: no station tab may look pressed, panel is hidden.
    await page.getByTestId("shell-v2-decide-open").click();
    await page.getByTestId("boring-decision-desk").waitFor();
    const pressedOverWf = await page.evaluate(() =>
      [...document.querySelectorAll('[id^="station-tab-"]')].filter(e => e.getAttribute("aria-pressed") === "true").map(e => e.id),
    );
    assert.deepEqual(pressedOverWf, [], "no station button looks pressed while Decide hides Wireframe");
    assert.equal(await wf.isVisible(), false, "Wireframe panel is hidden behind Decide");

    // Pressing Wireframe brings it back with its unsaved work.
    await wfTab.click();
    await wf.waitFor({ state: "visible" });
    assert.equal(await wfTab.getAttribute("aria-pressed"), "true");
    assert.match(await wf.locator(".wf-view.on em").innerText(), /1 box/, "added wireframe box survives");
    assert.equal(await wf.locator('input[aria-label="Box title"]').inputValue(), "Cockpit unsaved title", "unsaved title survives");

    // Returning to Home clears the station selection; opening Decide on Home (!cockpit) leaves Try unpressed because
    // df03b2ba3 made Try a panel-opening tab off-cockpit (tryOpensPanel = !cockpit || skinOn).
    await page.getByTestId("shell-v2-decide-open").click();
    await page.getByTestId("boring-decision-desk").waitFor();
    await page.getByRole("button", { name: "Home", exact: true }).click();
    await page.getByTestId("boring-home-view").waitFor();
    await page.getByTestId("shell-v2-decide-open").click();
    await page.getByTestId("boring-decision-desk").waitFor();
    assert.equal(await tryTab.getAttribute("aria-pressed"), "false", "off-cockpit with no station open, Try stays unpressed");
  });
});

test("One Decide fix 2: awake project pill includes chat asks and matches heading while asleep pill keeps its own count", { skip, timeout: 120_000 }, async t => {
  const overlord = {
    id: "rn-ov-fix2",
    title: "Overlord",
    status: "idle",
    provider: "codex",
    cwd: "/workspace/vibesquad",
    labels: { team: "vibesquad", lane: "hub", role: "lead" },
  };
  const registry = {
    folders: [{ name: "Sleep", asleep: true }],
    teams: [
      { id: "vibesquad", name: "VibeSquad", color: "#8b5cf6", lanes: [{ id: "hub", name: "Hub", hub: true }] },
      { id: "sleepy", name: "Sleepy Project", color: "#556677", folder: "Sleep", paths: [], lanes: [] },
    ],
  };
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?riff=1&calm=1&team=vibesquad&view=decisions",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.theme", "dark");
        localStorage.setItem("vs.firstRunDone", "1");
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify([overlord])} }) });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/api/auth/status", route => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, route => route.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/proposals/find*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [ask("f2a"), ask("f2b"), ask("s1", "sleepy")] } })],
        [/\/runner\/agents\/rn-ov-fix2\/timeline\?/, route => route.fulfill({
          json: {
            entries: [{
              item: { type: "assistant_message", text: "```vs:decision\nsummary: Chat ask in pill?\ndecides: Count check\ndo: Yes\nalt: No\n```" },
              timestamp: "2026-12-22T20:15:00.000Z",
              seqStart: 1,
            }],
            hasOlder: false,
          },
        })],
      ],
    });
    await page.getByTestId("decide-chat-asks").getByText("Chat ask in pill?").waitFor({ timeout: 10_000 });
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "3 asks need you");
    assert.equal(await page.getByTestId("boring-decision-pill-vibesquad").locator(".boring-decision-pill-count").innerText(), "3", "awake pill includes chat ask");
    assert.equal(await page.getByTestId("boring-decision-pill-sleepy").locator(".boring-decision-pill-count").innerText(), "1", "asleep pill keeps its own count");
  });
});

test("One Decide pills: chat ask + proposal shows 2; suppressed mirror with no proposals shows 0", { skip, timeout: 120_000 }, async t => {
  const alphaLead = {
    id: "rn-ov-alpha",
    title: "Alpha Lead",
    status: "idle",
    provider: "codex",
    cwd: "/workspace/alpha",
    labels: { team: "alpha", lane: "hub", role: "lead" },
  };
  const betaLead = {
    id: "rn-ov-beta",
    title: "Beta Lead",
    status: "idle",
    provider: "codex",
    cwd: "/workspace/beta",
    labels: { team: "beta", lane: "hub", role: "lead" },
  };
  const registry = {
    folders: [],
    teams: [
      { id: "alpha", name: "Alpha", color: "#8b5cf6", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "main", name: "Main", code: "mn" }] },
      { id: "beta", name: "Beta", color: "#3b82f6", lanes: [{ id: "hub", name: "Hub", hub: true }] },
    ],
  };
  const betaOfferTs = "2026-12-22T20:10:00.000Z";
  const alphaProposal = {
    laneId: "main",
    authorizationState: "none",
    proposal: {
      id: "prop-alpha-01",
      title: "Alpha Waiting Proposal",
      summary: "Proposal for pill count test",
      status: "open",
      revision: 1,
      promise: { kind: "deliver", direction: "Ship alpha", spendingLimit: { maxUnits: 5, maxUsd: 100, maxTokens: 1e6 } },
    },
  };
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?riff=1&calm=1&team=alpha&view=decisions",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.theme", "dark");
        localStorage.setItem("vs.firstRunDone", "1");
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify([alphaLead, betaLead])} }) });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/api/auth/status", route => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, route => route.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/proposals/find*", route => {
          const u = new URL(route.request().url());
          if (u.searchParams.get("pending") === "1") {
            const items = u.searchParams.get("teamId") === "alpha" ? [alphaProposal] : [];
            return route.fulfill({ json: { ok: true, items } });
          }
          if (u.searchParams.get("teamId") === "alpha" && u.searchParams.get("proposalId") === alphaProposal.proposal.id) {
            return route.fulfill({ json: { ok: true, ...alphaProposal } });
          }
          return route.fulfill({ status: 404, json: { ok: false, error: "not found" } });
        }],
        ["**/__vibesquad/decisions", route => route.fulfill({
          json: {
            items: [ask("beta-mirror", "beta", { sourceRef: `message:${betaLead.id}/${betaOfferTs}` })],
          },
        })],
        [/\/runner\/agents\/rn-ov-alpha\/timeline\?/, route => route.fulfill({
          json: {
            entries: [{
              item: { type: "assistant_message", text: "```vs:decision\nsummary: Alpha chat ask?\ndecides: Alpha count\ndo: Yes\nalt: No\n```" },
              timestamp: "2026-12-22T20:15:00.000Z",
              seqStart: 1,
            }],
            hasOlder: false,
          },
        })],
        [/\/runner\/agents\/rn-ov-beta\/timeline\?/, route => route.fulfill({
          json: {
            entries: [
              {
                item: { type: "assistant_message", text: "```vs:decision\nsummary: Beta answered ask?\ndecides: Mirror suppression\ndo: Yes\nalt: No\n```" },
                timestamp: betaOfferTs,
                seqStart: 1,
              },
              {
                item: { type: "user_message", text: "Approved: Yes. Go ahead." },
                timestamp: "2026-12-22T20:11:00.000Z",
                seqStart: 2,
              },
            ],
            hasOlder: false,
          },
        })],
      ],
    });
    await page.getByTestId("decide-chat-asks").getByText("Alpha chat ask?").waitFor({ timeout: 10_000 });
    await page.getByTestId("boring-proposals-waiting").waitFor({ timeout: 10_000 });
    await page.waitForFunction(() => document.querySelector('[data-testid="boring-decision-pill-alpha"] .boring-decision-pill-count')?.textContent === "2", { timeout: 10_000 });
    await page.waitForFunction(() => document.querySelector('[data-testid="boring-decision-pill-beta"] .boring-decision-pill-count')?.textContent === "0", { timeout: 10_000 });
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "2 items need you (1 ask, 1 proposal)", "heading matches pills: chat ask + waiting proposal, excluding suppressed mirrors");
    const alphaPill = page.getByTestId("boring-decision-pill-alpha");
    const betaPill = page.getByTestId("boring-decision-pill-beta");
    assert.equal(await alphaPill.locator(".boring-decision-pill-count").innerText(), "2", "chat ask + waiting proposal");
    assert.equal(await alphaPill.getAttribute("aria-label"), "Alpha, 2 open");
    assert.equal(await betaPill.locator(".boring-decision-pill-count").innerText(), "0", "suppressed mirror with no proposals");
    assert.equal(await betaPill.getAttribute("aria-label"), "Beta, 0 open");
  });
});

test("One Decide fix 3: phone 390 Decide wrapper keeps 10px top and side padding", { skip, timeout: 120_000 }, async t => {
  await visit(t, { items: [ask("p1")], width: 390, height: 844 }, async page => {
    await page.locator("#shell-v2-phone-tab-needs").click();
    await page.getByTestId("boring-decision-desk").waitFor();
    const pad = await page.getByTestId("boring-decision-desk").evaluate(el => {
      const wrap = el.parentElement;
      const cs = wrap ? getComputedStyle(wrap) : null;
      return cs ? { top: cs.paddingTop, right: cs.paddingRight, left: cs.paddingLeft } : null;
    });
    assert.deepEqual(pad, { top: "10px", right: "10px", left: "10px" });
  });
});

test("One Decide fix 4: heading gets focus on button open, not direct ?view=decisions or refresh; chat jump keeps focusing card", { skip, timeout: 120_000 }, async t => {
  await visit(t, { items: [ask("f4a")], path: "/?demo=1&riff=1&calm=1&team=vibesquad&view=decisions" }, async page => {
    await page.getByTestId("boring-decision-desk").waitFor();
    const heading = page.locator("h1.boring-one-decide-title");
    assert.equal(await heading.getAttribute("tabindex"), "-1");
    assert.equal(await heading.evaluate(el => document.activeElement === el), false, "direct ?view=decisions must not steal focus to heading");

    const input = page.getByTestId("boring-decision-input-f4a");
    await input.focus();
    await page.getByTestId("boring-decision-refresh").click();
    await page.waitForTimeout(200);
    assert.equal(await heading.evaluate(el => document.activeElement === el), false, "data refresh must not steal focus to heading");

    // Leave to Home and open Decide from button -> focuses heading.
    await page.getByRole("button", { name: "Home", exact: true }).click();
    await page.getByTestId("boring-home-view").waitFor();
    await page.getByTestId("shell-v2-decide-open").click();
    await page.getByTestId("boring-decision-desk").waitFor();
    await page.waitForFunction(() => document.activeElement?.matches("h1.boring-one-decide-title"));
    assert.equal(await heading.evaluate(el => document.activeElement === el), true, "opening Decide from button focuses heading");
  });
});

test("One Decide fix 5: chat ask card shows Sending… while send is in flight", { skip, timeout: 120_000 }, async t => {
  const overlord = {
    id: "rn-ov-fix5",
    title: "Overlord",
    status: "idle",
    provider: "codex",
    cwd: "/workspace/vibesquad",
    labels: { team: "vibesquad", lane: "hub", role: "lead" },
  };
  const registry = {
    folders: [],
    teams: [{ id: "vibesquad", name: "VibeSquad", color: "#8b5cf6", lanes: [{ id: "hub", name: "Hub", hub: true }] }],
  };
  let releaseSend;
  const sendGate = new Promise(resolve => { releaseSend = resolve; });
  let sendHit = false;
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?riff=1&calm=1&team=vibesquad&view=decisions",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.theme", "dark");
        localStorage.setItem("vs.firstRunDone", "1");
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify([overlord])} }) });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/api/auth/status", route => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, route => route.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/proposals/find*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [] } })],
        [/\/runner\/agents\/rn-ov-fix5\/timeline\?/, route => route.fulfill({
          json: {
            entries: [{
              item: { type: "assistant_message", text: "```vs:decision\nsummary: Slow send chat ask?\ndecides: Sending text check\ndo: Ship it\nalt: Hold it\n```" },
              timestamp: "2026-12-22T20:25:00.000Z",
              seqStart: 1,
            }],
            hasOlder: false,
          },
        })],
        [/\/runner\/agents\/rn-ov-fix5\/input$/, async route => {
          sendHit = true;
          await sendGate;
          await route.fulfill({ json: { ok: true } });
        }],
      ],
    });
    const card = page.locator('[data-testid^="decide-chat-ask-"]').first();
    await card.getByText("Slow send chat ask?").waitFor({ timeout: 10_000 });
    await card.locator('[data-testid^="decide-chat-lean-"]').click();
    const status = card.locator('[data-testid^="decide-chat-sending-"]');
    await status.waitFor({ timeout: 5_000 });
    assert.equal(sendHit, true, "send POST reached the delayed endpoint");
    assert.equal(await status.innerText(), "Sending…");
    releaseSend();
    await card.waitFor({ state: "detached", timeout: 5_000 });
  });
});

test("One Decide 1a: leaving Decide after clicking Wireframe keeps Wireframe open with draft intact instead of switching to Try", { skip, timeout: 120_000 }, async t => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&calm=1&team=vibesquad",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.theme", "dark");`,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: REGISTRY_WITH_ASLEEP })],
        ["**/api/auth/status", route => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { localAccess: "owner" } })],
        ["**/__vibesquad/proposals/find*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [ask("k1a")] } })],
        ["**/wireframe*", route => route.fulfill({ status: 503, json: { error: "offline" } })],
      ],
    });
    const wfTab = page.locator("#station-tab-wireframe");
    const tryTab = page.locator("#station-tab-try");
    const wf = page.getByTestId("wireframe-station");
    await wfTab.waitFor();

    // Wireframe R2 opens on the "Pick a screen" mock picker when no screen is specified; switch to Boxes to draft.
    await wfTab.click();
    await page.getByTestId("wf-view-boxes").click();
    await wf.waitFor();
    await wf.locator(".wf-stamp").first().click();
    const titleInput = wf.locator('input[aria-label="Box title"]');
    await titleInput.waitFor();
    await titleInput.fill("Keep across return");
    await page.waitForTimeout(100);

    // Open Decide: no station tab reads as pressed, Wireframe is hidden.
    await page.getByTestId("shell-v2-decide-open").click();
    await page.getByTestId("boring-decision-desk").waitFor();
    const pressedOverWf = await page.evaluate(() =>
      [...document.querySelectorAll('[id^="station-tab-"]')].filter(e => e.getAttribute("aria-pressed") === "true").map(e => e.id),
    );
    assert.deepEqual(pressedOverWf, [], "no station pressed while Decide hides Wireframe");
    assert.equal(await wf.isVisible(), false, "Wireframe hidden while Decide is open");

    // Click Wireframe while on Decide, then go back (browser Back) to return from Decide.
    await wfTab.click();
    await wf.waitFor({ state: "visible" });
    await page.goBack();
    await wf.waitFor({ state: "visible" });
    assert.equal(await wfTab.getAttribute("aria-pressed"), "true", "leaving Decide keeps Wireframe selected, not Try");
    assert.equal(await tryTab.getAttribute("aria-pressed"), "false");
    assert.equal(await wf.locator('input[aria-label="Box title"]').inputValue(), "Keep across return", "draft stays intact");
  });
});

// Round 2 UX findings (desk234)

test("One Decide R2 fix 1: page total, top tab, rail badge, Home badge, Home project card, and pills match with proposals", { skip, timeout: 120_000 }, async t => {
  const alphaLead = {
    id: "rn-r2-alpha",
    title: "Alpha Lead",
    status: "idle",
    provider: "codex",
    cwd: "/workspace/alpha",
    labels: { team: "alpha", lane: "hub", role: "lead" },
  };
  const alphaWorker = {
    id: "rn-r2-worker",
    title: "Alpha Worker",
    status: "idle",
    provider: "codex",
    cwd: "/workspace/alpha",
    labels: { team: "alpha", lane: "main", role: "worker", "needs-you": "pick", "needs-you-reason": "Pick A or B" },
  };
  const registry = {
    folders: [{ name: "Sleep", asleep: true }],
    teams: [
      { id: "alpha", name: "Alpha", color: "#8b5cf6", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "main", name: "Main", code: "mn" }] },
      { id: "sleepy", name: "Sleepy", color: "#556677", folder: "Sleep", paths: [], lanes: [] },
    ],
  };
  const alphaProposal = {
    laneId: "main",
    authorizationState: "none",
    proposal: {
      id: "prop-r2-01",
      title: "Alpha R2 Proposal",
      summary: "Waiting proposal",
      status: "open",
      revision: 1,
      promise: { kind: "deliver", direction: "Ship alpha", spendingLimit: { maxUnits: 5, maxUsd: 100, maxTokens: 1e6 } },
    },
  };
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?riff=1&calm=1&team=alpha&view=decisions",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.theme", "dark");
        localStorage.setItem("vs.firstRunDone", "1");
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify([alphaLead, alphaWorker])} }) });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/api/auth/status", route => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, route => route.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/proposals/find*", route => {
          const u = new URL(route.request().url());
          if (u.searchParams.get("pending") === "1") {
            return route.fulfill({ json: { ok: true, items: u.searchParams.get("teamId") === "alpha" ? [alphaProposal] : [] } });
          }
          if (u.searchParams.get("teamId") === "alpha" && u.searchParams.get("proposalId") === alphaProposal.proposal.id) {
            return route.fulfill({ json: { ok: true, ...alphaProposal } });
          }
          return route.fulfill({ status: 404, json: { ok: false, error: "not found" } });
        }],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [ask("r2-a1", "alpha"), ask("r2-s1", "sleepy")] } })],
        [/\/runner\/agents\/rn-r2-alpha\/timeline\?/, route => route.fulfill({ json: { entries: [], hasOlder: false } })],
      ],
    });
    await page.getByTestId("boring-proposals-waiting").waitFor({ timeout: 10_000 });
    await page.waitForFunction(() => document.querySelector('[data-testid="boring-decision-pill-alpha"] .boring-decision-pill-count')?.textContent === "2", { timeout: 10_000 });

    // 1 ask + 1 waiting proposal = 2 everywhere (worker attention row without card is outside total)
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "2 items need you (1 ask, 1 proposal)", "page total includes waiting proposal");
    assert.match(await page.getByTestId("shell-v2-decide-open").innerText(), /(?<!\d)2(?!\d)/, "top tab badge includes waiting proposal");
    assert.match(await page.getByTestId("shell-v2-rail-decide").innerText(), /(?<!\d)2(?!\d)/, "sidebar badge includes waiting proposal");
    assert.equal(await page.getByTestId("boring-decision-pill-alpha").locator(".boring-decision-pill-count").innerText(), "2", "pill does not double-count proposal");
    assert.match(await page.getByTestId("boring-decision-squad-alpha").locator(".boring-decision-squad-count").innerText(), /decision/i, "group header count label makes scope clear");

    // Navigate to Home: counts stay 2 on top tab, rail, and Home project card (not raw agent attention count)
    await page.getByRole("button", { name: "Home", exact: true }).click();
    await page.getByTestId("boring-home-view").waitFor();
    assert.match(await page.getByTestId("shell-v2-decide-open").innerText(), /(?<!\d)2(?!\d)/, "top tab stays 2 on Home");
    assert.match(await page.getByTestId("shell-v2-rail-decide").innerText(), /(?<!\d)2(?!\d)/, "rail stays 2 on Home");
    const alphaCard = page.getByTestId("home-project-alpha");
    await alphaCard.getByRole("button", { name: "2 need you in Alpha" }).waitFor({ timeout: 5_000 });
    assert.equal(await alphaCard.locator(".home-attention").innerText(), "2 need you", "Home project card uses unified Decide count");
  });
});

for (const vp of [{ width: 1440, height: 900 }, { width: 1280, height: 800 }]) {
  test(`One Decide R2 fix 2: blocked Build tile jump lands fully in view and focused at ${vp.width}x${vp.height}`, { skip, timeout: 120_000 }, async t => {
    const registry = {
      folders: [],
      teams: [{ id: "vibesquad", name: "VibeSquad", color: "#8b5cf6", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "main", name: "Main", code: "mn" }] }],
    };
    const manyAsks = Array.from({ length: 12 }, (_, i) => ask(`b2-${i + 1}`, "vibesquad", { lane: "main" }));
    const scheduler = {
      ok: true,
      projects: { vibesquad: { currentWave: 1, kickoffCount: 0, held: false } },
      work: [{
        workId: "w-blocked-1",
        project: "vibesquad",
        lane: "main",
        wave: 1,
        state: "blocked",
        nextAction: "Unblock release gate",
        promiseRef: "proposal:prop-block-1",
      }],
    };
    await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        url: baseUrl + "/?riff=1&calm=1&team=vibesquad",
        contextOptions: { viewport: vp },
        initScript: `
          localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
          localStorage.setItem("vs.shell", "v2");
          localStorage.setItem("vs.theme", "dark");
          localStorage.setItem("vs.firstRunDone", "1");
          window.EventSource = class {
            constructor() {
              setTimeout(() => {
                this.onopen?.();
                this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: [] }) });
              }, 0);
            }
            close() {}
          };
        `,
        routeHandlers: [
          ["**/api/teams", route => route.fulfill({ json: registry })],
          ["**/api/auth/status", route => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
          ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
          ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
          ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
          [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
          [/\/__vibesquad\/inbox(?:\?|$)/, route => route.fulfill({ json: { ok: true, cards: [] } })],
          ["**/__vibesquad/scheduler/status*", route => route.fulfill({ json: scheduler })],
          ["**/__vibesquad/proposals/find*", async route => {
            const u = new URL(route.request().url());
            const lateProp = {
              laneId: "main",
              authorizationState: "none",
              proposal: {
                id: "prop-late-1",
                title: "Late Proposal Pushing Layout",
                summary: "Triggers async shift above Blocked work",
                status: "open",
                revision: 1,
                promise: { kind: "deliver", direction: "Push layout down", spendingLimit: { maxUnits: 1, maxUsd: 10, maxTokens: 1e5 } },
              },
            };
            // Delay proposals slightly so layout shifts after initial mount.
            await new Promise(r => setTimeout(r, 250));
            if (u.searchParams.get("pending") === "1") {
              await route.fulfill({ json: { ok: true, items: u.searchParams.get("teamId") === "vibesquad" ? [lateProp] : [] } });
              return;
            }
            if (u.searchParams.get("proposalId") === lateProp.proposal.id) {
              await route.fulfill({ json: { ok: true, ...lateProp } });
              return;
            }
            await route.fulfill({ status: 404, json: { ok: false, error: "not found" } });
          }],
          ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: manyAsks } })],
        ],
      });
      const blockedTile = page.getByTestId("shell-v2-build-node-gated").filter({ hasText: "Unblock release gate" }).locator("button");
      await blockedTile.waitFor({ timeout: 10_000 });
      await blockedTile.click();
      const row = page.getByTestId("decide-blocked-blocked:w-blocked-1");
      await row.waitFor({ timeout: 10_000 });
      await page.getByTestId("boring-proposals-waiting").waitFor({ timeout: 10_000 });
      await page.waitForTimeout(700);
      const result = await row.evaluate(el => {
        const rect = el.getBoundingClientRect();
        let scroller = el.parentElement;
        while (scroller && scroller !== document.documentElement) {
          const cs = getComputedStyle(scroller);
          if (/(auto|scroll)/.test(cs.overflowY) && scroller.scrollHeight > scroller.clientHeight + 2) break;
          scroller = scroller.parentElement;
        }
        const sRect = scroller && scroller !== document.documentElement
          ? scroller.getBoundingClientRect()
          : { top: 0, bottom: window.innerHeight };
        return {
          focused: document.activeElement === el,
          targeted: el.getAttribute("data-targeted"),
          top: Math.round(rect.top),
          bottom: Math.round(rect.bottom),
          sTop: Math.round(sRect.top),
          sBottom: Math.round(sRect.bottom),
        };
      });
      assert.equal(result.targeted, "true", "blocked row is targeted");
      assert.equal(result.focused, true, "blocked row is focused");
      assert.ok(
        result.top >= result.sTop - 1 && result.bottom <= result.sBottom + 1,
        `blocked row must be fully in view at ${vp.width}x${vp.height}: row=${result.top}..${result.bottom}, scroller=${result.sTop}..${result.sBottom}`,
      );
    });
  });
}

for (const vp of [{ width: 390, height: 844 }, { width: 360, height: 800 }]) {
  for (const theme of ["dark", "light"]) {
    test(`One Decide R2 fix 3: phone Send button fully visible at ${vp.width}px ${theme}`, { skip, timeout: 120_000 }, async t => {
      await visit(t, { items: [ask("ph-send-1")], width: vp.width, height: vp.height, theme }, async page => {
        await page.locator("#shell-v2-phone-tab-needs").click();
        await page.getByTestId("boring-decision-desk").waitFor();
        await page.getByTestId("boring-decision-lean-ph-send-1").or(page.getByTestId("boring-decision-alt-ph-send-1-0")).first().click();
        const sendBtn = page.getByTestId("boring-decision-send-btn");
        await sendBtn.waitFor({ timeout: 5_000 });
        const box = await sendBtn.evaluate(el => {
          const r = el.getBoundingClientRect();
          const bar = el.closest(".boring-decision-bar")?.getBoundingClientRect();
          return {
            left: Math.round(r.left),
            right: Math.round(r.right),
            vw: window.innerWidth,
            barRight: bar ? Math.round(bar.right) : window.innerWidth,
            overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        assert.ok(box.left >= 0 && box.right <= box.vw, `Send button clipped at ${vp.width}px ${theme}: ${JSON.stringify(box)}`);
        assert.ok(box.right <= box.barRight + 1, `Send button overflows bar at ${vp.width}px ${theme}: ${JSON.stringify(box)}`);
        assert.ok(box.overflowX <= 1, `Horizontal overflow at ${vp.width}px ${theme}: ${box.overflowX}`);
      });
    });
  }
}

test("One Decide R2 fix 4+5: Waiting in chat section, Build tile jumps, Blocked work neutral/scoped/phone", { skip, timeout: 120_000 }, async t => {
  const pickWorker = {
    id: "rn-r2-pick",
    title: "Review · drawer",
    status: "idle",
    provider: "codex",
    cwd: "/workspace/alpha",
    labels: { team: "alpha", lane: "review", role: "worker", "needs-you": "pick", "needs-you-reason": "pick option A or B" },
  };
  const registry = {
    folders: [{ name: "Sleep", asleep: true }],
    teams: [
      { id: "alpha", name: "Alpha", color: "#8b5cf6", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "main", name: "Main" }, { id: "review", name: "Review" }] },
      { id: "beta", name: "Beta", color: "#3b82f6", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "build", name: "Build" }] },
      { id: "sleepy", name: "Sleepy", color: "#556677", folder: "Sleep", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "nap", name: "Nap" }] },
    ],
  };
  const proposal = {
    laneId: "main",
    authorizationState: "none",
    proposal: {
      id: "prop-jump-1",
      title: "Jumpable Proposal",
      summary: "Proposal tile target check",
      status: "open",
      revision: 1,
      promise: { kind: "deliver", direction: "Ship jump", spendingLimit: { maxUnits: 1, maxUsd: 10, maxTokens: 1e5 } },
    },
  };
  const scheduler = {
    ok: true,
    projects: {
      alpha: { currentWave: 1, kickoffCount: 0, held: false },
      beta: { currentWave: 1, kickoffCount: 0, held: false },
    },
    work: [
      { workId: "w-alpha", project: "alpha", lane: "main", wave: 1, state: "blocked", nextAction: "Alpha blocked item", promiseRef: "proposal:p1" },
      { workId: "w-beta", project: "beta", lane: "build", wave: 1, state: "blocked", nextAction: "Beta blocked item", promiseRef: "proposal:p2" },
      { workId: "w-sleepy", project: "sleepy", lane: "nap", wave: 1, state: "blocked", nextAction: "Sleepy blocked item", promiseRef: "proposal:p3" },
    ],
  };
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?riff=1&calm=1&team=alpha",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.theme", "dark");
        localStorage.setItem("vs.firstRunDone", "1");
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify([pickWorker])} }) });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/api/auth/status", route => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, route => route.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/scheduler/status*", route => route.fulfill({ json: scheduler })],
        ["**/__vibesquad/proposals/find*", route => {
          const u = new URL(route.request().url());
          if (u.searchParams.get("pending") === "1") {
            return route.fulfill({ json: { ok: true, items: u.searchParams.get("teamId") === "alpha" ? [proposal] : [] } });
          }
          if (u.searchParams.get("teamId") === "alpha" && u.searchParams.get("proposalId") === proposal.proposal.id) {
            return route.fulfill({ json: { ok: true, ...proposal } });
          }
          return route.fulfill({ status: 404, json: { ok: false, error: "not found" } });
        }],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [ask("f4-a1", "alpha")] } })],
      ],
    });

    // Click gated worker tile on Build -> lands on its row in "Waiting in chat".
    const workerTile = page.getByTestId("shell-v2-build-node-gated").filter({ hasText: "pick option A or B" }).locator("button");
    await workerTile.waitFor({ timeout: 10_000 });
    await workerTile.click();
    const waitSection = page.getByTestId("decide-waiting-in-chat");
    await waitSection.waitFor({ timeout: 10_000 });
    assert.equal(await page.getByTestId("decide-waiting-in-chat-count").innerText(), "1");
    const waitRow = page.getByTestId("decide-waiting-in-chat-rn-r2-pick");
    await waitRow.waitFor({ timeout: 5_000 });
    assert.equal(await waitRow.getAttribute("data-targeted"), "true", "worker tile targets Waiting in chat row");
    assert.equal(await waitRow.evaluate(el => document.activeElement === el), true, "Waiting in chat row receives focus");

    // Verify order: proposals -> Waiting in chat -> Blocked work.
    const order = await page.evaluate(() => {
      const props = document.querySelector('[data-testid="boring-proposals-waiting"]');
      const wait = document.querySelector('[data-testid="decide-waiting-in-chat"]');
      const blk = document.querySelector('[data-testid="decide-blocked-work"]');
      return Boolean(
        props && wait && blk
        && (props.compareDocumentPosition(wait) & Node.DOCUMENT_POSITION_FOLLOWING)
        && (wait.compareDocumentPosition(blk) & Node.DOCUMENT_POSITION_FOLLOWING),
      );
    });
    assert.equal(order, true, "order is proposals -> Waiting in chat -> Blocked work");

    // Blocked work: caption, neutral row style, scoped to all awake projects (alpha + beta, not sleepy).
    const blocked = page.getByTestId("decide-blocked-work");
    assert.match(await page.getByTestId("decide-blocked-work-note").innerText(), /nothing to answer/i);
    assert.equal(await blocked.getByText("Alpha blocked item").count(), 1);
    assert.equal(await blocked.getByText("Beta blocked item").count(), 1);
    assert.equal(await blocked.getByText("Sleepy blocked item").count(), 0);
    const blockedRowClass = await page.getByTestId("decide-blocked-blocked:w-alpha").getAttribute("class");
    assert.match(blockedRowClass ?? "", /is-neutral/, "blocked row uses neutral styling");

    // Filter to Alpha only -> Beta blocked item disappears.
    await page.getByTestId("boring-decision-pill-beta").click();
    assert.equal(await blocked.getByText("Alpha blocked item").count(), 1);
    assert.equal(await blocked.getByText("Beta blocked item").count(), 0);

    // Go back to Build and click proposal tile -> lands on the proposal card on Decide.
    await page.goBack();
    const propTile = page.getByTestId("shell-v2-build-node-gated").filter({ hasText: "Jumpable Proposal" }).locator("button");
    await propTile.waitFor({ timeout: 10_000 });
    await propTile.click();
    const propRow = page.locator('[data-ask-id="proposal:alpha:main:prop-jump-1"]');
    await propRow.waitFor({ timeout: 10_000 });
    assert.equal(await propRow.getAttribute("data-targeted"), "true", "proposal tile targets proposal card");
  });
});

test("One Decide R2 fix 5b: phone shows Blocked work section with nothing-to-answer caption", { skip, timeout: 120_000 }, async t => {
  const scheduler = {
    ok: true,
    projects: { vibesquad: { currentWave: 1, kickoffCount: 0, held: false } },
    work: [{ workId: "w-ph-1", project: "vibesquad", lane: "desk", wave: 1, state: "blocked", nextAction: "Phone blocked item", promiseRef: "proposal:p-ph" }],
  };
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&calm=1&team=vibesquad",
      contextOptions: { viewport: { width: 390, height: 844 } },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.theme", "dark");`,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: REGISTRY_WITH_ASLEEP })],
        ["**/api/auth/status", route => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { localAccess: "owner" } })],
        ["**/__vibesquad/scheduler/status*", route => route.fulfill({ json: scheduler })],
        ["**/__vibesquad/proposals/find*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [ask("ph-blk-1")] } })],
      ],
    });
    await page.locator("#shell-v2-phone-tab-needs").click();
    await page.getByTestId("decide-blocked-work").waitFor({ timeout: 10_000 });
    assert.match(await page.getByTestId("decide-blocked-work-note").innerText(), /nothing to answer/i);
    assert.match(await page.getByTestId("decide-blocked-work").innerText(), /Phone blocked item/);
  });
});

test("One Decide R2 fix 6: browser Back and Forward focus Decide heading instead of BODY", { skip, timeout: 120_000 }, async t => {
  await visit(t, { items: [ask("bf-1")], path: "/?demo=1&riff=1&calm=1&team=vibesquad" }, async page => {
    await page.getByTestId("shell-v2-decide-open").click();
    await page.getByTestId("boring-decision-desk").waitFor();
    await page.getByRole("button", { name: "Home", exact: true }).click();
    await page.getByTestId("boring-home-view").waitFor();
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.goBack();
    await page.getByTestId("boring-decision-desk").waitFor();
    await page.waitForFunction(() => document.activeElement?.matches("h1.boring-one-decide-title"), { timeout: 5_000 });
    await page.goForward();
    await page.getByTestId("boring-home-view").waitFor();
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.goBack();
    await page.getByTestId("boring-decision-desk").waitFor();
    await page.waitForFunction(() => document.activeElement?.matches("h1.boring-one-decide-title"), { timeout: 5_000 });
  });
});
