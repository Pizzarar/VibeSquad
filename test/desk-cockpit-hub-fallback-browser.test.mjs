import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const agent = { id: "rn-overlord", title: "Overlord", status: "idle", provider: "codex",
  cwd: "/workspace/project", labels: { team: "vibesquad", lane: "hub", role: "lead" } };
const teams = [
  { id: "vibesquad", name: "Project", color: "#993366", lanes: [{ id: "hub", name: "Hub", hub: true }] },
  { id: "other", name: "Other Project", color: "#336699", lanes: [{ id: "main", name: "Main" }] },
];
const stamp = new Date(1700000000000).toISOString();
const offer = "```vs:decision\nsummary: Hub fallback choice\ndo: Take the hub path\nalt: Hold the hub path\n```";

test("M1: a hub-fallback offer jumps to Decide, is answerable there, and is not counted under the other project", {
  skip: browserSkipReason({ pw, exe }),
}, async t => {
  const entries = [{ item: { type: "assistant_message", text: offer }, timestamp: stamp, seqStart: 1 }];
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({ onPageError: e => console.log("PE", e.stack?.slice(0,700)),
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: `
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.firstRunDone", "1");
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen();
              this.onmessage({ data: JSON.stringify({ kind: "roster", agents: [${JSON.stringify(agent)}] }) });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
        ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad", "other"] } })],
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [] } })],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, route => route.fulfill({ json: { entries, hasOlder: false } })],
      ],
      url: baseUrl + "/?team=other&focus=1",
    });
    const stack = page.getByTestId("shell-v2-right-stack");
    await stack.getByRole("button", { name: "Message Project's Overlord instead" }).click();
    await stack.getByText(/this project has none/).waitFor();
    const sticky = stack.getByTestId("decision-sticky-stack");
    await sticky.waitFor();
    await sticky.getByText("Hub fallback choice").first().waitFor();
    // One Decide: no inline answer buttons outside Decide; the fallback chat shows a jump row to Decide.
    assert.equal(await sticky.getByRole("button", { name: /Take the hub path/ }).count(), 0, "no inline answer button in the fallback chat");
    const jump = sticky.getByRole("button", { name: /Open in Decide/ });
    assert.equal(await jump.count(), 1, "jump control to Decide is present in the fallback chat");
    assert.equal(await stack.getByRole("region", { name: "Needs you" }).count(), 0, "One Decide: no Needs you region in the rail");
    // Decide count matches the single unanswered hub offer (count = 1).
    const decideBtn = page.getByTestId("shell-v2-decide-open");
    await decideBtn.waitFor();
    await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-decide-open"]')?.textContent?.includes("1"));
    // Clicking the jump opens Decide with the hub offer visible, answerable, and counted once under Project (vibesquad), not Other Project.
    await jump.click();
    const desk = page.getByTestId("boring-decision-desk");
    await desk.waitFor();
    assert.match(await page.getByTestId("one-decide-count").innerText(), /^1 ask needs you$/);
    const offerCard = desk.locator('[data-ask-id]').filter({ hasText: "Hub fallback choice" });
    await offerCard.waitFor();
    assert.equal(await desk.locator('[data-ask-id]').count(), 1, "Decide card count matches Decide count");
    assert.equal(await offerCard.count(), 1, "hub offer appears once on Decide");
    assert.ok(await offerCard.getByRole("button", { name: /Take the hub path/ }).isVisible(), "hub offer is answerable on Decide");
    assert.equal(await desk.getByTestId("boring-decision-pill-other").locator(".boring-decision-pill-count").innerText(), "0", "not counted under Other Project");
  });
});
