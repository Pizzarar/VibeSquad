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

test("M1: a hub-fallback offer is answerable in the expanded fallback chat and is not listed as a project row", {
  skip: browserSkipReason({ pw, exe }),
}, async t => {
  const entries = [{ item: { type: "assistant_message", text: offer }, timestamp: stamp, seqStart: 1 }];
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({ onPageError: e => console.log("PE", e.stack?.slice(0,700)),
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: `
        localStorage.setItem("vs.vibePicked", "1");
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
    await stack.getByText(/this project has none/).waitFor();
    const sticky = stack.getByTestId("decision-sticky-stack");
    await sticky.waitFor();
    await sticky.getByText("Hub fallback choice").first().waitFor();
    assert.ok(await sticky.getByRole("button", { name: /Take the hub path/ }).count() > 0, "answer control is present in the fallback chat");
    // One number: the rail shows the portfolio Decide total. The hub offer is answered in the fallback chat above, not listed as a
    // project row, so the rail says it waits "elsewhere" instead of counting it as this project's.
    assert.deepEqual(await stack.locator(".shell-v2-right-count").allInnerTexts(), ["1"]);
    assert.equal(await stack.getByTestId("needs-you-elsewhere").count(), 1, "the offer is not listed as a row of this project");
    assert.equal(await stack.getByRole("list", { name: "Open decisions" }).count(), 0);
  });
});
