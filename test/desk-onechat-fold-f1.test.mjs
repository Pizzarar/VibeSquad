import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// One Decide replaced the retired right-rail "Answer in One Chat" entry (Lead decision 2026-12-23: decisions are answered only on Decide).
// The other user needs from the old fold-f1 suite are already covered on Decide by:
// - failed send keeps typed text: test/desk-cockpit-l1r4-browser.test.mjs ("R5 M1 & L1"), test/desk-d4-decision-desk.test.mjs ("whole-request failure...")
// - decision answered elsewhere is not called sent: test/desk-d4-decision-desk.test.mjs ("H1: answered elsewhere...", banner "Not sent, already answered...")
// - typed text never hidden or lost: test/desk-one-decide-browser.test.mjs (Home->Decide & phone tabs), test/desk-cockpit-l1r4-browser.test.mjs, test/desk-d4-decision-desk.test.mjs ("H1: a typed draft whose ask leaves the feed...")
// This test covers the missing browser check on Decide: a chat ask card's double Enter sends once and a failed send keeps typed text.
const pw = resolvePlaywright({ npx: true });
const exe = findBrowser();

const overlord = {
  id: "rn-overlord-f1",
  title: "Overlord",
  status: "idle",
  provider: "codex",
  cwd: "/workspace/project",
  labels: { team: "vibesquad", lane: "hub", role: "lead" },
};
const teams = [{ id: "vibesquad", name: "Project", color: "#8b5cf6", lanes: [{ id: "hub", name: "Hub", hub: true }] }];

test("One Decide chat ask reply: failed send keeps typed text; double Enter sends once", async t => {
  const unavailable = browserSkipReason({ pw, exe });
  assert.ok(!unavailable, unavailable); // a skip is not a pass
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const posts = [];
    let nextReply = { status: 503, json: { error: "Recipient offline" } };
    let holdGate = null;

    const { page } = await openPage({
      defaultTimeout: 10_000,
      url: `${baseUrl}/?riff=1&calm=1&team=vibesquad&view=decisions`,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: `
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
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
        ["**/api/teams", route => route.fulfill({ json: { teams, folders: [] } })],
        ["**/api/auth/status", route => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, route => route.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/proposals/find*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [] } })],
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { work: [], projects: {} } })],
        [/\/runner\/agents\/rn-overlord-f1\/timeline\?/, route => route.fulfill({
          json: {
            entries: [{
              item: {
                type: "assistant_message",
                text: "```vs:decision\nsummary: What should the release be called?\ndecides: The release name\ndo: Aurora\nalt: Borealis\n```",
              },
              timestamp: "2026-12-22T20:25:00.000Z",
              seqStart: 1,
            }],
            hasOlder: false,
          },
        })],
        [/\/runner\/agents\/rn-overlord-f1\/input$/, async route => {
          posts.push(route.request().postDataJSON());
          if (holdGate) await holdGate;
          await route.fulfill(nextReply);
        }],
      ],
    });

    const card = page.locator('[data-testid^="decide-chat-ask-"]').first();
    await card.getByText("What should the release be called?").waitFor();
    const input = card.locator('[data-testid^="decide-chat-input-"]');
    await input.fill("Aurora");
    // Double Enter on a fresh (not failed) ask while the first send is in flight must send only once.
    const firstGate = Promise.withResolvers();
    holdGate = firstGate.promise;
    await input.evaluate(el => {
      el.focus();
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await page.waitForTimeout(200);
    assert.equal(posts.length, 1, "double Enter on a fresh ask sent only once");
    assert.equal(await input.isDisabled(), true, "input is disabled while fresh send is in flight");
    firstGate.resolve();
    holdGate = null;
    await card.getByRole("alert").waitFor();
    assert.match(await card.getByRole("alert").innerText(), /Recipient offline/);
    assert.equal(await input.inputValue(), "Aurora", "failed send keeps typed text");
    assert.equal(posts.length, 1);

    // H7 (fbc9b22a5): after a failed send, the input stays locked and retry goes through Send again
    // reusing the same clientMsgId. Double-clicking Send again while in flight must send only once.
    assert.equal(await input.isDisabled(), true, "input stays locked while failed retry is pending");
    const retryBtn = card.locator('[data-testid^="decide-chat-retry-"]');
    await retryBtn.waitFor();
    const gate = Promise.withResolvers();
    holdGate = gate.promise;
    nextReply = { status: 200, json: { ok: true } };
    await retryBtn.evaluate(button => { button.click(); button.click(); });
    await page.waitForTimeout(200);
    assert.equal(posts.length, 2, "double click on Send again sent only once while in flight");
    assert.equal(posts[1].clientMsgId, posts[0].clientMsgId, "retry reused the same clientMsgId");
    assert.equal(await input.isDisabled(), true, "input is disabled while sending");
    gate.resolve();
    await card.waitFor({ state: "detached" });
    assert.equal(posts.length, 2);
  });
});
