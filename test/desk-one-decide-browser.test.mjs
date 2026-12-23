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
    { id: "sleepy", name: "Sleepy Project", color: "#556677", folder: "Sleep", lanes: [] },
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
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", ${JSON.stringify(shell)}); localStorage.setItem("vs.theme", ${JSON.stringify(theme)});`,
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
        localStorage.setItem("vs.vibePicked", "1");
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
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "classic"); localStorage.setItem("vs.theme", "dark");`,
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
        localStorage.setItem("vs.vibePicked", "1");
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
