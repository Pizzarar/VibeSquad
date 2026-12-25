import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const agent = { id: "rn-overlord", title: "Overlord", status: "idle", provider: "codex",
  cwd: "/workspace/project", labels: { team: "vibesquad", lane: "hub", role: "lead" } };
const teams = [
  { id: "vibesquad", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }] },
  { id: "other", name: "Other Project", lanes: [] },
];
const timestamp = index => new Date(1700000000000 + index * 1000).toISOString();
const decision = (summary, action, alt) => "```vs:decision\nsummary: " + summary + "\ndo: " + action + "\nalt: " + alt + "\n```";
const row = (text, index, type = "assistant_message") => ({
  item: { type, text, ...(type === "user_message" && { owner: true }) }, timestamp: timestamp(index), seqStart: index + 1,
});

test("Overlord decisions stay docked, mirror into Needs you, and move into history after a successful reply", {
  skip: browserSkipReason({ pw, exe }),
}, async t => {
  const entries = [
    row(decision("Older choice", "Take the first path", "Hold the first path"), 0),
    row(decision("Newer choice", "Take the second path", "Hold the second path"), 1),
    ...Array.from({ length: 32 }, (_, index) => row("Chat update " + index + ". ".repeat(10), index + 2)),
  ];
  const worker = { ...agent, id: "rn-worker", title: "Worker",
    labels: { ...agent.labels, role: "worker", "needs-you": "pick", "needs-you-reason": "Confirm the follow-up" } };
  const log = { id: "ny-duplicate", askerId: worker.id, squad: "vibesquad", lane: "hub", ask: "Duplicate log choice", kind: "yesno",
    lean: "Take the first path", ts: Date.parse(timestamp(0)), sourceRef: "message:" + agent.id + "/" + timestamp(0) };
  const independent = { ...log, id: "ny-independent", ask: "Independent log choice", sourceRef: undefined, askerId: undefined,
    lean: "Approve independent change", ts: Date.parse(timestamp(2)) };
  const openLogs = [log, independent];
  const closedLogs = [];
  let localAccess = "owner";
  const sends = [];
  const deskAnswers = [];
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: `
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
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
        [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: closedLogs })],
        ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, lanEnabled: false, localAccess, allowedTeams: ["vibesquad", "other"] } })],
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/inbox(?:\?|$)/, route => route.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: openLogs } })],
        ["**/__vibesquad/decisions/answer", route => {
          const body = route.request().postDataJSON();
          deskAnswers.push(body);
          const results = (body.answers ?? []).map(a => {
            const idx = openLogs.findIndex(item => item.id === a.id);
            if (idx >= 0) {
              const [removed] = openLogs.splice(idx, 1);
              if (removed.id === "ny-duplicate") {
                const entryIdx = entries.findIndex(e => e.item?.text?.includes("Older choice"));
                if (entryIdx >= 0) entries.splice(entryIdx + 1, 0, row("Approved: Take the first path. Go ahead.", 0.5, "user_message"));
              }
              if (removed.sourceRef) closedLogs.push({ type: "needs-you", refs: [removed.sourceRef], ts: removed.ts });
            }
            return { id: a.id, choice: a.choice, status: "delivered" };
          });
          return route.fulfill({ json: { ok: true, results } });
        }],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, route => route.fulfill({ json: { entries, hasOlder: false } })],
        ["**/__vibesquad/runner/agents/rn-overlord/input", route => {
          const { text } = route.request().postDataJSON();
          sends.push(text);
          if (sends.length === 1 || sends.length === 3) return route.fulfill({ status: 409, json: { error: "Recipient offline" } });
          entries.push(row(text, entries.length, "user_message"));
          return route.fulfill({ json: { ok: true } });
        }],
      ],
      url: baseUrl + "/?team=vibesquad&focus=1&agent=station%3Ausage",
    });

    const chat = page.getByRole("region", { name: "Overlord chat" });
    const needs = page.getByTestId("shell-v2-right-stack").getByRole("region", { name: "Needs you" });
    const stack = chat.getByTestId("decision-sticky-stack");
    const timeline = chat.locator(".timeline");
    // One Decide: no Needs-you list in the right rail and no sticky stack over the desktop Overlord transcript.
    await timeline.locator(".tl-assistant").first().waitFor();
    assert.equal(await needs.count(), 0, "no Needs you region in right rail");
    assert.equal(await stack.count(), 0, "no sticky stack in desktop Overlord chat");
    await timeline.evaluate(el => { el.scrollTop = 0; });
    const inlineCards = chat.getByTestId("decision-card-inline");
    await inlineCards.first().waitFor();
    assert.equal(await inlineCards.count(), 2, "two chat jump rows in transcript");
    assert.equal(await chat.getByTestId("decision-do").count(), 0, "no inline decision-do in chat");
    assert.equal(await chat.getByTestId("decision-more").count(), 0, "no inline decision-more in chat");
    const scrollTop = await timeline.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop; });
    assert.ok(scrollTop > 0, "fixture has a scrollable transcript");

    const badgeLayout = [];
    const safeAreaInsets = await page.context().newCDPSession(page);
    await safeAreaInsets.send("Emulation.setSafeAreaInsetsOverride", {
      insets: { left: 12, right: 12, bottom: 20 },
    });
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: width === 320 ? 700 : 844 });
      const tablist = page.getByRole("tablist", { name: "Cockpit" });
      const tabs = tablist.getByRole("tab");
      const needsTab = tablist.getByRole("tab", { name: /^Needs you\b/ });
      await needsTab.locator(".shell-v2-decide-count").waitFor();
      await page.waitForFunction(() => document.querySelector('#shell-v2-phone-tab-needs .shell-v2-decide-count')?.textContent?.trim() === "3");
      assert.equal(await tabs.count(), 5);
      await tablist.getByRole("tab", { name: "Home" }).click();
      await page.getByTestId("phone-home").getByText(/3 need you/).waitFor();
      badgeLayout.push(await tabs.evaluateAll(buttons => {
        const labels = buttons.map(button => {
          const range = document.createRange();
          range.selectNodeContents(button.firstChild);
          return range.getBoundingClientRect();
        });
        return {
          aligned: labels.every(label => Math.abs(label.bottom - labels[0].bottom) <= 1),
          fits: buttons.every((button, i) => {
            const bounds = button.getBoundingClientRect();
            const badge = button.querySelector(".shell-v2-decide-count")?.getBoundingClientRect();
            return labels[i].left >= bounds.left && (badge ?? labels[i]).right <= bounds.right &&
              (!badge || (badge.left >= labels[i].right && badge.top < labels[i].bottom && badge.bottom > labels[i].top));
          }),
        };
      }));
      await tablist.getByRole("tab", { name: "Chat" }).click();
    }
    await safeAreaInsets.send("Emulation.setSafeAreaInsetsOverride", { insets: {} });
    await safeAreaInsets.detach();
    const phone = page.getByTestId("phone-cockpit");
    await phone.locator('[data-surface="overlord"]').or(page.locator('.phone-cockpit[data-surface="overlord"]')).first().waitFor();
    const phoneStack = phone.getByTestId("decision-sticky-stack");
    await phoneStack.getByTestId("decision-sticky-count").getByText("2", { exact: true }).waitFor();
    const insets = await page.addStyleTag({ content: ".phone-cockpit { padding-inline: 16px; padding-bottom: 20px; }" });
    assert.ok(await phoneStack.evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await insets.evaluate(el => el.remove());
    await page.setViewportSize({ width: 1920, height: 1080 });

    // One Decide: no Direction tab; Decide button opens the One Decide page where all 3 asks live (duplicate log mirror deduped).
    assert.equal(await page.locator("#station-tab-direction").count(), 0, "no Direction tab in the cockpit strip");
    const headerDecide = page.getByTestId("shell-v2-decide-open");
    await headerDecide.waitFor();
    assert.match(await headerDecide.innerText(), /3/);
    const usagePanel = page.getByTestId("shell-v2-station-panel").and(page.getByRole("region", { name: "Usage", exact: true }));
    await usagePanel.waitFor();
    assert.equal(await page.getByTestId("boring-decision-desk").count(), 0, "the cockpit stays the cockpit until Decide is opened");
    const cockpitUrl = page.url();
    await headerDecide.click();
    const panel = page.getByTestId("boring-decision-desk");
    await panel.waitFor();
    await panel.getByText(independent.ask, { exact: true }).waitFor();
    assert.equal(await panel.locator(".boring-decision-squad-label > span").first().innerText(), "Project");
    // H6 (fbc9b22a5): open logged decisions win over unanswered chat mirrors on One Decide.
    assert.equal(await panel.getByText("Older choice").count(), 0);
    assert.equal(await panel.getByText(log.ask).count(), 1);
    assert.deepEqual({
      tile: Number(await page.getByRole("button", { name: /^Project, 3 need you/ }).locator(".shell-v2-rail-badge").innerText()),
      badgeLayout,
    }, {
      tile: 3,
      badgeLayout: [{ aligned: true, fits: true }, { aligned: true, fits: true }],
    });
    assert.match(await panel.getByTestId("one-decide-count").innerText(), /^3 asks need you$/);

    for (const width of [2560, 1024, 320, 390, 1920]) {
      await page.setViewportSize({ width, height: 1080 });
      if (width <= 390) {
        if (page.url().includes("view=decisions")) await page.goto(cockpitUrl);
        await page.getByRole("tab", { name: /Needs you/ }).click();
      } else {
        if (!page.url().includes("view=decisions")) await page.goto(new URL("?view=decisions", cockpitUrl).href);
      }
      const active = panel;
      await active.waitFor();
      await active.locator('[data-testid^="boring-decision-input-"]').first().waitFor();
      const safeArea = await page.addStyleTag({ content: ".boring-decision-desk { padding-inline: 16px; padding-bottom: 20px; }" });
      for (const theme of ["dark", "light"]) {
        await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
        assert.ok(await active.locator('[data-testid^="boring-decision-lean-"], [data-testid^="boring-decision-alt-"]').count() > 0, `option buttons inline on Decide at ${width} ${theme}`);
        assert.equal(await active.getByText("Answer in the right rail").count(), 0, "no rail link");
        assert.equal(await active.getByTestId("decision-answer-in-rail").count(), 0);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `viewport width ${width}, ${theme}`);
        const overlaps = await active.evaluate(region => {
          const boxes = [...region.querySelectorAll("button, input, textarea, a[href], summary")]
            .filter(control => control.getClientRects().length && getComputedStyle(control).visibility === "visible")
            .map(control => ({ control, rect: control.getBoundingClientRect() }))
            .filter(({ control, rect }) => {
              const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
              return hit && control.contains(hit);
            });
          const hits = [];
          for (const [i, a] of boxes.entries()) {
            for (const b of boxes.slice(i + 1)) {
              if (a.control.contains(b.control) || b.control.contains(a.control)) continue;
              const x = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
              const y = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
              if (x > 2 && y > 2) hits.push([a.control.textContent, b.control.textContent]);
            }
          }
          return hits;
        });
        assert.deepEqual(overlaps, [], `Decide control overlap at ${width}, ${theme}`);
      }
      await safeArea.evaluate(el => el.remove());
    }

    // Answering logged and chat asks happens on Decide (with retry, send-lock, and history in chat).
    await page.setViewportSize({ width: 1920, height: 1080 });
    await panel.getByTestId("boring-decision-lean-ny-independent").click();
    await panel.getByTestId("boring-decision-lean-ny-duplicate").click();
    await panel.getByTestId("boring-decision-send-btn").click();
    await panel.getByTestId("boring-decision-send-now-btn").click();
    for (let i = 0; i < 100 && !deskAnswers.length; i++) await page.waitForTimeout(100);
    assert.equal(deskAnswers.length, 1, "Decide sent the logged answers itself");
    assert.deepEqual(deskAnswers[0].answers.map(a => a.id).sort(), ["ny-duplicate", "ny-independent"]);
    assert.equal(await page.getByText("Answer in the right rail").count(), 0);

    const newer = panel.locator('[data-testid^="decide-chat-ask-"]').filter({ hasText: "Newer choice" });
    await newer.waitFor();
    const lean = newer.locator('[data-testid^="decide-chat-lean-"]');
    await lean.click();
    await newer.getByRole("alert").getByText(/Recipient offline/).waitFor();
    const retryBtn = newer.locator('[data-testid^="decide-chat-retry-"]');
    await retryBtn.waitFor();
    await retryBtn.evaluate(button => { button.click(); button.click(); });
    await newer.waitFor({ state: "detached" });

    assert.deepEqual(sends, [
      "Approved: Take the second path. Go ahead.",
      "Approved: Take the second path. Go ahead.",
    ]);

    // Returning to the cockpit shows the answered chat ask in history.
    await page.goto(cockpitUrl);
    await timeline.getByTestId("decision-card-history").getByText("Newer choice").waitFor();

    // Picking an alternative on a chat ask with no logged mirror sends the alternative prompt and retries once after failure.
    entries.push(row(decision("Alt-only choice", "Take the alt path", "Hold the alt path"), entries.length));
    await page.goto(new URL("?view=decisions", cockpitUrl).href);
    await panel.waitFor();
    const altAsk = panel.locator('[data-testid^="decide-chat-ask-"]').filter({ hasText: "Alt-only choice" });
    await altAsk.waitFor();
    const altBtn = altAsk.getByRole("button", { name: /Hold the alt path/ });
    await altBtn.click();
    await altAsk.getByRole("alert").getByText(/Recipient offline/).waitFor();
    const altRetryBtn = altAsk.locator('[data-testid^="decide-chat-retry-"]');
    await altRetryBtn.waitFor();
    await altRetryBtn.evaluate(button => { button.click(); button.click(); });
    await altAsk.waitFor({ state: "detached" });

    assert.deepEqual(sends, [
      "Approved: Take the second path. Go ahead.",
      "Approved: Take the second path. Go ahead.",
      "Not the recommended fix. Do this instead: Hold the alt path",
      "Not the recommended fix. Do this instead: Hold the alt path",
    ]);

    await page.goto(cockpitUrl);
    await timeline.getByTestId("decision-card-history").getByText("Alt-only choice").waitFor();

    const otherProject = { ...independent, id: "ny-other", squad: "other", ask: "Other project choice" };
    openLogs.push({ ...independent, id: "ny-vs-open", ask: "Open project choice" }, otherProject);
    await page.reload();
    await timeline.getByTestId("decision-card-history").getByText("Newer choice").waitFor();
    assert.equal(await stack.count(), 0);
    // Portfolio Decide count includes both projects' asks.
    await page.getByTestId("shell-v2-decide-open").waitFor();
    assert.match(await page.getByTestId("shell-v2-decide-open").innerText(), /2/);

    // Only chat ask remains when logged asks clear; phone Needs you tab opens One Decide directly.
    openLogs.length = 0;
    entries.push(row(decision("Chat-only choice", "Try it", "Hold it"), entries.length));
    await page.reload();
    await page.waitForFunction(() => typeof window.emitRunner === "function");
    await page.evaluate(agents => window.emitRunner({ kind: "roster", agents }), [agent, worker]);
    await page.setViewportSize({ width: 320, height: 700 });
    const phoneDecide = page.getByRole("tab", { name: /Needs you/ });
    await phoneDecide.click();
    await page.getByTestId("boring-decision-desk").waitFor();
    await page.getByTestId("boring-decision-desk").getByText("Chat-only choice", { exact: true }).waitFor();
    assert.equal(await phone.getByText(/Direction/).count(), 0, "the phone never says Direction");

    await page.setViewportSize({ width: 1920, height: 1080 });
    openLogs.push(independent);
    localAccess = "read-only";
    await page.reload();
    await page.getByTestId("shell-v2-right-stack").waitFor();
    assert.equal(await needs.count(), 0);
    assert.equal(await page.locator("#station-tab-direction").count(), 0);

    await page.setViewportSize({ width: 320, height: 844 });
    await page.getByTestId("phone-cockpit").waitFor();
    assert.equal(await page.getByRole("tab", { name: /Direction|Decide/ }).count(), 0, "no Direction or Decide tab on the phone");
    await page.getByRole("tab", { name: /Needs you/ }).click();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await phone.getByText("Needs you is available to the owner with editing enabled.").waitFor();
    assert.equal(await phone.getByRole("tabpanel").getByRole("button").count(), 0);
    assert.equal(await phoneDecide.locator(".shell-v2-decide-count").count(), 0);

    localAccess = "bug-tester";
    await page.reload();
    await page.getByTestId("tester-cockpit").waitFor();
    assert.equal(await page.locator("#station-tab-direction, #shell-v2-phone-tab-direction").count(), 0);
  });
});
