import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();

const REGISTRY = {
  folders: [],
  teams: [
    {
      id: "alpha",
      name: "Alpha",
      color: "#8b5cf6",
      paths: [],
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "main", name: "Main", code: "mn" },
      ],
    },
    {
      id: "beta",
      name: "Beta",
      color: "#3b82f6",
      paths: [],
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "build", name: "Build", code: "bd" },
      ],
    },
  ],
};

const FENCE = "```vs:decision\nsummary: Deploy cache?\ndecides: Whether to enable shared cache\ndo: Deploy\nalt: Hold\n```";
const ALPHA_TS = "2026-12-22T20:00:00.000Z";
const BETA_TS = "2026-12-22T20:01:00.000Z";
const ALPHA_REF = `message:rn-worker-alpha/${ALPHA_TS}`;

test("integrated browser: identical asks in two projects, one mirrored & answered elsewhere, one losing first send response, worker asks listed & counted, unrelated ask keeps Resume", { skip, timeout: 120_000 }, async (t) => {
  const agents = [
    {
      id: "lead-alpha", title: "Alpha Lead", status: "idle", provider: "codex", cwd: "/workspace/alpha",
      labels: { team: "alpha", lane: "hub", role: "lead" },
    },
    {
      id: "lead-beta", title: "Beta Lead", status: "idle", provider: "codex", cwd: "/workspace/beta",
      labels: { team: "beta", lane: "hub", role: "lead" },
    },
    {
      id: "rn-worker-alpha", title: "Alpha Worker", status: "idle", provider: "codex", cwd: "/workspace/alpha",
      labels: { team: "alpha", lane: "main", role: "worker" },
    },
    {
      id: "rn-worker-beta", title: "Beta Worker", status: "idle", provider: "codex", cwd: "/workspace/beta",
      labels: {
        team: "beta", lane: "build", role: "worker",
        "needs-you": "Pick blue or green", "needs-you-reason": "Pick blue or green",
        "needs-you-at": iso(NOW - 120_000),
      },
    },
  ];

  // Alpha has a logged decision mirroring its worker's chat fence, plus an unrelated ask from the same worker.
  // Held work w-held-alpha lists rn-worker-alpha in dispatch.attempts -> unrelated ask must NOT hide Resume (H11).
  let currentDecisions = [
    {
      id: "ny-alpha-mirror", squad: "alpha", lane: "main", askerId: "rn-worker-alpha",
      asker: { id: "rn-worker-alpha", title: "Alpha Worker", live: true },
      ask: "Deploy cache?", decides: "Whether to enable shared cache",
      lean: "Deploy", alts: ["Hold"], kind: "yesno", sourceRef: ALPHA_REF, ts: NOW - 300_000,
    },
    {
      id: "ny-alpha-unrelated", squad: "alpha", lane: "main", askerId: "rn-worker-alpha",
      asker: { id: "rn-worker-alpha", title: "Alpha Worker", live: true },
      ask: "Pick icon style?", lean: "Round", alts: ["Square"], kind: "yesno", ts: NOW - 240_000,
    },
  ];

  const heldWork = [
    {
      workId: "w-held-alpha", project: "alpha", lane: "main", state: "held", waveNumber: 1,
      nextAction: "Paused migration", heldAt: iso(NOW - 600_000), updatedAt: iso(NOW - 600_000),
      checkpoints: [{ ts: iso(NOW - 600_000), actor: "scheduler", summary: "Waiting on owner" }],
      dispatch: { attempts: [{ agentId: "rn-worker-alpha", ts: iso(NOW - 600_000) }] },
    },
  ];

  const decisionAnswerCalls = [];
  const runnerInputs = [];
  const labelUpdates = [];
  let betaSendCount = 0;

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?riff=1&calm=1&team=alpha&view=decisions",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.skin","final-mock");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));localStorage.setItem("vs.firstRunDone","1");
        window.EventSource = class { constructor(){ setTimeout(()=>{ this.onopen?.(); this.onmessage?.({data: JSON.stringify({kind:"connected"})}); this.onmessage?.({data: JSON.stringify({kind:"roster",agents:${JSON.stringify(agents)}})}); },0);} close(){} };`,
      routeHandlers: [
        ["**/api/teams", (r) => r.fulfill({ json: REGISTRY })],
        ["**/api/auth/status", (r) => r.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/bugs/hits*", (r) => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
        ["**/__vibesquad/scheduler/status*", (r) => r.fulfill({
          json: {
            ok: true,
            projects: { alpha: { currentWave: 1, kickoffCount: 0, held: false }, beta: { currentWave: 1, kickoffCount: 0, held: false } },
            work: heldWork,
          },
        })],
        ["**/__vibesquad/proposals/find*", (r) => r.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: currentDecisions } })],
        ["**/__vibesquad/decisions/answer", async (r) => {
          const payload = JSON.parse(r.request().postData() || "{}");
          decisionAnswerCalls.push(payload);
          // Simulate another surface having already answered ny-alpha-mirror.
          currentDecisions = currentDecisions.filter((d) => d.id !== "ny-alpha-mirror");
          await r.fulfill({
            json: {
              ok: true,
              results: payload.answers.map((a) => ({
                id: a.id, choice: a.choice, status: "rejected", already: true, error: "already answered",
              })),
            },
          });
        }],
        [/\/runner\/agents\/([^/]+)\/timeline\?/, (r) => {
          const url = r.request().url();
          if (url.includes("rn-worker-alpha")) {
            return r.fulfill({ json: { entries: [{ timestamp: ALPHA_TS, seqStart: 1, item: { type: "assistant_message", text: FENCE } }], hasOlder: false } });
          }
          if (url.includes("rn-worker-beta")) {
            return r.fulfill({ json: { entries: [{ timestamp: BETA_TS, seqStart: 1, item: { type: "assistant_message", text: FENCE } }], hasOlder: false } });
          }
          return r.fulfill({ json: { entries: [], hasOlder: false } });
        }],
        [/\/runner\/agents\/([^/]+)\/input$/, async (r) => {
          const match = /\/runner\/agents\/([^/]+)\/input$/.exec(r.request().url());
          const agentId = match?.[1] ?? "";
          const body = JSON.parse(r.request().postData() || "{}");
          runnerInputs.push({ agentId, ...body });
          if (agentId === "rn-worker-beta") {
            betaSendCount++;
            if (betaSendCount === 1) {
              return r.fulfill({ status: 500, json: { error: "response lost" } });
            }
          }
          await r.fulfill({ json: { ok: true } });
        }],
        [/\/runner\/agents\/([^/]+)\/update$/, async (r) => {
          const match = /\/runner\/agents\/([^/]+)\/update$/.exec(r.request().url());
          const body = JSON.parse(r.request().postData() || "{}");
          labelUpdates.push({ agentId: match?.[1], ...body });
          await r.fulfill({ json: { ok: true } });
        }],
      ],
    });

    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });

    // H9 + H6 + H8: On plain open (no jump!), beta's unlogged worker chat ask is listed AND counted.
    // Alpha's chat mirror yields to logged decision ny-alpha-mirror (shown once, not twice).
    const betaChatCard = page.locator('[data-testid^="decide-chat-ask-"][data-project-id="beta"]');
    await betaChatCard.waitFor({ timeout: 10_000 });
    const betaAskId = await betaChatCard.getAttribute("data-ask-id");
    assert.ok(betaAskId && betaAskId.startsWith("decision-p:beta:"), `expected scoped beta ask id, got ${betaAskId}`);
    assert.equal(await page.locator('[data-testid^="decide-chat-ask-"][data-project-id="alpha"]').count(), 0, "alpha chat mirror suppressed in favor of logged decision");
    // The new look lists every question on the left and opens one card at a time on the right.
    const questions = page.getByTestId("decide-mock-questions").locator('[data-testid^="decide-mock-q-"]');
    const questionRow = (id) => page.getByTestId(`decide-mock-q-${id}`);
    for (const [id, what] of [["ny-alpha-mirror", "alpha logged decision"], ["ny-alpha-unrelated", "alpha unrelated logged decision"]]) {
      assert.equal(await questionRow(id).count(), 1, `${what} listed once`);
      assert.ok(await questionRow(id).isVisible(), `${what} visible`);
      await questionRow(id).click();
      await page.locator(`[data-ask-id="${id}"]`).waitFor({ timeout: 10_000 });
      assert.equal(await page.locator(`[data-ask-id="${id}"]`).count(), 1, `${what} opens its card`);
    }

    // Total = ny-alpha-mirror (1) + ny-alpha-unrelated (1) + beta unlogged worker chat ask (1) = 3.
    await page.locator(".shell-v2-station-ramp-title").getByText("Decide: 3 waiting", { exact: true }).waitFor({ timeout: 10_000 });
    assert.equal(await questions.count(), 3);
    const projectCounts = await page.getByTestId("decide-mock-project-filter").locator("option").allInnerTexts();
    assert.deepEqual(projectCounts, ["All projects (3)", "Alpha (2)", "Beta (1)"]);
    assert.equal(await questions.filter({ hasText: "Alpha, main" }).count(), 2);
    assert.equal(await questions.filter({ hasText: "Beta, @build" }).count(), 1);

    // H11: unrelated ask from rn-worker-alpha MUST NOT hide held work w-held-alpha or its Resume control.
    const heldRow = page.getByTestId("decide-held-held:w-held-alpha");
    await heldRow.waitFor({ timeout: 10_000 });
    assert.ok(await heldRow.getByRole("button", { name: /Lift hold: Card/ }).isVisible(), "Resume stays visible");

    // H6: Answering alpha's mirrored ask goes through POST /__vibesquad/decisions/answer (claim/close checks apply).
    await questionRow("ny-alpha-mirror").click();
    await page.getByTestId("boring-decision-alt-ny-alpha-mirror-0").click();
    await page.getByTestId("boring-decision-send-btn").click();
    await page.getByTestId("boring-decision-send-now-btn").click();
    await questionRow("ny-alpha-mirror").waitFor({ state: "detached", timeout: 10_000 });
    assert.equal(await page.locator('[data-ask-id="ny-alpha-mirror"]').count(), 0, "its card closes too");
    assert.equal(await questionRow("ny-alpha-unrelated").count(), 1, "answering one question keeps the other listed");
    assert.equal(await questions.count(), 2, "nothing took its place in the list");
    assert.equal(decisionAnswerCalls.length, 1, "mirrored ask routed through server decisions/answer");
    assert.equal(decisionAnswerCalls[0].answers[0].id, "ny-alpha-mirror");
    assert.equal(runnerInputs.filter((x) => x.agentId === "rn-worker-alpha").length, 0, "runner never received mirrored ask directly");
    // Closed mirror must NOT reappear as an unlogged chat ask!
    assert.equal(await page.locator('[data-testid^="decide-chat-ask-"][data-project-id="alpha"]').count(), 0, "closed mirror stays gone");

    // H7: Beta's unlogged chat ask loses its first send response -> Send again reuses the EXACT same clientMsgId.
    await questionRow(betaAskId).click();
    await betaChatCard.getByTestId(`decide-chat-lean-${betaAskId}`).click();
    const retryBtn = betaChatCard.getByTestId(`decide-chat-retry-${betaAskId}`);
    await retryBtn.waitFor({ timeout: 10_000 });
    assert.equal(runnerInputs.filter((x) => x.agentId === "rn-worker-beta").length, 1);
    const firstMsgId = runnerInputs.find((x) => x.agentId === "rn-worker-beta")?.clientMsgId;
    assert.ok(firstMsgId, "first send has clientMsgId");
    // Other options stay locked while retry is pending.
    assert.equal(await betaChatCard.getByTestId(`decide-chat-lean-${betaAskId}`).isDisabled(), true);

    await retryBtn.click();
    await betaChatCard.waitFor({ state: "detached", timeout: 10_000 });
    const betaInputs = runnerInputs.filter((x) => x.agentId === "rn-worker-beta");
    assert.equal(betaInputs.length, 2, "Send again performed retry");
    assert.equal(betaInputs[1].clientMsgId, firstMsgId, "Send again reused exact same clientMsgId");

    // H6: Beta worker's unrelated needs-you ("Pick blue or green") must NOT have been cleared.
    const clearedBetaLabels = labelUpdates.filter((u) => u.agentId === "rn-worker-beta" && u.labels?.["needs-you"] === "cleared");
    assert.equal(clearedBetaLabels.length, 0, "unrelated needs-you label on beta worker must stay intact");
  });
});
