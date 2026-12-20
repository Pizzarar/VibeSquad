import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const agent = { id: "rn-overlord", title: "Overlord", status: "idle", provider: "codex",
  cwd: "/workspace/project", labels: { team: "vibesquad", lane: "hub", role: "lead" } };
const teams = [{ id: "vibesquad", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }] }];
const timestamp = index => new Date(1700000000000 + index * 1000).toISOString();
const decision = (summary, action, alt) => "```vs:decision\nsummary: " + summary + "\ndo: " + action + "\nalt: " + alt + "\n```";
const row = (text, index, type = "assistant_message") => ({
  item: { type, text, ...(type === "user_message" && { owner: true }) }, timestamp: timestamp(index), seqStart: index + 1,
});

test("Overlord decisions stay docked, mirror into Needs you, and move into history after a successful reply", {
  skip: browserSkipReason({ pw, exe }), timeout: 120_000,
}, async t => {
  const entries = [
    row(decision("Older choice", "Take the first path", "Hold the first path"), 0),
    row(decision("Newer choice", "Take the second path", "Hold the second path"), 1),
    ...Array.from({ length: 32 }, (_, index) => row("Chat update " + index + ". ".repeat(10), index + 2)),
  ];
  const log = { id: "ny-duplicate", squad: "vibesquad", lane: "hub", ask: "Duplicate log choice", kind: "yesno",
    lean: "Take the first path", ts: Date.parse(timestamp(0)), sourceRef: "message:" + agent.id + "/" + timestamp(0) };
  const sends = [];
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: `
        localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.firstRunDone", "1");
        window.EventSource = class {
          constructor() {
            window.emitRunner = event => this.onmessage({ data: JSON.stringify(event) });
            setTimeout(() => {
              this.onopen();
              window.emitRunner({ kind: "roster", agents: [${JSON.stringify(agent)}] });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
        ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, lanEnabled: false } })],
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [log] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, route => route.fulfill({ json: { entries, hasOlder: false } })],
        ["**/__vibesquad/runner/agents/rn-overlord/input", route => {
          const { text } = route.request().postDataJSON();
          sends.push(text);
          if (sends.length === 1) return route.fulfill({ status: 409, json: { error: "Recipient offline" } });
          entries.push(row(text, entries.length, "user_message"));
          return route.fulfill({ json: { ok: true } });
        }],
      ],
      url: baseUrl + "/?team=vibesquad&focus=needs-you",
    });

    const chat = page.getByRole("region", { name: "Overlord chat" });
    const needs = page.getByTestId("shell-v2-right-stack").getByRole("region", { name: "Needs you" });
    const stack = chat.getByTestId("decision-sticky-stack");
    const count = stack.getByTestId("decision-sticky-count");
    const toggle = stack.getByTestId("decision-sticky-toggle");
    const cards = stack.getByTestId("decision-card-pin");
    const mirrors = needs.getByTestId("needs-you-chat-decision");
    const timeline = chat.locator(".timeline");
    await count.getByText("2", { exact: true }).waitFor();
    assert.deepEqual(await cards.getByTestId("decision-summary").allTextContents(), ["Newer choice", "Older choice"]);
    assert.equal(await mirrors.count(), 2);
    assert.equal(await needs.getByText(log.ask).count(), 0);
    await timeline.evaluate(el => { el.scrollTop = 0; });
    const y = (await stack.boundingBox()).y;
    const scrollTop = await timeline.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop; });
    assert.ok(scrollTop > 0, "fixture has a scrollable transcript");
    assert.equal((await stack.boundingBox()).y, y);
    assert.ok(y < (await timeline.boundingBox()).y);

    await page.setViewportSize({ width: 320, height: 844 });
    const phone = page.getByTestId("phone-cockpit");
    await phone.getByTestId("phone-tab-overlord").click();
    const phoneStack = phone.getByTestId("decision-sticky-stack");
    await phoneStack.getByTestId("decision-sticky-count").getByText("2", { exact: true }).waitFor();
    const insets = await page.addStyleTag({ content: ".phone-cockpit { padding-inline: 16px; padding-bottom: 20px; }" });
    assert.ok(await phoneStack.evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await insets.evaluate(el => el.remove());
    await page.setViewportSize({ width: 1920, height: 1080 });
    await count.getByText("2", { exact: true }).waitFor();

    await toggle.click();
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    assert.ok(await count.isVisible());
    assert.equal(await cards.first().isVisible(), false);
    await chat.getByRole("button", { name: "Hide chat" }).click();
    await mirrors.getByText("Older choice").click();
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    assert.ok(await cards.last().evaluate(el => el.parentElement === document.activeElement));

    const older = cards.filter({ hasText: "Older choice" });
    await older.getByTestId("decision-more").click();
    const alt = older.getByRole("button", { name: "Hold the first path" });
    await alt.click();
    await older.getByRole("alert").getByText(/Recipient offline/).waitFor();
    assert.equal(await count.innerText(), "2");
    await alt.click();
    await count.getByText("1", { exact: true }).waitFor();
    await mirrors.getByText("Older choice").waitFor({ state: "detached" });
    await timeline.getByTestId("decision-card-history").getByText("Older choice").waitFor();

    await cards.getByTestId("decision-do").click();
    await stack.waitFor({ state: "detached" });
    await mirrors.first().waitFor({ state: "detached" });
    await timeline.getByTestId("decision-card-history").getByText("Newer choice").waitFor();
    assert.equal(await needs.getByText(log.ask).count(), 0);
    assert.deepEqual(sends, [
      "Not the recommended fix. Do this instead: Hold the first path",
      "Not the recommended fix. Do this instead: Hold the first path",
      "Approved: Take the second path. Go ahead.",
    ]);
    await page.reload();
    await timeline.getByTestId("decision-card-history").getByText("Older choice").waitFor();
    assert.equal(await stack.count(), 0);

    await page.setViewportSize({ width: 320, height: 844 });
    await page.getByTestId("phone-cockpit").waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  });
});
