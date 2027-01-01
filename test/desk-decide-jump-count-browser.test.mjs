// idea-3561 (1): Jumping to a chat ask from a worker or Buddy must keep One Decide's card list,
// computeDecideCounts (one-decide-count), and the header Decide badge (useCockpitAttention) in agreement.
// Preserves idea-3599 (a767b647e) closed-mirror hiding.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const REGISTRY = {
  folders: [],
  teams: [
    {
      id: "vibesquad",
      name: "VibeSquad",
      color: "#8b5cf6",
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "desk", name: "Desk" },
      ],
    },
  ],
};

const fence = (summary, action = "Do it", alt = "Hold it") =>
  `\`\`\`vs:decision\nsummary: ${summary}\ndecides: Testing count parity\ndo: ${action}\nalt: ${alt}\n\`\`\``;

const badgeText = (page) =>
  page.getByTestId("shell-v2-decide-open").evaluate((el) => el.querySelector(".shell-v2-decide-count")?.textContent?.trim() ?? "0");

async function openAndJump(t, { agent, allAgents, summary, timestamp = "2026-12-22T20:10:00.000Z", session = null }, body) {
  const entries = [{ item: { type: "assistant_message", text: fence(summary) }, timestamp, seqStart: 1 }];
  const runWith = async ({ openPage, baseUrl }) => {
    const { context, page } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: `
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.theme", "dark");
        localStorage.setItem("vs.firstRunDone", "1");
        localStorage.setItem("vs.panes.v1", JSON.stringify({ leftTabs: [${JSON.stringify(agent.id)}], rightTabs: [], leftActiveId: ${JSON.stringify(agent.id)}, rightActiveId: null, split: false, activePane: "left" }));
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(allAgents)} }) });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", (r) => r.fulfill({ json: REGISTRY })],
        ["**/api/auth/status", (r) => r.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/proposals/find*", (r) => r.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: [] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({
          json: { entries: r.request().url().includes(agent.id) ? entries : [], hasOlder: false },
        })],
      ],
      url: `${baseUrl}/?calm=1&agent=${encodeURIComponent(agent.id)}`,
    });

    try {
      await page.getByTestId("shell-v2-frame").waitFor();
      const chatCard = page.getByTestId("decision-card-inline").filter({ hasText: summary });
      await chatCard.waitFor({ timeout: 10_000 });
      const askId = await chatCard.getAttribute("data-ask-id");
      assert.ok(askId, "chat jump row carries ask id");

      await chatCard.getByTestId(`decision-jump-${askId}`).click();
      await page.getByTestId("boring-decision-desk").waitFor();
      await page.locator(`[data-ask-id="${askId}"][data-targeted="true"]`).waitFor({ timeout: 10_000 });
      await page.waitForTimeout(250);
      await body(page, askId);
    } finally {
      await context.close();
    }
  };
  if (session) {
    await runWith(session);
    return;
  }
  // withBrowserSession starts workTimeoutMs after slot acquisition so queue waits never consume the test budget (idea-4522 / idea-4688).
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, runWith);
}

const overlord = { id: "rn-overlord-jc", title: "Overlord", status: "idle", provider: "codex", cwd: "/workspace/project", labels: { team: "vibesquad", lane: "hub", role: "lead" } };
const worker = { id: "rn-worker-jc", title: "Worker Bee", status: "idle", provider: "codex", cwd: "/workspace/project", labels: { team: "vibesquad", lane: "desk", role: "worker" } };
const buddy = { id: "rn-buddy-jc", title: "Buddy", status: "idle", provider: "codex", cwd: "/workspace/project", labels: { team: "vibesquad", lane: "desk", role: "brainstorm" } };
const unscopedWorker = { id: "rn-orphan-jc", title: "Orphan Worker", status: "idle", provider: "codex", cwd: "/workspace/elsewhere", labels: { role: "worker" } };

test("idea-3561: jumped worker and Buddy chat asks match One Decide count and header badge", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async (session) => {
    for (const [label, agent] of [["worker", worker], ["Buddy", buddy]]) {
      await openAndJump(t, { agent, allAgents: [overlord, worker, buddy], summary: `Ship ${label} ask?`, session }, async (page) => {
        assert.equal(await page.locator('[data-testid^="decide-chat-ask-"]').count(), 1, `${label}: 1 card on Decide`);
        assert.equal((await page.getByTestId("one-decide-count").innerText()).trim(), "1 ask needs you", `${label}: page count is 1`);
        assert.equal(await badgeText(page), "1", `${label}: header badge is 1`);
      });
    }
  });
});

test("idea-3561: jumped unscoped worker chat ask (no project id) is also counted by header badge", { skip }, async (t) => {
  await openAndJump(t, { agent: unscopedWorker, allAgents: [overlord, unscopedWorker], summary: "Ship unscoped ask?" }, async (page) => {
    assert.equal(await page.locator('[data-testid^="decide-chat-ask-"]').count(), 1, "1 card on Decide");
    assert.equal((await page.getByTestId("one-decide-count").innerText()).trim(), "1 ask needs you", "page count is 1");
    assert.equal(await badgeText(page), "1", "header badge matches Decide card and count (1)");

    // Plain reopen keeps both card and badge at 1.
    await page.getByRole("button", { name: "Home", exact: true }).first().click();
    await page.waitForTimeout(200);
    assert.equal(await badgeText(page), "1", "header badge stays 1 on Home");
    await page.getByTestId("shell-v2-decide-open").click();
    await page.getByTestId("boring-decision-desk").waitFor();
    await page.waitForTimeout(200);
    assert.equal(await page.locator('[data-testid^="decide-chat-ask-"]').count(), 1, "card still shown on plain reopen");
    assert.equal((await page.getByTestId("one-decide-count").innerText()).trim(), "1 ask needs you", "page count still 1 on plain reopen");
    assert.equal(await badgeText(page), "1", "header badge still 1 on plain reopen");
  });
});
