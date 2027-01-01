import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdir, readFile } from "node:fs/promises";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const agents = [
  { id: "rn-overlord", title: "Overlord", lane: "hub", role: "lead" },
  { id: "rn-feature-lead", title: "Feature Lead", lane: "feature", role: "lead" },
  { id: "rn-feature-buddy", title: "Buddy", lane: "feature", role: "brainstorm" },
].map(({ id, title, lane, role }) => ({
  id, title, status: "idle", cwd: "/workspace/project", provider: "codex",
  labels: { team: "vibesquad", lane, role },
}));
const teams = [{ id: "vibesquad", name: "Project", lanes: [
  { id: "hub", name: "Hub", hub: true },
  { id: "feature", name: "Feature" },
] }];

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();

test("timeline preserves server ping provenance on owner-priority inputs", () => {
  const [ping, owner] = toTimeline([
    { seq: 1, type: "input", owner: true, serverPing: true, text: "Same text" },
    { seq: 2, type: "input", owner: true, text: "Same text" },
  ]);
  assert.equal(ping.item.serverPing, true);
  assert.equal(ping.item.owner, true);
  assert.equal(owner.item.serverPing, undefined);
});

test("Council guest cards stay in the thread when their adjacent row is folded", async () => {
  const timeline = await readFile(new URL("../src/Timeline.tsx", import.meta.url), "utf8");
  assert.match(
    timeline,
    /shown\.flatMap\(\(e, i\) => \[\r?\n\s*\.\.\.\(guestSlots\.before\[i\] \?\? \[\]\)\.map\(\([^)]*\) => <CouncilGuestCard\b[^\n]*\),\r?\n\s*\.\.\.\(receiptSlots\.before\[i\] \?\? \[\]\)\.map\(\([^)]*\) => <ReceiptLine\b[^\n]*\),\r?\n\s*\.\.\.\(fyiSlots\.before\[i\] \?\? \[\]\)\.map\(\([^)]*\) => <ChatFyiLine\b[^\n]*\),\r?\n\s*\.\.\.\(agentTrafficRows\.has\(i\) \? \[\] : \[renderShownRow\(e, i\)\]\),\r?\n\s*\]\)/,
  );
  assert.match(
    timeline,
    /\{agentTrafficOpen && agentTraffic\.map\(i => renderShownRow\(shown\[i\], i\)\)\}/,
  );
  assert.match(
    timeline,
    /\{guestSlots\.tail\.map\(\([^)]*\) => <CouncilGuestCard\b[^\n]*\)\}\r?\n\s*\{receiptSlots\.tail\.map\(\([^)]*\) => <ReceiptLine\b[^\n]*\)\}\r?\n\s*\{fyiSlots\.tail\.map\(\([^)]*\) => <ChatFyiLine\b[^\n]*\)\}/,
  );
});

test("compact Overlord chat folds inputs by sender and structured runtime markers", {
  skip: browserSkipReason({ pw, exe }),
}, async t => {
  const identicalText = "Please review the latest changes.";
  const events = [
    { type: "input", text: identicalText, owner: true },
    // This arrived during the owner's turn, so its turnOwner is also "owner".
    { type: "input", text: identicalText, senderId: "rn-feature-lead" },
    { type: "thought", text: "Compare the two changes." },
    { type: "tool", phase: "call", id: "read", name: "Read", input: { path: "changes.md" } },
    { type: "tool", phase: "result", id: "read" },
    { type: "tool", phase: "call", id: "test", name: "Bash", input: { command: "npm test" } },
    { type: "tool", phase: "result", id: "test" },
    { type: "error", message: "Visible timeline error" },
    { type: "output", text: "I’ll review the changes." },
    { type: "turn_done" },
    { type: "input", text: "Lane review complete", senderId: "rn-feature-buddy" },
    { type: "turn_done" },
    { type: "input", text: "Resume interrupted work", resume: true },
    { type: "input", text: "Background work completed", owner: true, origin: "bg-wake" },
    { type: "input", text: "Watch w-abcdef12 complete", serverPing: true },
    { type: "input", text: "Watch w-abcdef12 complete", owner: true },
    { type: "output", text: "```vs:decision\nsummary: Review these changes?\ndo: Approve\n```" },
  ].map((event, seq) => ({ ...event, seq, ts: 1700000000000 + seq }));

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark" },
      initScript: `
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.firstRunDone", "1");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme": "dark"}));
        class FixtureEventSource {
          constructor() {
            window.emitRunner = event => this.onmessage({ data: JSON.stringify(event) });
            setTimeout(() => {
              this.onopen();
              window.emitRunner({ kind: "roster", agents: ${JSON.stringify(agents)} });
            }, 0);
          }
          close() {}
        }
        window.EventSource = FixtureEventSource;
      `,
      routeHandlers: [
        ["**/api/teams", (route) => route.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, (route) => route.fulfill({ json: [] })],
        ["**/__vibesquad/first-run/status", (route) => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", (route) => route.fulfill({ json: { ok: true, lanEnabled: false } })],
        ["**/__vibesquad/runner/status", (route) => route.fulfill({ json: { enabled: true } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, (route) => route.fulfill({ json: { entries: toTimeline(events), hasOlder: false } })],
      ],
    });
    await page.goto(baseUrl + "/?team=vibesquad&focus=needs-you");
    const chat = page.getByRole("region", { name: "Overlord chat" });
    const fold = chat.getByRole("button", { name: "Agent traffic (5)", exact: true });
    const matchingBubbles = chat.locator(".tl-user").filter({ hasText: identicalText });
    await matchingBubbles.first().waitFor();
    assert.equal(await matchingBubbles.count(), 1);
    assert.ok(await chat.getByText("I’ll review the changes.").isVisible());
    // One Decide: the chat decision lives on Decide, not in the right rail.
    assert.equal(await page.getByRole("region", { name: "Needs you" }).count(), 0);
    const decideBtn = page.getByTestId("shell-v2-decide-open");
    await decideBtn.waitFor();
    await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-decide-open"]')?.textContent?.includes("1"));
    assert.ok(await chat.getByText("Visible timeline error").isVisible());
    const work = chat.getByRole("button", { name: "Thinking & 2 tools", exact: true });
    const thinking = chat.getByTestId("tl-reasoning-row");
    const tools = chat.locator(".shell-v2-chat-tool > summary");
    assert.equal(await work.count(), 1);
    assert.equal(await work.getAttribute("aria-expanded"), "false");
    assert.equal(await thinking.count(), 0);
    assert.equal(await tools.count(), 0);
    await work.click();
    assert.equal(await work.getAttribute("aria-expanded"), "true");
    assert.equal(await thinking.count(), 1);
    assert.equal(await tools.count(), 2);
    await work.click();
    assert.equal(await work.getAttribute("aria-expanded"), "false");
    assert.equal(await thinking.count(), 0);
    assert.equal(await tools.count(), 0);
    await work.press("Space");
    assert.equal(await work.getAttribute("aria-expanded"), "true");
    await work.press("Enter");
    assert.equal(await work.getAttribute("aria-expanded"), "false");
    const watchBubbles = chat.locator(".tl-user").filter({ hasText: "Watch w-abcdef12 complete" });
    assert.equal(await watchBubbles.count(), 1, "owner row quoting a Watch header stays visible (marks only, never wording)");
    assert.equal(await fold.getAttribute("aria-expanded"), "false");
    assert.ok((await fold.boundingBox()).height >= 24);

    const shots = join(homedir(), ".cache", "vs-test-tmp", "chatspam", "shots");
    await mkdir(shots, { recursive: true });
    await page.screenshot({ path: join(shots, "overlord-collapsed.png") });
    await fold.press("Enter");
    assert.equal(await fold.getAttribute("aria-expanded"), "true");
    assert.ok(await chat.getByTestId("tl-jump-bottom").isVisible());
    assert.equal(await matchingBubbles.count(), 2);
    assert.ok(await chat.getByText("rn-feature-lead", { exact: false }).isVisible());
    assert.ok(await chat.getByText("rn-feature-buddy", { exact: false }).isVisible());
    assert.ok(await chat.getByText("Resume interrupted work").isVisible());
    assert.ok(await chat.getByText("Background work completed").isVisible());
    assert.equal(await watchBubbles.count(), 2);
    assert.equal(await watchBubbles.filter({ hasText: "server" }).count(), 1, "only the serverPing row is labeled server");
    await page.screenshot({ path: join(shots, "overlord-expanded.png") });
    await fold.press("Space");
    assert.equal(await fold.getAttribute("aria-expanded"), "false");
    assert.equal(await matchingBubbles.count(), 1);

    assert.equal(await watchBubbles.count(), 1);

    await page.addStyleTag({ content: ".shell-v2-right-stack { padding-inline: 24px; padding-block-end: 20px; }" });
    assert.ok((await fold.boundingBox()).height >= 24);
    assert.ok(await chat.locator(".timeline").evaluate(el => el.scrollWidth <= el.clientWidth));
    await fold.click();
    assert.equal(await fold.getAttribute("aria-expanded"), "true");
    // Verify the chat decision is visible, reachable, and answerable on One Decide with matching count.
    await decideBtn.click();
    const desk = page.getByTestId("boring-decision-desk");
    await desk.waitFor();
    assert.match(await page.getByTestId("one-decide-count").innerText(), /^1 ask needs you$/);
    const chatAskCard = desk.locator("[data-ask-id]").filter({ hasText: "Review these changes?" });
    await chatAskCard.waitFor();
    assert.equal(await desk.locator("[data-ask-id]").count(), 1, "Decide card count matches Decide count");
    assert.ok(await chatAskCard.getByRole("button", { name: /Approve/ }).isVisible(), "chat ask is answerable on Decide");
    await page.setViewportSize({ width: 320, height: 844 });
    await page.reload();
    await page.getByTestId("phone-cockpit").waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  });
});
